// The real, Supabase-backed implementation of the `repo` interface server/monitoring.js's
// runMonitoringBatch expects. Split out so the detection/orchestration logic in monitoring.js stays
// testable with a plain fake object (tests/monitoring.test.js) — the same separation
// server/huntOrchestrator.js keeps from server/hunter.js.
//
// Takes an already-constructed Supabase client using the SERVICE ROLE key (api/monitor-run.js
// builds it) — this deliberately bypasses RLS, because a single scheduled run has to read and write
// monitors belonging to every owner, not just one signed-in user. The service-role key must never
// reach the browser (see CLAUDE.md's security table); this file is server-only and the key is read
// only by api/monitor-run.js from an env var.

// Phase 6.1: how long a claimed monitor is considered "in progress" before it becomes eligible to
// be claimed again. Comfortably longer than a single check should ever take (one site fetch plus,
// at most, one social lookup — seconds, not minutes) but short enough that a crashed or killed
// worker (a deploy mid-run, an OOM, the function hitting its own time limit) self-heals within one
// cron cycle rather than needing a separate sweep/unlock job. See claimMonitor below.
const CLAIM_LEASE_MS = 10 * 60 * 1000;

function toClientLead(row) {
  return { id: row.id, name: row.name, city: row.city, web: row.web, socials: row.socials || {} };
}
function toClientMonitor(row) {
  return {
    id: row.id,
    ownerId: row.owner_id,
    lead: toClientLead(row.leads),
    fingerprint: row.fingerprint || null,
    signalTypes: Array.isArray(row.signal_types) ? row.signal_types : [],
    minSignificance: row.min_significance,
    cooldownDays: row.cooldown_days,
    frequency: row.frequency,
    consecutiveFailures: row.consecutive_failures || 0,
    nextCheckAt: row.next_check_at,
  };
}

function createSupabaseMonitoringRepo(supabase) {
  return {
    async fetchDueMonitors({ limit, now }) {
      const { data, error } = await supabase
        .from('lead_monitors')
        .select('*, leads(id, name, city, web, socials, owner_id)')
        .eq('enabled', true)
        .lte('next_check_at', now.toISOString())
        .order('next_check_at', { ascending: true })
        .limit(limit);
      if (error) throw error;
      return (data || [])
        // A lead deleted out from under its monitor (cascade hasn't caught up, or a race) has no
        // `leads` row left to join — skip it rather than crash the whole batch on one bad row.
        .filter((row) => row.leads)
        // Defense in depth, not a belt-and-suspenders no-op: RLS already requires
        // `lead_monitors.owner_id` to match the lead's owner at write time
        // (lead_monitors_insert_own/update_own), but THIS query runs with the service-role key,
        // which bypasses RLS by design. This is the one place left that actually verifies the
        // invariant before any signal is ever written against this monitor, so a future bug
        // elsewhere (a bad migration, a policy regression) can't silently let a monitor process —
        // and write signals for — a lead it doesn't actually belong to.
        .filter((row) => {
          if (row.owner_id === row.leads.owner_id) return true;
          console.warn(`[monitoring] skipping monitor ${row.id}: owner_id does not match its lead's owner_id`);
          return false;
        })
        .map(toClientMonitor);
    },
    // Optimistic claim with a lease: the SAME update both (a) only matches a row whose
    // next_check_at still equals what we just read — so a concurrent run (an overlapping cron
    // trigger, or a manual one racing it) can't also claim it — and (b) immediately advances
    // next_check_at forward by CLAIM_LEASE_MS as part of that one atomic write. (b) is what makes
    // this safe across the FULL processing window, not just the instant of the update: without it,
    // next_check_at would stay unchanged while the check runs (a site fetch, maybe a social lookup —
    // real wall-clock time), leaving a window where a second concurrent run's claim would still
    // match. If this worker crashes before calling markSuccess/markFailure (which overwrite
    // next_check_at with the real schedule), the lease simply expires and the monitor becomes due
    // again on its own — self-healing recovery of a stuck claim, with no separate unlock/sweep job.
    async claimMonitor(monitor, now) {
      const { data, error } = await supabase
        .from('lead_monitors')
        .update({ last_checked_at: now.toISOString(), next_check_at: new Date(now.getTime() + CLAIM_LEASE_MS).toISOString() })
        .eq('id', monitor.id)
        .eq('next_check_at', monitor.nextCheckAt)
        .select('id');
      if (error) throw error;
      return Boolean(data && data.length);
    },
    async hasRecentSignal({ leadId, category, fingerprint, sinceDays, now }) {
      const since = new Date(now.getTime() - sinceDays * 24 * 60 * 60 * 1000).toISOString();
      const { data, error } = await supabase
        .from('lead_signals')
        .select('id')
        .eq('lead_id', leadId)
        .eq('category', category)
        .eq('fingerprint', fingerprint)
        .gte('detected_at', since)
        .limit(1);
      if (error) throw error;
      return Boolean(data && data.length);
    },
    async insertSignals({ ownerId, leadId, sourceUrl, signals, now }) {
      const rows = signals.map((s) => ({
        owner_id: ownerId,
        lead_id: leadId,
        category: s.category,
        summary: s.summary,
        evidence: s.evidence || null,
        source_url: sourceUrl || null,
        significance: s.significance,
        fingerprint: s.fingerprint,
        detected_at: now.toISOString(),
      }));
      const { error } = await supabase.from('lead_signals').insert(rows);
      if (error) throw error;
    },
    async markSuccess({ monitor, fingerprint, errorMsg, nextCheckAt, now }) {
      const { error } = await supabase
        .from('lead_monitors')
        .update({ fingerprint, last_success_at: (now || new Date()).toISOString(), next_check_at: nextCheckAt.toISOString(), consecutive_failures: 0, last_error: errorMsg || null })
        .eq('id', monitor.id);
      if (error) throw error;
    },
    async markFailure({ monitor, error, consecutiveFailures, nextCheckAt }) {
      const { error: dbError } = await supabase
        .from('lead_monitors')
        .update({ consecutive_failures: consecutiveFailures, last_error: String((error && error.message) || error).slice(0, 500), next_check_at: nextCheckAt.toISOString() })
        .eq('id', monitor.id);
      if (dbError) throw dbError;
    },
  };
}

module.exports = { createSupabaseMonitoringRepo };
