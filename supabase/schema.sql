-- LeadGrid schema — paste this into the Supabase SQL editor (SQL Editor > New query > Run).
-- This is the full, current schema for a FRESH project. An existing project gets here by running
-- the files in migrations/ in order (the last one, 20261206000000_owner_scoped_rls.sql, adds the
-- owner columns and policies below).
--
-- Every row has an owner_id (defaults to the signed-in user, so the app never has to send it) and
-- row-level security lets each user see and change only their own rows.

create table reps (
  id text primary key,
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null,
  init text,
  color text,
  area text,
  created_at timestamptz default now()
);

create table leads (
  id text primary key,
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  source_id text,
  name text not null,
  cat text, city text, province text, postal text, street text, address text,
  lat double precision, lng double precision,
  phone text, website boolean, web text,
  rating numeric, review_count int,
  value numeric,                       -- deal value in dollars, entered by you; NULL = unvalued (never guessed)
  email text,
  socials jsonb default '{}',
  reviews jsonb default '[]',
  hot boolean default false,
  score int,
  gaps jsonb,
  gap_summary text,
  demand_signal numeric,
  business_status text,
  site_audit jsonb,                    -- PageSpeed/Lighthouse audit for leads with a website; null = not checked
  review_summary jsonb,                -- cached Claude summary of the real Google reviews; null = not generated
  stage text default 'new',            -- new | contacted | replied | won | lost
  notes text,
  next_action text,
  next_action_at timestamptz,
  rep_id text references reps(id) on delete set null,
  enrich_checked boolean default false,
  enrich_ok boolean,
  enrich_note text,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

-- Append-only per-lead activity log (stage changes, notes, next-action edits, outreach).
create table lead_history (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  lead_id text references leads(id) on delete cascade,
  at timestamptz default now(),
  kind text not null,                  -- created | stage_change | note | next_action | email_drafted | value
  body text,
  meta jsonb default '{}',
  created_at timestamptz default now()
);
create index lead_history_lead_id_at on lead_history (lead_id, at desc);
create index lead_history_owner_id on lead_history (owner_id);

create table events (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  lead_id text references leads(id) on delete cascade,
  rep_id text references reps(id) on delete cascade,
  type text,
  starts_at timestamptz not null,
  duration_minutes int default 30,
  created_at timestamptz default now()
);
create index events_owner_id on events (owner_id);
create index events_lead_id on events (lead_id);

-- Keep updated_at honest on every UPDATE, so the dashboard's "recent activity"
-- feed (built off this column) reflects real edits, not just inserts.
create or replace function set_updated_at() returns trigger as $$
begin new.updated_at = now(); return new; end;
$$ language plpgsql;

create trigger leads_set_updated_at before update on leads
  for each row execute function set_updated_at();

-- One CRM lead per source business PER OWNER: source_id is the Google Place id a lead was imported
-- from, so this stops the same business being added twice by the same user (without stopping a
-- different user from saving it). Partial, so manually-created leads with a null source_id are unaffected.
create unique index if not exists leads_source_id_unique
  on leads (owner_id, source_id)
  where source_id is not null;
create index leads_owner_id on leads (owner_id);
create index reps_owner_id on reps (owner_id);

-- Client Hunter (see migrations/20261119000000_client_hunter.sql)
-- hunter_settings holds one saved brief per user, so its key is (owner_id, id).
create table if not exists hunter_settings (
  id text not null default 'default',
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  brief jsonb not null default '{}',
  updated_at timestamptz default now(),
  primary key (owner_id, id)
);

-- workspace_settings: your own service packages and the stage probabilities for the weighted pipeline.
create table if not exists workspace_settings (
  id text not null default 'default',
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  packages jsonb not null default '[]',            -- [{id,name,price}]
  stage_probabilities jsonb not null default '{}', -- {new:10,contacted:25,replied:50} (percent)
  search_types jsonb not null default '[{"cat": "Dental", "term": "dentists"}, {"cat": "Medical", "term": "medical clinics"}, {"cat": "Veterinary", "term": "veterinary clinics"}, {"cat": "Hair & Beauty", "term": "hair salons and barbershops"}, {"cat": "Nail Salon", "term": "nail salons"}, {"cat": "Spa", "term": "spas and beauty clinics"}, {"cat": "Restaurant", "term": "restaurants"}, {"cat": "Cafe", "term": "cafes"}, {"cat": "Auto Repair", "term": "auto repair shops"}, {"cat": "Fitness", "term": "gyms and fitness studios"}, {"cat": "Plumbing", "term": "plumbers"}, {"cat": "HVAC", "term": "HVAC contractors"}, {"cat": "Electrical", "term": "electricians"}, {"cat": "Cleaning", "term": "cleaning services"}, {"cat": "Landscaping", "term": "landscaping companies"}, {"cat": "Real Estate", "term": "real estate agencies"}, {"cat": "Legal", "term": "law firms"}, {"cat": "Pet Grooming", "term": "pet groomers"}]'::jsonb,       -- Lead Finder default business types [{cat,term}]
  area_suggestions jsonb not null default '["Mississauga, ON", "Oakville, ON", "North York, ON", "Vaughan, ON", "Scarborough, ON", "Toronto, ON", "Etobicoke, ON", "Brampton, ON", "Richmond Hill, ON", "Markham, ON", "Muscat, Oman", "Salalah, Oman", "Sohar, Oman", "Nizwa, Oman", "Sur, Oman", "Rustaq, Oman"]'::jsonb, -- Finder area autosuggest
  gap_weights jsonb not null default '{"weights": {"unanswered": 0.6, "no_website": 0.7, "odd_status": 0.6, "weak_site": 0.4, "low_rating": 0.28, "few_reviews": 0.16}, "unanswered_step": 0.15}'::jsonb, -- gap severities + per-extra-complaint step
  updated_at timestamptz default now(),
  primary key (owner_id, id)
);

create table if not exists hunts (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  created_at timestamptz default now(),
  brief jsonb not null default '{}',
  status text default 'done',          -- done | none_found
  summary text,                        -- one-line result, shown in the history list
  result jsonb not null default '{}',  -- leads, removals, scores, ballots, final checks, top 3 + drafts
  cost numeric(12,6),                  -- estimated USD for the whole hunt (see api_usage)
  cost_unpriced integer not null default 0
);
create index if not exists hunts_owner_id on hunts (owner_id, created_at desc);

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

alter table reps enable row level security;
alter table leads enable row level security;
alter table events enable row level security;
alter table lead_history enable row level security;
alter table hunter_settings enable row level security;
alter table workspace_settings enable row level security;
alter table hunts enable row level security;
alter table api_usage enable row level security;

/* ---------------------------------------------------------------------------------------------
   Row-level security — owner-scoped. Same policies as migrations/20261206000000_owner_scoped_rls.sql
   (see the comments there for the reasoning). Short version:
     * USING      = which existing rows you may see / change / delete.
     * WITH CHECK = what a row must look like after you write it (owner_id must be you).
     * (select auth.uid()) is evaluated once per query instead of once per row.
     * reps / leads / hunter_settings / hunts: owner_id = you.
     * leads may only be assigned to one of your own reps.
     * events / lead_history: allowed only if their parent lead is yours (events' rep must be yours too).
   --------------------------------------------------------------------------------------------- */

-- reps
create policy "reps_select_own" on reps for select to authenticated
  using (owner_id = (select auth.uid()));
create policy "reps_insert_own" on reps for insert to authenticated
  with check (owner_id = (select auth.uid()));
create policy "reps_update_own" on reps for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));
create policy "reps_delete_own" on reps for delete to authenticated
  using (owner_id = (select auth.uid()));

-- leads
create policy "leads_select_own" on leads for select to authenticated
  using (owner_id = (select auth.uid()));
create policy "leads_insert_own" on leads for insert to authenticated
  with check (
    owner_id = (select auth.uid())
    and (rep_id is null or exists (select 1 from reps r where r.id = leads.rep_id and r.owner_id = (select auth.uid())))
  );
create policy "leads_update_own" on leads for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (
    owner_id = (select auth.uid())
    and (rep_id is null or exists (select 1 from reps r where r.id = leads.rep_id and r.owner_id = (select auth.uid())))
  );
create policy "leads_delete_own" on leads for delete to authenticated
  using (owner_id = (select auth.uid()));

-- events (follow the parent lead)
create policy "events_select_via_lead" on events for select to authenticated
  using (exists (select 1 from leads l where l.id = events.lead_id and l.owner_id = (select auth.uid())));
create policy "events_insert_via_lead" on events for insert to authenticated
  with check (
    owner_id = (select auth.uid())
    and exists (select 1 from leads l where l.id = events.lead_id and l.owner_id = (select auth.uid()))
    and (rep_id is null or exists (select 1 from reps r where r.id = events.rep_id and r.owner_id = (select auth.uid())))
  );
create policy "events_update_via_lead" on events for update to authenticated
  using (exists (select 1 from leads l where l.id = events.lead_id and l.owner_id = (select auth.uid())))
  with check (
    owner_id = (select auth.uid())
    and exists (select 1 from leads l where l.id = events.lead_id and l.owner_id = (select auth.uid()))
    and (rep_id is null or exists (select 1 from reps r where r.id = events.rep_id and r.owner_id = (select auth.uid())))
  );
create policy "events_delete_via_lead" on events for delete to authenticated
  using (exists (select 1 from leads l where l.id = events.lead_id and l.owner_id = (select auth.uid())));

-- lead_history (follow the parent lead)
create policy "lead_history_select_via_lead" on lead_history for select to authenticated
  using (exists (select 1 from leads l where l.id = lead_history.lead_id and l.owner_id = (select auth.uid())));
create policy "lead_history_insert_via_lead" on lead_history for insert to authenticated
  with check (
    owner_id = (select auth.uid())
    and exists (select 1 from leads l where l.id = lead_history.lead_id and l.owner_id = (select auth.uid()))
  );
create policy "lead_history_update_via_lead" on lead_history for update to authenticated
  using (exists (select 1 from leads l where l.id = lead_history.lead_id and l.owner_id = (select auth.uid())))
  with check (
    owner_id = (select auth.uid())
    and exists (select 1 from leads l where l.id = lead_history.lead_id and l.owner_id = (select auth.uid()))
  );
create policy "lead_history_delete_via_lead" on lead_history for delete to authenticated
  using (exists (select 1 from leads l where l.id = lead_history.lead_id and l.owner_id = (select auth.uid())));

-- hunter_settings
create policy "hunter_settings_select_own" on hunter_settings for select to authenticated
  using (owner_id = (select auth.uid()));
create policy "hunter_settings_insert_own" on hunter_settings for insert to authenticated
  with check (owner_id = (select auth.uid()));
create policy "hunter_settings_update_own" on hunter_settings for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));
create policy "hunter_settings_delete_own" on hunter_settings for delete to authenticated
  using (owner_id = (select auth.uid()));

-- workspace_settings
create policy "workspace_settings_select_own" on workspace_settings for select to authenticated
  using (owner_id = (select auth.uid()));
create policy "workspace_settings_insert_own" on workspace_settings for insert to authenticated
  with check (owner_id = (select auth.uid()));
create policy "workspace_settings_update_own" on workspace_settings for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));
create policy "workspace_settings_delete_own" on workspace_settings for delete to authenticated
  using (owner_id = (select auth.uid()));

-- hunts
create policy "hunts_select_own" on hunts for select to authenticated
  using (owner_id = (select auth.uid()));
create policy "hunts_insert_own" on hunts for insert to authenticated
  with check (owner_id = (select auth.uid()));
create policy "hunts_update_own" on hunts for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));
create policy "hunts_delete_own" on hunts for delete to authenticated
  using (owner_id = (select auth.uid()));

-- api_usage
create policy "api_usage_select_own" on api_usage for select to authenticated
  using (owner_id = (select auth.uid()));
create policy "api_usage_insert_own" on api_usage for insert to authenticated
  with check (owner_id = (select auth.uid()));
create policy "api_usage_update_own" on api_usage for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));
create policy "api_usage_delete_own" on api_usage for delete to authenticated
  using (owner_id = (select auth.uid()));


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
