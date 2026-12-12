// Phase 5 (Universal ICP onboarding) deliberately adds no migration: the ICP lives in the existing
// hunter_settings.brief jsonb column (see src/hunter.js's DEFAULT_BRIEF header comment for why).
// This test runs the REAL migrations on an in-memory Postgres (PGlite), the same pattern
// tests/tasks-migration.test.js and tests/opportunityScore-migration.test.js use, and proves that
// the existing owner-scoped RLS on hunter_settings (unchanged by this phase) still isolates an
// ICP-shaped brief between two different signed-in users, and that an old-style brief (no ICP
// fields at all) still round-trips — the backward-compatibility guarantee this phase promised.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import path from 'node:path';
import { root } from './support/cjs.js';

const A = '77777777-7777-7777-7777-777777777777', B = '88888888-8888-8888-8888-888888888888';
let db;
const as = async (uid) => { await db.exec(`reset role; set request.jwt.claim.sub = '${uid}'; set role authenticated;`); };
const sup = async () => { await db.exec('reset role;'); };
const q = (sql, params) => db.query(sql, params);
const fails = async (sql, params) => { try { await q(sql, params); return null; } catch (e) { return e.message; } };

const icpBrief = {
  offer: 'Booking websites for local clinics', idealClient: 'Dental clinics', area: 'Toronto, ON',
  customerType: 'Web design agency', industries: ['Dental', 'Hair salons'], targetSize: '1-20 staff',
  problems: 'No online booking', signals: 'Recently opened', exclusions: ['Franchise'], minEvidence: 'A dated public complaint',
  customInstructions: 'Prefer clinics over spas',
};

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
});
afterAll(async () => { await db.close(); });

describe('hunter_settings.brief holds the ICP — no migration needed, existing RLS still applies', () => {
  it('a user can save and read back an ICP-shaped brief under their own row', async () => {
    await as(A);
    await q(`insert into hunter_settings (id, brief) values ('default', $1::jsonb)`, [JSON.stringify(icpBrief)]);
    const row = (await q(`select brief from hunter_settings where id = 'default'`)).rows[0];
    expect(row.brief.customerType).toBe('Web design agency');
    expect(row.brief.industries).toEqual(['Dental', 'Hair salons']);
    expect(row.brief.exclusions).toEqual(['Franchise']);
  });

  it('owner_id defaults to the signed-in user, not something the client can spoof', async () => {
    const row = (await q(`select owner_id from hunter_settings where id = 'default'`)).rows[0];
    expect(row.owner_id).toBe(A);
  });

  it('a second user cannot see the first user\'s ICP', async () => {
    await as(B);
    const rows = (await q(`select brief from hunter_settings`)).rows;
    expect(rows).toHaveLength(0);
  });

  it('a second user saving their own ICP does not collide with or expose the first (same id = \'default\', different owner_id)', async () => {
    await as(B);
    await q(`insert into hunter_settings (id, brief) values ('default', $1::jsonb)`, [JSON.stringify({ offer: 'SEO', idealClient: 'Restaurants', area: 'Ottawa' })]);
    const mine = (await q(`select brief from hunter_settings where id = 'default'`)).rows;
    expect(mine).toHaveLength(1);
    expect(mine[0].brief.offer).toBe('SEO');
    await as(A);
    const stillMine = (await q(`select brief from hunter_settings where id = 'default'`)).rows[0];
    expect(stillMine.brief.offer).toBe('Booking websites for local clinics');
  });

  it('a second user cannot update the first user\'s row', async () => {
    await as(B);
    await q(`update hunter_settings set brief = '{"offer":"hijacked"}'::jsonb where owner_id = '${A}'`);
    await as(A);
    const row = (await q(`select brief from hunter_settings where id = 'default'`)).rows[0];
    expect(row.brief.offer).not.toBe('hijacked');
  });

  it('a second user cannot delete the first user\'s row', async () => {
    await as(B);
    await q(`delete from hunter_settings where owner_id = '${A}'`);
    await as(A);
    const rows = (await q(`select 1 from hunter_settings where id = 'default'`)).rows;
    expect(rows).toHaveLength(1);
  });

  it('upsert (the client\'s save path) updates only the caller\'s own row', async () => {
    await as(A);
    await q(`insert into hunter_settings (id, brief) values ('default', $1::jsonb)
      on conflict (owner_id, id) do update set brief = excluded.brief`, [JSON.stringify({ ...icpBrief, customerType: 'Updated agency' })]);
    const row = (await q(`select brief from hunter_settings where id = 'default'`)).rows[0];
    expect(row.brief.customerType).toBe('Updated agency');
    await as(B);
    const bRow = (await q(`select brief from hunter_settings where id = 'default'`)).rows[0];
    expect(bRow.brief.customerType).toBeUndefined(); // B's row is untouched by A's upsert
  });

  it('an old-style brief with no ICP fields at all still round-trips (backward compatibility)', async () => {
    const C = '99999999-9999-9999-9999-999999999999';
    await sup(); await q(`insert into auth.users values ('${C}')`);
    await as(C);
    const legacy = { offer: 'Old offer', idealClient: 'Old client', area: 'Old area', proof: '', senderName: '', senderCompany: '' };
    await q(`insert into hunter_settings (id, brief) values ('default', $1::jsonb)`, [JSON.stringify(legacy)]);
    const row = (await q(`select brief from hunter_settings where id = 'default'`)).rows[0];
    expect(row.brief.offer).toBe('Old offer');
    expect(row.brief.industries).toBeUndefined(); // never written — the app's own DEFAULT_BRIEF merge supplies [] on read
  });

  it('no schema constraint rejects a brief shaped however the client likes (jsonb stays schema-less by design)', async () => {
    await as(A);
    const err = await fails(`insert into hunter_settings (id, brief) values ('weird', $1::jsonb)`, [JSON.stringify({ anything: 'goes', nested: { a: 1 } })]);
    expect(err).toBeNull();
  });
});
