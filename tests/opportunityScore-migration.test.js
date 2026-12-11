// Runs the REAL migrations (including Phase 2's opportunity_score columns) on an in-memory
// Postgres (PGlite) and checks persistence, backward compatibility, and owner-scoped RLS for the
// two new columns — the same pattern tests/consent-migration.test.js uses for the suppression list.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import path from 'node:path';
import { root } from './support/cjs.js';

const A = '33333333-3333-3333-3333-333333333333', B = '44444444-4444-4444-4444-444444444444';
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
});
afterAll(async () => { await db.close(); });

describe('opportunity_score columns', () => {
  it('exist, are nullable, and never auto-populate for a lead inserted without one (no fabricated historical scores)', async () => {
    await as(A);
    await q(`insert into leads (id, name, score) values ('lead-legacy', 'Legacy Lead (sample)', 55)`);
    const row = (await q(`select score, opportunity_score, opportunity_breakdown, opportunity_score_version from leads where id = 'lead-legacy'`)).rows[0];
    expect(row.score).toBe(55); // the legacy field is untouched
    expect(row.opportunity_score).toBeNull();
    expect(row.opportunity_breakdown).toBeNull();
    expect(row.opportunity_score_version).toBeNull();
  });

  it('accepts and round-trips a score, a jsonb breakdown, and a version together', async () => {
    await as(A);
    await q(
      `insert into leads (id, name, score, opportunity_score, opportunity_breakdown, opportunity_score_version)
       values ('lead-scored', 'Scored Lead (sample)', 55, 72, $1, 1)`,
      [JSON.stringify({ score: 72, category: 'High', breakdown: { businessFit: { value: 80 } } })],
    );
    const row = (await q(`select opportunity_score, opportunity_breakdown, opportunity_score_version from leads where id = 'lead-scored'`)).rows[0];
    expect(row.opportunity_score).toBe(72);
    expect(row.opportunity_breakdown).toMatchObject({ score: 72, category: 'High' });
    expect(row.opportunity_score_version).toBe(1);
  });

  it('a later UPDATE can add an opportunity score to a previously-unscored row without disturbing the legacy score', async () => {
    await as(A);
    await q(`update leads set opportunity_score = 61, opportunity_breakdown = '{"score":61}' where id = 'lead-legacy'`);
    const row = (await q(`select score, opportunity_score from leads where id = 'lead-legacy'`)).rows[0];
    expect(row.score).toBe(55);
    expect(row.opportunity_score).toBe(61);
  });
});

describe('opportunity_score RLS: scoped exactly like every other leads column (row-level, not column-level)', () => {
  it('owner A cannot see owner B\'s opportunity_score at all', async () => {
    await as(B);
    await q(`insert into leads (id, name, opportunity_score) values ('lead-b', 'B Lead (sample)', 90)`);
    await as(A);
    expect((await q(`select * from leads where id = 'lead-b'`)).rows).toHaveLength(0);
  });

  it('owner A cannot write an opportunity_score onto owner B\'s row', async () => {
    await as(A);
    expect((await q(`update leads set opportunity_score = 1 where id = 'lead-b' returning id`)).rows).toHaveLength(0);
    await as(B);
    expect((await q(`select opportunity_score from leads where id = 'lead-b'`)).rows[0].opportunity_score).toBe(90);
  });
});
