-- Cost tracking: one row per Claude call (Hunter stages, email drafts, review summaries, assistant).
-- Written by the server with the caller's own token, so the same owner-scoped RLS as every other
-- table applies. estimated_cost is in USD and is NULL when the model had no entry in the price table
-- (server/usage.js) — an estimate from published prices, not a bill.
create table if not exists api_usage (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  route text not null,                       -- hunt | generate-email | summarize-reviews | assistant
  stage text,                                -- hunt stage (scout, teardown, judge, …); null elsewhere
  model text not null,
  run_id text,                               -- groups one hunt's calls (the browser's run id)
  input_tokens integer not null default 0,   -- uncached input only
  output_tokens integer not null default 0,
  cache_write_tokens integer not null default 0,
  cache_read_tokens integer not null default 0,
  web_searches integer not null default 0,
  estimated_cost numeric(12,6),
  created_at timestamptz not null default now()
);
create index if not exists api_usage_owner_created_idx on api_usage (owner_id, created_at desc);
create index if not exists api_usage_run_idx on api_usage (owner_id, run_id);

alter table api_usage enable row level security;
create policy "api_usage_select_own" on api_usage for select to authenticated
  using (owner_id = (select auth.uid()));
create policy "api_usage_insert_own" on api_usage for insert to authenticated
  with check (owner_id = (select auth.uid()));
create policy "api_usage_update_own" on api_usage for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));
create policy "api_usage_delete_own" on api_usage for delete to authenticated
  using (owner_id = (select auth.uid()));

-- A hunt's final cost, for the history list.
alter table hunts add column if not exists cost numeric(12,6);
alter table hunts add column if not exists cost_unpriced integer not null default 0;

-- Spend per route since a point in time. SECURITY INVOKER (the default), so RLS limits it to your rows.
create or replace function usage_by_route(p_since timestamptz)
returns table (route text, calls bigint, cost numeric, unpriced bigint)
language sql stable security invoker as $$
  select route, count(*), coalesce(sum(estimated_cost), 0), count(*) filter (where estimated_cost is null)
  from api_usage
  where created_at >= p_since
  group by route
  order by 3 desc;
$$;
