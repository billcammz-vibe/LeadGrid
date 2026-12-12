// Runs the REAL migrations (including Phase 7's outreach_drafts table) on an in-memory Postgres
// (PGlite) and checks the table's constraints and owner-scoped RLS — same pattern as
// tests/tasks-migration.test.js and tests/lead-monitoring-migration.test.js.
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
  await q(`insert into leads (id, name) values ('od-lead-a', 'A Lead (sample)')`);
  await as(B);
  await q(`insert into leads (id, name) values ('od-lead-b', 'B Lead (sample)')`);
});
afterAll(async () => { await db.close(); });

describe('outreach_drafts shape', () => {
  it('defaults to status draft, with no sent/replied/closed timestamps', async () => {
    await as(A);
    const row = (await q(`insert into outreach_drafts (lead_id, objective) values ('od-lead-a', 'website_redesign') returning status, sent_at, replied_at, closed_at`)).rows[0];
    expect(row.status).toBe('draft');
    expect(row.sent_at).toBeNull(); expect(row.replied_at).toBeNull(); expect(row.closed_at).toBeNull();
  });

  it('rejects an unknown status or objective that is empty/too long', async () => {
    await as(A);
    await expect(q(`insert into outreach_drafts (lead_id, objective, status) values ('od-lead-a', 'website_redesign', 'archived')`)).rejects.toThrow();
    await expect(q(`insert into outreach_drafts (lead_id, objective) values ('od-lead-a', '')`)).rejects.toThrow();
  });

  it('rejects a draft/reviewed row that already carries a sent_at (no send was ever recorded)', async () => {
    await as(A);
    await expect(q(`insert into outreach_drafts (lead_id, objective, status, sent_at) values ('od-lead-a', 'website_redesign', 'draft', now())`)).rejects.toThrow();
  });

  it('requires sent_at whenever status is sent/replied/follow_up_due', async () => {
    await as(A);
    await expect(q(`insert into outreach_drafts (lead_id, objective, status) values ('od-lead-a', 'marketing_services', 'sent')`)).rejects.toThrow();
    const row = (await q(`insert into outreach_drafts (lead_id, objective, status, sent_at) values ('od-lead-a', 'marketing_services', 'sent', now()) returning id`)).rows[0];
    expect(row.id).toBeTruthy();
  });

  it('allows status closed with no sent_at (a draft that was discarded, never sent)', async () => {
    await as(A);
    const row = (await q(`insert into outreach_drafts (lead_id, objective, status, closed_at) values ('od-lead-a', 'business_growth', 'closed', now()) returning id`)).rows[0];
    expect(row.id).toBeTruthy();
  });

  it('rejects a replied_at with no sent_at', async () => {
    await as(A);
    await expect(q(`insert into outreach_drafts (lead_id, objective, status, replied_at) values ('od-lead-a', 'business_growth', 'draft', now())`)).rejects.toThrow();
  });

  it('a draft cannot be attached to a lead you do not own', async () => {
    await as(A);
    await expect(q(`insert into outreach_drafts (lead_id, objective) values ('od-lead-b', 'website_redesign')`)).rejects.toThrow();
  });
});

describe('outreach_drafts: only one non-closed draft per lead+objective', () => {
  it('rejects a second active draft for the same lead and objective', async () => {
    await as(A);
    await q(`insert into outreach_drafts (lead_id, objective) values ('od-lead-a', 'mobile_experience')`);
    await expect(q(`insert into outreach_drafts (lead_id, objective) values ('od-lead-a', 'mobile_experience')`)).rejects.toThrow();
  });
  it('allows a new one once the old one is closed', async () => {
    await as(A);
    await q(`update outreach_drafts set status = 'closed', closed_at = now() where lead_id = 'od-lead-a' and objective = 'mobile_experience'`);
    const row = (await q(`insert into outreach_drafts (lead_id, objective) values ('od-lead-a', 'mobile_experience') returning id`)).rows[0];
    expect(row.id).toBeTruthy();
  });
  it('two different custom objectives (distinguished by their label) can both be active at once', async () => {
    await as(A);
    await q(`insert into outreach_drafts (lead_id, objective, objective_label) values ('od-lead-a', 'custom', 'Partnership idea')`);
    const row = (await q(`insert into outreach_drafts (lead_id, objective, objective_label) values ('od-lead-a', 'custom', 'Referral program') returning id`)).rows[0];
    expect(row.id).toBeTruthy();
    await expect(q(`insert into outreach_drafts (lead_id, objective, objective_label) values ('od-lead-a', 'custom', 'Partnership idea')`)).rejects.toThrow();
  });
});

describe('outreach_drafts RLS: scoped through the parent lead\'s owner', () => {
  it('owner A cannot see owner B\'s outreach drafts at all', async () => {
    await as(B);
    await q(`insert into outreach_drafts (lead_id, objective) values ('od-lead-b', 'booking_capture')`);
    await as(A);
    expect((await q(`select * from outreach_drafts where lead_id = 'od-lead-b'`)).rows).toHaveLength(0);
  });

  it('owner A cannot update or delete owner B\'s outreach draft (e.g. marking it sent)', async () => {
    await as(B);
    const { rows: [bd] } = await q(`select id from outreach_drafts where lead_id = 'od-lead-b'`);
    await as(A);
    expect((await q(`update outreach_drafts set status = 'sent', sent_at = now() where id = $1 returning id`, [bd.id])).rows).toHaveLength(0);
    expect((await q(`delete from outreach_drafts where id = $1 returning id`, [bd.id])).rows).toHaveLength(0);
    await as(B);
    expect((await q(`select status from outreach_drafts where id = $1`, [bd.id])).rows[0].status).toBe('draft');
  });

  it('deleting a lead cascades its outreach drafts', async () => {
    await as(A);
    await q(`insert into leads (id, name) values ('od-lead-cascade', 'Cascade Lead (sample)')`);
    await q(`insert into outreach_drafts (lead_id, objective) values ('od-lead-cascade', 'website_redesign')`);
    await q(`delete from leads where id = 'od-lead-cascade'`);
    expect((await q(`select * from outreach_drafts where lead_id = 'od-lead-cascade'`)).rows).toHaveLength(0);
  });
});

describe('outreach_drafts: lifecycle transitions are validated server-side (Phase 7.1)', () => {
  it('allows the normal draft -> reviewed -> sent -> replied -> follow_up_due -> closed path', async () => {
    await as(A);
    const { rows: [d] } = await q(`insert into outreach_drafts (lead_id, objective) values ('od-lead-a', 'lifecycle-happy') returning id`);
    await q(`update outreach_drafts set status = 'reviewed' where id = $1`, [d.id]);
    await q(`update outreach_drafts set status = 'sent', sent_at = now() where id = $1`, [d.id]);
    await q(`update outreach_drafts set status = 'replied', replied_at = now() where id = $1`, [d.id]);
    await q(`update outreach_drafts set status = 'follow_up_due' where id = $1`, [d.id]);
    const row = (await q(`update outreach_drafts set status = 'closed', closed_at = now() where id = $1 returning status`, [d.id])).rows[0];
    expect(row.status).toBe('closed');
  });

  it('rejects skipping straight from draft to sent', async () => {
    await as(A);
    const { rows: [d] } = await q(`insert into outreach_drafts (lead_id, objective) values ('od-lead-a', 'lifecycle-skip') returning id`);
    await expect(q(`update outreach_drafts set status = 'sent', sent_at = now() where id = $1`, [d.id])).rejects.toThrow();
  });

  it('a closed row can never leave closed (no silent reopening)', async () => {
    await as(A);
    const { rows: [d] } = await q(`insert into outreach_drafts (lead_id, objective, status, closed_at) values ('od-lead-a', 'lifecycle-closed', 'closed', now()) returning id`);
    await expect(q(`update outreach_drafts set status = 'draft', closed_at = null where id = $1`, [d.id])).rejects.toThrow();
    await expect(q(`update outreach_drafts set status = 'reviewed' where id = $1`, [d.id])).rejects.toThrow();
  });

  it('rejects an invalid out-of-order transition (reviewed straight to follow_up_due)', async () => {
    await as(A);
    const { rows: [d] } = await q(`insert into outreach_drafts (lead_id, objective, status) values ('od-lead-a', 'lifecycle-reviewed', 'reviewed') returning id`);
    await expect(q(`update outreach_drafts set status = 'follow_up_due' where id = $1`, [d.id])).rejects.toThrow();
  });

  it('allows reviewed to revert to draft (a legitimate correction)', async () => {
    await as(A);
    const { rows: [d] } = await q(`insert into outreach_drafts (lead_id, objective, status) values ('od-lead-a', 'lifecycle-revert', 'reviewed') returning id`);
    const row = (await q(`update outreach_drafts set status = 'draft' where id = $1 returning status`, [d.id])).rows[0];
    expect(row.status).toBe('draft');
  });

  it('a lifecycle timestamp cannot be changed once recorded (no backdating or clearing)', async () => {
    await as(A);
    const { rows: [d] } = await q(`insert into outreach_drafts (lead_id, objective, status, sent_at) values ('od-lead-a', 'lifecycle-ts', 'sent', now()) returning id, sent_at`);
    await expect(q(`update outreach_drafts set sent_at = $2 where id = $1`, [d.id, new Date(Date.now() - 86400000).toISOString()])).rejects.toThrow();
    await expect(q(`update outreach_drafts set status = 'reviewed', sent_at = null where id = $1`, [d.id])).rejects.toThrow();
  });

  it('a no-op update that leaves status unchanged is unaffected by the transition guard', async () => {
    await as(A);
    const { rows: [d] } = await q(`insert into outreach_drafts (lead_id, objective) values ('od-lead-a', 'lifecycle-noop') returning id`);
    const row = (await q(`update outreach_drafts set subject = 'Edited subject' where id = $1 returning status, subject`, [d.id])).rows[0];
    expect(row.status).toBe('draft');
    expect(row.subject).toBe('Edited subject');
  });
});

describe('outreach_drafts.signal_id', () => {
  it('survives the referenced signal being deleted (set null, not cascaded)', async () => {
    await as(A);
    const { rows: [sig] } = await q(`insert into lead_signals (lead_id, category, summary, significance, fingerprint) values ('od-lead-a', 'website_down', 'down', 60, 'down') returning id`);
    const { rows: [d] } = await q(`insert into outreach_drafts (lead_id, objective, signal_id) values ('od-lead-a', 'monitoring_signal', $1) returning id`, [sig.id]);
    await q(`delete from lead_signals where id = $1`, [sig.id]);
    expect((await q(`select signal_id from outreach_drafts where id = $1`, [d.id])).rows[0].signal_id).toBeNull();
  });
});
