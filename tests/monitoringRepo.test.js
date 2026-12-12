// Phase 6: server/monitoringRepo.js — the Supabase-backed repo adapter. Exercised against a small
// fake chainable client (there is no paid/live Supabase call here, and no existing fixture for a
// chainable supabase-js client elsewhere in tests/ to reuse) so the row-shape mapping and the
// error-propagation contract runMonitoringBatch relies on are verified without a real database.
import { describe, it, expect, vi } from 'vitest';
import { createSupabaseMonitoringRepo } from '../server/monitoringRepo.js';

function fakeSupabase(queuesByTable) {
  const calls = [];
  return {
    calls,
    from(table) {
      const rec = { table, ops: [] };
      calls.push(rec);
      const builder = {
        select: (...a) => { rec.ops.push(['select', a]); return builder; },
        eq: (...a) => { rec.ops.push(['eq', a]); return builder; },
        lte: (...a) => { rec.ops.push(['lte', a]); return builder; },
        gte: (...a) => { rec.ops.push(['gte', a]); return builder; },
        order: (...a) => { rec.ops.push(['order', a]); return builder; },
        limit: (...a) => { rec.ops.push(['limit', a]); return builder; },
        update: (payload) => { rec.ops.push(['update', [payload]]); return builder; },
        insert: (rows) => { rec.ops.push(['insert', [rows]]); return builder; },
        then: (resolve, reject) => {
          const q = queuesByTable[table];
          const result = Array.isArray(q) ? q.shift() : q;
          Promise.resolve(result || { data: null, error: null }).then(resolve, reject);
        },
      };
      return builder;
    },
  };
}

describe('fetchDueMonitors', () => {
  it('maps DB rows (snake_case, nested leads join) to the camelCase shape runMonitoringBatch expects', async () => {
    const sb = fakeSupabase({
      lead_monitors: [{
        data: [{
          id: 'm1', owner_id: 'u1', fingerprint: { reachable: true }, signal_types: ['website_down'],
          min_significance: 40, cooldown_days: 10, frequency: 'daily', consecutive_failures: 2, next_check_at: '2026-01-01T00:00:00Z',
          leads: { id: 'lead-1', name: 'Acme', city: 'Metropolis', web: 'acme.test', socials: { instagram: '@acme' }, owner_id: 'u1' },
        }],
        error: null,
      }],
    });
    const repo = createSupabaseMonitoringRepo(sb);
    const due = await repo.fetchDueMonitors({ limit: 10, now: new Date('2026-01-02T00:00:00Z') });
    expect(due).toEqual([{
      id: 'm1', ownerId: 'u1', lead: { id: 'lead-1', name: 'Acme', city: 'Metropolis', web: 'acme.test', socials: { instagram: '@acme' } },
      fingerprint: { reachable: true }, signalTypes: ['website_down'], minSignificance: 40, cooldownDays: 10,
      frequency: 'daily', consecutiveFailures: 2, nextCheckAt: '2026-01-01T00:00:00Z',
    }]);
  });

  it('drops a monitor row whose lead was already deleted (no joined leads row) instead of crashing', async () => {
    const sb = fakeSupabase({ lead_monitors: [{ data: [{ id: 'm1', leads: null }, { id: 'm2', owner_id: 'u1', leads: { id: 'lead-2', socials: {}, owner_id: 'u1' } }], error: null }] });
    const repo = createSupabaseMonitoringRepo(sb);
    const due = await repo.fetchDueMonitors({ limit: 10, now: new Date() });
    expect(due.map((m) => m.id)).toEqual(['m2']);
  });

  it('propagates a query error', async () => {
    const sb = fakeSupabase({ lead_monitors: [{ data: null, error: new Error('db down') }] });
    const repo = createSupabaseMonitoringRepo(sb);
    await expect(repo.fetchDueMonitors({ limit: 10, now: new Date() })).rejects.toThrow('db down');
  });

  // Phase 6.1: defense in depth. RLS already guarantees a monitor's owner_id matches its lead's
  // owner_id at write time, but this query runs with the service-role key, which bypasses RLS —
  // this filter is the one remaining check against a future bug elsewhere ever letting a monitor
  // process (and write signals for) a lead it doesn't actually belong to.
  it('skips a monitor whose owner_id does not match its lead\'s owner_id, without crashing the batch', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sb = fakeSupabase({
      lead_monitors: [{
        data: [
          { id: 'm-mismatch', owner_id: 'attacker', leads: { id: 'lead-1', socials: {}, owner_id: 'victim' } },
          { id: 'm-ok', owner_id: 'u1', leads: { id: 'lead-2', socials: {}, owner_id: 'u1' } },
        ],
        error: null,
      }],
    });
    const repo = createSupabaseMonitoringRepo(sb);
    const due = await repo.fetchDueMonitors({ limit: 10, now: new Date() });
    expect(due.map((m) => m.id)).toEqual(['m-ok']);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('claimMonitor', () => {
  it('true when the optimistic update matched a row', async () => {
    const sb = fakeSupabase({ lead_monitors: [{ data: [{ id: 'm1' }], error: null }] });
    const repo = createSupabaseMonitoringRepo(sb);
    expect(await repo.claimMonitor({ id: 'm1', nextCheckAt: '2026-01-01T00:00:00Z' }, new Date())).toBe(true);
  });
  it('false when another run already claimed it (no row matched)', async () => {
    const sb = fakeSupabase({ lead_monitors: [{ data: [], error: null }] });
    const repo = createSupabaseMonitoringRepo(sb);
    expect(await repo.claimMonitor({ id: 'm1', nextCheckAt: '2026-01-01T00:00:00Z' }, new Date())).toBe(false);
  });

  // Phase 6.1: the claim itself advances next_check_at forward (a short "lease"), as part of the
  // SAME atomic update that checks the old value — this is what closes the race for the whole
  // processing window (not just the instant of the UPDATE), and is also what lets a crashed
  // worker's claim self-heal once the lease naturally expires.
  describe('Phase 6.1: the claim is a lease, not just a flag', () => {
    it('bumps next_check_at forward (into the future) as part of the claiming update, atomically with the old-value match', async () => {
      const sb = fakeSupabase({ lead_monitors: [{ data: [{ id: 'm1' }], error: null }] });
      const repo = createSupabaseMonitoringRepo(sb);
      const now = new Date('2026-01-01T00:00:00Z');
      await repo.claimMonitor({ id: 'm1', nextCheckAt: '2025-12-31T00:00:00Z' }, now);
      const call = sb.calls.find((c) => c.table === 'lead_monitors');
      const [updatePayload] = call.ops.find((o) => o[0] === 'update')[1];
      const [, eqNextCheckArgs] = call.ops.filter((o) => o[0] === 'eq').find((o) => o[1][0] === 'next_check_at');
      expect(eqNextCheckArgs[1]).toBe('2025-12-31T00:00:00Z'); // still matches against the OLD value
      expect(new Date(updatePayload.next_check_at).getTime()).toBeGreaterThan(now.getTime()); // but writes a future one
    });

    it('two concurrent claims against the same stale next_check_at: only the first can succeed, because the second now finds a different row', async () => {
      // Simulate the race directly: the fake responds as if the first claim already changed
      // next_check_at, so a second claim built from the SAME stale monitor snapshot finds no match.
      const sb = fakeSupabase({ lead_monitors: [{ data: [], error: null }] });
      const repo = createSupabaseMonitoringRepo(sb);
      const staleMonitor = { id: 'm1', nextCheckAt: '2025-12-31T00:00:00Z' };
      expect(await repo.claimMonitor(staleMonitor, new Date('2026-01-01T00:00:00Z'))).toBe(false);
    });
  });
});

describe('hasRecentSignal / insertSignals', () => {
  it('reports a duplicate within the cooldown window', async () => {
    const sb = fakeSupabase({ lead_signals: [{ data: [{ id: 's1' }], error: null }] });
    const repo = createSupabaseMonitoringRepo(sb);
    expect(await repo.hasRecentSignal({ leadId: 'lead-1', category: 'website_down', fingerprint: 'down', sinceDays: 7, now: new Date() })).toBe(true);
  });
  it('inserts owner_id/lead_id/source_url onto every signal row', async () => {
    const sb = fakeSupabase({ lead_signals: [{ data: null, error: null }] });
    const repo = createSupabaseMonitoringRepo(sb);
    await repo.insertSignals({ ownerId: 'u1', leadId: 'lead-1', sourceUrl: 'acme.test', signals: [{ category: 'website_down', summary: 's', evidence: 'e', significance: 60, fingerprint: 'down' }], now: new Date('2026-01-01T00:00:00Z') });
    const insertCall = sb.calls.find((c) => c.table === 'lead_signals').ops.find((o) => o[0] === 'insert');
    expect(insertCall[1][0]).toEqual([{ owner_id: 'u1', lead_id: 'lead-1', category: 'website_down', summary: 's', evidence: 'e', source_url: 'acme.test', significance: 60, fingerprint: 'down', detected_at: '2026-01-01T00:00:00.000Z' }]);
  });
  it('propagates an insert error', async () => {
    const sb = fakeSupabase({ lead_signals: [{ data: null, error: new Error('constraint violated') }] });
    const repo = createSupabaseMonitoringRepo(sb);
    await expect(repo.insertSignals({ ownerId: 'u1', leadId: 'l1', signals: [{ category: 'website_down', summary: 's', significance: 60, fingerprint: 'f' }], now: new Date() })).rejects.toThrow('constraint violated');
  });
});

describe('markSuccess / markFailure', () => {
  it('markFailure truncates an overlong error message to 500 chars', async () => {
    const sb = fakeSupabase({ lead_monitors: [{ data: null, error: null }] });
    const repo = createSupabaseMonitoringRepo(sb);
    await repo.markFailure({ monitor: { id: 'm1' }, error: new Error('x'.repeat(1000)), consecutiveFailures: 1, nextCheckAt: new Date('2026-01-01T00:00:00Z') });
    const updateCall = sb.calls.find((c) => c.table === 'lead_monitors').ops.find((o) => o[0] === 'update');
    expect(updateCall[1][0].last_error.length).toBe(500);
  });
  it('propagates a write error from markSuccess', async () => {
    const sb = fakeSupabase({ lead_monitors: [{ data: null, error: new Error('write failed') }] });
    const repo = createSupabaseMonitoringRepo(sb);
    await expect(repo.markSuccess({ monitor: { id: 'm1' }, fingerprint: {}, errorMsg: null, nextCheckAt: new Date() })).rejects.toThrow('write failed');
  });
  it('markSuccess records last_success_at from the injected `now`, not the wall clock (deterministic, testable)', async () => {
    const sb = fakeSupabase({ lead_monitors: [{ data: null, error: null }] });
    const repo = createSupabaseMonitoringRepo(sb);
    await repo.markSuccess({ monitor: { id: 'm1' }, fingerprint: {}, errorMsg: null, nextCheckAt: new Date('2026-02-01T00:00:00Z'), now: new Date('2026-01-01T00:00:00Z') });
    const updateCall = sb.calls.find((c) => c.table === 'lead_monitors').ops.find((o) => o[0] === 'update');
    expect(updateCall[1][0].last_success_at).toBe('2026-01-01T00:00:00.000Z');
  });
});
