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
        .select('*, leads(id, name, city, web, socials)')
        .eq('enabled', true)
        .lte('next_check_at', now.toISOString())
        .order('next_check_at', { ascending: true })
        .limit(limit);
      if (error) throw error;
      // A lead deleted out from under its monitor (cascade hasn't caught up, or a race) has no
      // `leads` row left to join — skip it rather than crash the whole batch on one bad row.
      return (data || []).filter((row) => row.leads).map(toClientMonitor);
    },
    // Optimistic claim: only succeeds if next_check_at still matches what we just read, so a
    // concurrent run (overlapping cron trigger, or a manual one racing it) can't double-process
    // the same monitor in the same cycle.
    async claimMonitor(monitor, now) {
      const { data, error } = await supabase
        .from('lead_monitors')
        .update({ last_checked_at: now.toISOString() })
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
    async markSuccess({ monitor, fingerprint, errorMsg, nextCheckAt }) {
      const { error } = await supabase
        .from('lead_monitors')
        .update({ fingerprint, last_success_at: new Date().toISOString(), next_check_at: nextCheckAt.toISOString(), consecutive_failures: 0, last_error: errorMsg || null })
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
