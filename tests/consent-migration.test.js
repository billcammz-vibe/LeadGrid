// Runs the REAL migrations on an in-memory Postgres (PGlite) and exercises the consent log and suppression
// list under real row-level security as two different signed-in users. This is a database-level test of the
// constraints, the append-only policies and the "only lifting is allowed" trigger — not a mock.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import path from 'node:path';
import { root } from './support/cjs.js';

const A = '11111111-1111-1111-1111-111111111111', B = '22222222-2222-2222-2222-222222222222';
let db;
const as = async (uid) => { await db.exec(`reset role; set request.jwt.claim.sub = '${uid}'; set role authenticated;`); };
const sup = async () => { await db.exec('reset role;'); };
const q = (sql, params) => db.query(sql, params);
const fails = async (sql, params) => { try { await q(sql, params); } catch (e) { return e.message; } return null; };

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
  await as(A); await q(`insert into leads (id, name) values ('lead-a', 'A Lead (sample)')`);
  await as(B); await q(`insert into leads (id, name) values ('lead-b', 'B Lead (sample)')`);
});
afterAll(async () => { await db.close(); });

describe('consent_records: append-only, owner-scoped', () => {
  it('a user can add records and read their own', async () => {
    await as(A);
    await q(`insert into consent_records (lead_id, address, basis, source) values ('lead-a', 'owner@a.example', 'express', 'intake form')`);
    expect((await q(`select * from consent_records`)).rows).toHaveLength(1);
  });
  it('owner_id is stamped from the session, and another user cannot see the row', async () => {
    await as(A);
    expect((await q(`select owner_id from consent_records`)).rows[0].owner_id).toBe(A);
    await as(B);
    expect((await q(`select * from consent_records`)).rows).toHaveLength(0);
  });
  it('cannot insert a record owned by someone else', async () => {
    await as(B);
    expect(await fails(`insert into consent_records (owner_id, address, basis) values ('${A}', 'x@a.example', 'express')`)).toMatch(/row-level security/i);
  });
  it('cannot be edited or deleted, even by its owner (no policy = zero rows touched)', async () => {
    await as(A);
    expect((await q(`update consent_records set basis = 'exempt' returning id`)).rows).toHaveLength(0);
    expect((await q(`delete from consent_records returning id`)).rows).toHaveLength(0);
    expect((await q(`select basis from consent_records`)).rows[0].basis).toBe('express');
  });
  it('rejects bad basis, bad or upper-case addresses', async () => {
    await as(A);
    expect(await fails(`insert into consent_records (address, basis) values ('x@a.example', 'because')`)).toMatch(/check/i);
    expect(await fails(`insert into consent_records (address, basis) values ('not-an-email', 'express')`)).toMatch(/check/i);
    expect(await fails(`insert into consent_records (address, basis) values ('X@A.example', 'express')`)).toMatch(/check/i);
  });
  it('survives deleting the lead (lead_id nulled, evidence kept)', async () => {
    await sup();
    await q(`delete from leads where id = 'lead-a'`);
    const r = (await q(`select lead_id, address from consent_records`)).rows;
    expect(r).toHaveLength(1);
    expect(r[0].lead_id).toBeNull();
  });
});

describe('suppressions: lift, never edit or erase', () => {
  it('adds an email and a whole-domain entry; rejects malformed ones', async () => {
    await as(A);
    await q(`insert into suppressions (address, reason, source) values ('gone@a.example', 'unsubscribed', 'reply of 2026-12-01')`);
    await q(`insert into suppressions (address, reason) values ('@blocked.example', 'asked_not_to_contact')`);
    expect(await fails(`insert into suppressions (address, reason) values ('Gone@A.example', 'manual')`)).toMatch(/check/i);
    expect(await fails(`insert into suppressions (address, reason) values ('nonsense', 'manual')`)).toMatch(/check/i);
    expect(await fails(`insert into suppressions (address, reason) values ('x@a.example', 'felt like it')`)).toMatch(/check/i);
  });
  it('only one ACTIVE suppression per address', async () => {
    await as(A);
    expect(await fails(`insert into suppressions (address, reason) values ('gone@a.example', 'manual')`)).toMatch(/duplicate|unique/i);
  });
  it('isolated per user: B sees none of A’s and can add the same address independently', async () => {
    await as(B);
    expect((await q(`select * from suppressions`)).rows).toHaveLength(0);
    await q(`insert into suppressions (address, reason) values ('gone@a.example', 'manual')`);
  });
  it('cannot be deleted', async () => {
    await as(A);
    expect((await q(`delete from suppressions returning id`)).rows).toHaveLength(0);
  });
  it('cannot be edited (address, reason, source, owner…)', async () => {
    await as(A);
    expect(await fails(`update suppressions set address = 'other@a.example' where address = 'gone@a.example'`)).toMatch(/cannot be edited/);
    expect(await fails(`update suppressions set reason = 'manual' where address = 'gone@a.example'`)).toMatch(/cannot be edited/);
    expect(await fails(`update suppressions set created_at = now() - interval '1 year' where address = 'gone@a.example'`)).toMatch(/cannot be edited/);
  });
  it('can be lifted once, which keeps the row as history and frees the address', async () => {
    await as(A);
    await q(`update suppressions set lifted_at = now(), lifted_note = 'asked to be re-added by email' where address = 'gone@a.example'`);
    expect(await fails(`update suppressions set lifted_note = 'rewriting history' where address = 'gone@a.example'`)).toMatch(/already lifted/);
    expect((await q(`select * from suppressions where address = 'gone@a.example'`)).rows).toHaveLength(1);
    await q(`insert into suppressions (address, reason) values ('gone@a.example', 'complained')`); // a new active one is allowed again
    expect((await q(`select * from suppressions where address = 'gone@a.example'`)).rows).toHaveLength(2);
  });
  it('cannot lift or touch another user’s row', async () => {
    await as(B);
    expect((await q(`update suppressions set lifted_at = now() where address = '@blocked.example' returning id`)).rows).toHaveLength(0);
    await as(A);
    expect((await q(`select lifted_at from suppressions where address = '@blocked.example'`)).rows[0].lifted_at).toBeNull();
  });
});
