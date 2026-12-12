// Runs the REAL migrations (including Phase 6's lead_monitors/lead_signals) on an in-memory
// Postgres (PGlite) and checks their constraints, the per-owner monitor cap, and owner-scoped RLS —
// the same pattern tests/tasks-migration.test.js uses.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import path from 'node:path';
import { root } from './support/cjs.js';

const A = '77777777-7777-7777-7777-777777777777', B = '88888888-8888-8888-8888-888888888888';
let db;
const as = async (uid) => { await db.exec(`reset role; set request.jwt.claim.sub = '${uid}'; set role authenticated;`); };
const q = (sql, params) => db.query(sql, params);

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    create role anon nologin; create role authenticated nologin; create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    create function auth.role() returns text language sql stable as $$ select 'authenticated'::text $$;
  `);
  const dir = path.join(root, 'supabase', 'migrations');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) await db.exec(fs.readFileSync(path.join(dir, f), 'utf8'));
  await db.exec(`grant usage on schema public to authenticated; grant all on all tables in schema public to authenticated;
    insert into auth.users values ('${A}'), ('${B}');`);
  await as(A);
  await q(`insert into leads (id, name) values ('lm-lead-a', 'A Lead (sample)')`);
  await as(B);
  await q(`insert into leads (id, name) values ('lm-lead-b', 'B Lead (sample)')`);
});
afterAll(async () => { await db.close(); });

describe('lead_monitors table shape', () => {
  it('defaults: enabled, weekly, every signal type, significance 50, cooldown 7', async () => {
    await as(A);
    const row = (await q(`insert into lead_monitors (lead_id) values ('lm-lead-a') returning enabled, frequency, signal_types, min_significance, cooldown_days, consecutive_failures`)).rows[0];
    expect(row.enabled).toBe(true);
    expect(row.frequency).toBe('weekly');
    expect(row.signal_types).toHaveLength(5);
    expect(row.min_significance).toBe(50);
    expect(row.cooldown_days).toBe(7);
    expect(row.consecutive_failures).toBe(0);
    await q(`delete from lead_monitors where lead_id = 'lm-lead-a'`);
  });

  it('rejects an unknown frequency, an out-of-range significance, and an out-of-range cooldown', async () => {
    await as(A);
    await expect(q(`insert into lead_monitors (lead_id, frequency) values ('lm-lead-a', 'hourly')`)).rejects.toThrow();
    await expect(q(`insert into lead_monitors (lead_id, min_significance) values ('lm-lead-a', 150)`)).rejects.toThrow();
    await expect(q(`insert into lead_monitors (lead_id, cooldown_days) values ('lm-lead-a', 0)`)).rejects.toThrow();
  });

  it('only one monitor per lead', async () => {
    await as(A);
    await q(`insert into lead_monitors (lead_id) values ('lm-lead-a')`);
    await expect(q(`insert into lead_monitors (lead_id) values ('lm-lead-a')`)).rejects.toThrow();
    await q(`delete from lead_monitors where lead_id = 'lm-lead-a'`);
  });

  it('cannot be attached to a lead you do not own', async () => {
    await as(A);
    await expect(q(`insert into lead_monitors (lead_id) values ('lm-lead-b')`)).rejects.toThrow();
  });

  it('enforces a per-owner cap on active (enabled) monitors', async () => {
    await as(A);
    for (let i = 0; i < 50; i++) {
      await q(`insert into leads (id, name) values ($1, 'Cap Lead')`, [`lm-cap-${i}`]);
      await q(`insert into lead_monitors (lead_id) values ($1)`, [`lm-cap-${i}`]);
    }
    await q(`insert into leads (id, name) values ('lm-cap-over', 'Over Cap Lead')`);
    await expect(q(`insert into lead_monitors (lead_id) values ('lm-cap-over')`)).rejects.toThrow(/at most 50/);
    // a disabled monitor does not count against the cap
    await q(`insert into lead_monitors (lead_id, enabled) values ('lm-cap-over', false)`);
    // clean up so later tests in this file aren't run against an owner already at the cap
    await q(`delete from lead_monitors where lead_id like 'lm-cap-%'`);
  }, 20000);
});

describe('lead_monitors RLS: scoped through the parent lead\'s owner', () => {
  it('owner A cannot see or write owner B\'s monitor', async () => {
    await as(B);
    await q(`insert into lead_monitors (lead_id) values ('lm-lead-b')`);
    const { rows: [bm] } = await q(`select id from lead_monitors where lead_id = 'lm-lead-b'`);
    await as(A);
    expect((await q(`select * from lead_monitors where id = $1`, [bm.id])).rows).toHaveLength(0);
    expect((await q(`update lead_monitors set enabled = false where id = $1 returning id`, [bm.id])).rows).toHaveLength(0);
    expect((await q(`delete from lead_monitors where id = $1 returning id`, [bm.id])).rows).toHaveLength(0);
  });

  it('deleting a lead cascades its monitor', async () => {
    await as(A);
    await q(`insert into leads (id, name) values ('lm-cascade', 'Cascade Lead')`);
    await q(`insert into lead_monitors (lead_id) values ('lm-cascade')`);
    await q(`delete from leads where id = 'lm-cascade'`);
    expect((await q(`select * from lead_monitors where lead_id = 'lm-cascade'`)).rows).toHaveLength(0);
  });
});

describe('lead_signals table shape', () => {
  it('a signal needs a category, summary and fingerprint; status defaults to new with no resolved_at', async () => {
    await as(A);
    const row = (await q(
      `insert into lead_signals (lead_id, category, summary, fingerprint) values ('lm-lead-a', 'website_down', 'Site is down', 'down') returning status, resolved_at`,
    )).rows[0];
    expect(row.status).toBe('new');
    expect(row.resolved_at).toBeNull();
  });

  it('rejects an unknown category or status', async () => {
    await as(A);
    await expect(q(`insert into lead_signals (lead_id, category, summary, fingerprint) values ('lm-lead-a', 'alien_invasion', 'x', 'f')`)).rejects.toThrow();
    await expect(q(`insert into lead_signals (lead_id, category, summary, fingerprint, status) values ('lm-lead-a', 'website_down', 'x', 'f', 'archived')`)).rejects.toThrow();
  });

  it('a signal cannot be dismissed/converted without resolved_at, or left new with one set', async () => {
    await as(A);
    await expect(q(`insert into lead_signals (lead_id, category, summary, fingerprint, status) values ('lm-lead-a', 'website_down', 'x', 'f2', 'dismissed')`)).rejects.toThrow();
    await expect(q(`insert into lead_signals (lead_id, category, summary, fingerprint, resolved_at) values ('lm-lead-a', 'website_down', 'x', 'f3', now())`)).rejects.toThrow();
  });

  it('dismissing and converting both set status + resolved_at together', async () => {
    await as(A);
    const { rows: [s1] } = await q(`insert into lead_signals (lead_id, category, summary, fingerprint) values ('lm-lead-a', 'website_down', 'x', 'f4') returning id`);
    await q(`update lead_signals set status = 'dismissed', resolved_at = now() where id = $1`, [s1.id]);
    expect((await q(`select status from lead_signals where id = $1`, [s1.id])).rows[0].status).toBe('dismissed');

    const { rows: [s2] } = await q(`insert into lead_signals (lead_id, category, summary, fingerprint) values ('lm-lead-a', 'website_down', 'x', 'f5') returning id`);
    await q(`update lead_signals set status = 'converted', resolved_at = now() where id = $1`, [s2.id]);
    expect((await q(`select status from lead_signals where id = $1`, [s2.id])).rows[0].status).toBe('converted');
  });

  it('cannot be attached to a lead you do not own', async () => {
    await as(A);
    await expect(q(`insert into lead_signals (lead_id, category, summary, fingerprint) values ('lm-lead-b', 'website_down', 'x', 'f6')`)).rejects.toThrow();
  });
});

describe('lead_signals RLS: scoped through the parent lead\'s owner', () => {
  it('owner A cannot see owner B\'s signals at all', async () => {
    await as(B);
    await q(`insert into lead_signals (lead_id, category, summary, fingerprint) values ('lm-lead-b', 'website_down', 'B signal', 'fb')`);
    await as(A);
    expect((await q(`select * from lead_signals`)).rows.filter((r) => r.summary === 'B signal')).toHaveLength(0);
  });

  it('deleting a lead cascades its signals', async () => {
    await as(A);
    await q(`insert into leads (id, name) values ('lm-sig-cascade', 'Cascade Lead 2')`);
    await q(`insert into lead_signals (lead_id, category, summary, fingerprint) values ('lm-sig-cascade', 'website_down', 'x', 'f7')`);
    await q(`delete from leads where id = 'lm-sig-cascade'`);
    expect((await q(`select * from lead_signals where lead_id = 'lm-sig-cascade'`)).rows).toHaveLength(0);
  });

  // Phase 6.1: this is the exact boundary the Dashboard's dismiss/convert actions depend on — a
  // security test the Phase 6 suite named (SELECT isolation, cascade) but never actually wrote for
  // UPDATE/DELETE.
  it('owner A cannot dismiss, convert, or otherwise update owner B\'s signal', async () => {
    await as(B);
    await q(`insert into lead_signals (lead_id, category, summary, fingerprint) values ('lm-lead-b', 'website_down', 'B signal to protect', 'fprotect')`);
    const { rows: [bs] } = await q(`select id from lead_signals where fingerprint = 'fprotect'`);
    await as(A);
    expect((await q(`update lead_signals set status = 'dismissed', resolved_at = now() where id = $1 returning id`, [bs.id])).rows).toHaveLength(0);
    expect((await q(`update lead_signals set status = 'converted', resolved_at = now() where id = $1 returning id`, [bs.id])).rows).toHaveLength(0);
    expect((await q(`delete from lead_signals where id = $1 returning id`, [bs.id])).rows).toHaveLength(0);
    await as(B);
    expect((await q(`select status from lead_signals where id = $1`, [bs.id])).rows[0].status).toBe('new');
  });

  it('owner A cannot turn monitoring on/off for, or change the settings of, owner B\'s monitor', async () => {
    await as(B);
    // lm-lead-b already has owner B's monitor from an earlier test in this file; reuse it rather
    // than insert a second one (lead_monitors_one_per_lead would reject that).
    const { rows: [bm] } = await q(`select id, min_significance from lead_monitors where lead_id = 'lm-lead-b'`);
    await as(A);
    expect((await q(`update lead_monitors set min_significance = 0 where id = $1 returning id`, [bm.id])).rows).toHaveLength(0);
    await as(B);
    expect((await q(`select min_significance from lead_monitors where id = $1`, [bm.id])).rows[0].min_significance).toBe(bm.min_significance);
  });
});
