// Regenerates supabase/schema.sql from supabase/migrations/ — migrations are the single source of truth.
//
//   npm run schema          rewrite supabase/schema.sql
//   npm run schema:check    exit 1 if schema.sql is out of date (use in CI / before committing)
//
// How: it starts an in-memory Postgres (PGlite), stubs the few Supabase pieces migrations lean on
// (the anon/authenticated roles and auth.users / auth.uid() / auth.role()), applies every migration in
// filename order on an EMPTY database, then dumps the resulting `public` schema. So it also proves the
// migrations build a fresh database from nothing.
import { PGlite } from '@electric-sql/pglite';
import { pgDump } from '@electric-sql/pglite-tools/pg_dump';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'supabase');
const migDir = path.join(root, 'migrations');
const outFile = path.join(root, 'schema.sql');
const check = process.argv.includes('--check');

const files = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();

// An empty database with just the Supabase pieces the SQL leans on.
async function freshDb() {
  const d = new PGlite();
  await d.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    create function auth.role() returns text language sql stable as $$ select 'authenticated'::text $$;
  `);
  return d;
}
const dumpOf = async (d) => (await pgDump({ pg: d, args: ['--schema=public', '--schema-only', '--no-owner', '--no-privileges'] })).text();

const db = await freshDb();
for (const f of files) {
  try { await db.exec(fs.readFileSync(path.join(migDir, f), 'utf8')); }
  catch (err) { console.error(`Migration ${f} failed on a fresh database: ${err.message}`); process.exit(1); }
}
const dump = await dumpOf(db);

// Drop pg_dump's session preamble and the things Supabase already has, so the file can be pasted into
// the SQL editor of a new project as-is.
const body = dump
  .split('\n')
  .filter((l) => !/^(SET (?!check_function_bodies)|SELECT pg_catalog\.set_config|-- Dumped (from|by) )/.test(l))
  .join('\n')
  .replace(/--\n-- Name: public; Type: SCHEMA[\s\S]*?COMMENT ON SCHEMA public IS [^\n]*\n/, '')
  .replace(/^--\n-- PostgreSQL database dump\n--\n/, '')
  .replace(/\n{3,}/g, '\n\n')
  .trim();

const header = `-- ============================================================================================
-- GENERATED FILE — DO NOT EDIT BY HAND.
-- This is a snapshot of the database as it looks after every file in supabase/migrations/ has run
-- (the migrations are the single source of truth). Regenerate it with:   npm run schema
-- It was built from: ${files[files.length - 1]}
--
-- Fresh project, no CLI:  paste this whole file into the Supabase SQL editor and run it ONCE.
-- Fresh project, CLI:     don't use this file — run \`supabase db push\` (it applies the migrations).
-- Existing project:       never run this file; apply new migrations with \`supabase db push\`.
-- ============================================================================================

`;
const next = header + body + '\n';

// Guard: the file we are about to write must itself build the same database when run on an empty one
// (this is what someone pasting it into the SQL editor gets).
{
  const check2 = await freshDb();
  try { await check2.exec(next); }
  catch (err) { console.error(`The generated schema.sql does not run on a fresh database: ${err.message}`); process.exit(1); }
  if ((await dumpOf(check2)) !== dump) { console.error('The generated schema.sql builds a different database than the migrations do.'); process.exit(1); }
  await check2.close();
}

if (check) {
  const cur = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '';
  if (cur !== next) { console.error('supabase/schema.sql is out of date — run `npm run schema` and commit the result.'); process.exit(1); }
  console.log(`schema.sql is up to date (${files.length} migrations).`);
} else {
  fs.writeFileSync(outFile, next);
  console.log(`Wrote supabase/schema.sql from ${files.length} migrations.`);
}
await db.close();
