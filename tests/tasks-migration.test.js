// Runs the REAL migrations (including Phase 4's tasks table) on an in-memory Postgres (PGlite) and
// checks the table's constraints and owner-scoped RLS, the same pattern
// tests/opportunityScore-migration.test.js and tests/consent-migration.test.js use.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import path from 'node:path';
import { root } from './support/cjs.js';

const A = '55555555-5555-5555-5555-555555555555', B = '66666666-6666-6666-6666-666666666666';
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
  await q(`insert into leads (id, name) values ('lead-a', 'A Lead (sample)')`);
  await as(B);
  await q(`insert into leads (id, name) values ('lead-b', 'B Lead (sample)')`);
});
afterAll(async () => { await db.close(); });

describe('tasks table shape', () => {
  it('a task needs a title, a lead_id and a due_at; status defaults to open with no completed_at', async () => {
    await as(A);
    const row = (await q(
      `insert into tasks (lead_id, title, due_at) values ('lead-a', 'Call back', now()) returning status, completed_at, description`,
    )).rows[0];
    expect(row.status).toBe('open');
    expect(row.completed_at).toBeNull();
    expect(row.description).toBeNull();
  });

  it('rejects an empty title', async () => {
    await as(A);
    await expect(q(`insert into tasks (lead_id, title, due_at) values ('lead-a', '', now())`)).rejects.toThrow();
  });

  it('rejects an unknown status', async () => {
    await as(A);
    await expect(q(`insert into tasks (lead_id, title, due_at, status) values ('lead-a', 'x', now(), 'snoozed')`)).rejects.toThrow();
  });

  it('a task cannot be marked done/cancelled without completed_at, or open with one set', async () => {
    await as(A);
    await expect(q(`insert into tasks (lead_id, title, due_at, status) values ('lead-a', 'x', now(), 'done')`)).rejects.toThrow();
    await expect(q(`insert into tasks (lead_id, title, due_at, status, completed_at) values ('lead-a', 'x', now(), 'open', now())`)).rejects.toThrow();
  });

  it('completing a task sets status and completed_at together; rescheduling an open task just moves due_at', async () => {
    await as(A);
    const { rows: [t] } = await q(`insert into tasks (lead_id, title, due_at) values ('lead-a', 'Follow up', now()) returning id`);
    await q(`update tasks set status = 'done', completed_at = now() where id = $1`, [t.id]);
    let row = (await q(`select status, completed_at from tasks where id = $1`, [t.id])).rows[0];
    expect(row.status).toBe('done');
    expect(row.completed_at).not.toBeNull();

    const { rows: [t2] } = await q(`insert into tasks (lead_id, title, due_at) values ('lead-a', 'Reschedule me', now()) returning id`);
    const newDue = new Date(Date.now() + 86400000).toISOString();
    await q(`update tasks set due_at = $1 where id = $2`, [newDue, t2.id]);
    row = (await q(`select due_at, status from tasks where id = $1`, [t2.id])).rows[0];
    expect(row.status).toBe('open');
    expect(new Date(row.due_at).toISOString()).toBe(newDue);
  });

  it('cancelling works the same way as completing', async () => {
    await as(A);
    const { rows: [t] } = await q(`insert into tasks (lead_id, title, due_at) values ('lead-a', 'Cancel me', now()) returning id`);
    await q(`update tasks set status = 'cancelled', completed_at = now() where id = $1`, [t.id]);
    expect((await q(`select status from tasks where id = $1`, [t.id])).rows[0].status).toBe('cancelled');
  });

  it('a task cannot be attached to a lead you do not own', async () => {
    await as(A);
    await expect(q(`insert into tasks (lead_id, title, due_at) values ('lead-b', 'x', now())`)).rejects.toThrow();
  });
});

describe('tasks RLS: scoped through the parent lead\'s owner, like events/lead_history', () => {
  it('owner A cannot see owner B\'s tasks at all', async () => {
    await as(B);
    await q(`insert into tasks (lead_id, title, due_at) values ('lead-b', 'B task', now())`);
    await as(A);
    expect((await q(`select * from tasks`)).rows.filter((r) => r.title === 'B task')).toHaveLength(0);
  });

  it('owner A cannot update or delete owner B\'s task', async () => {
    await as(B);
    const { rows: [bt] } = await q(`select id from tasks where title = 'B task'`);
    await as(A);
    expect((await q(`update tasks set title = 'hijacked' where id = $1 returning id`, [bt.id])).rows).toHaveLength(0);
    expect((await q(`delete from tasks where id = $1 returning id`, [bt.id])).rows).toHaveLength(0);
    await as(B);
    expect((await q(`select title from tasks where id = $1`, [bt.id])).rows[0].title).toBe('B task');
  });

  it('deleting a lead cascades its tasks', async () => {
    await as(A);
    await q(`insert into leads (id, name) values ('lead-cascade', 'Cascade Lead (sample)')`);
    await q(`insert into tasks (lead_id, title, due_at) values ('lead-cascade', 'goes with the lead', now())`);
    await q(`delete from leads where id = 'lead-cascade'`);
    expect((await q(`select * from tasks where lead_id = 'lead-cascade'`)).rows).toHaveLength(0);
  });
});
