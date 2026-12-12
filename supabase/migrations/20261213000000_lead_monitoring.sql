-- Phase 6: opportunity monitoring.
--
-- Two new, additive tables. Neither existing table fits: `hunts` stores one-off Client Hunter runs
-- (no per-lead schedule/config), `events`/`lead_history`/`tasks` have no notion of a recurring
-- check, a schedule, or a deterministic-evidence log with dedup/significance/status. Both tables are
-- children of `leads` (not top-level owner rows like `hunter_settings`/`hunts`), so their RLS follows
-- the same "scoped through the parent lead's owner" shape as `events`/`lead_history`/`tasks`
-- (20261206000000_owner_scoped_rls.sql, 20261212000000_tasks.sql) rather than the direct-owner shape.
--
-- `lead_monitors` — one row per monitored lead: enabled/disabled, check frequency, which signal
-- categories to look for, a minimum significance threshold, a deterministic "fingerprint" of the
-- last check's findings (used to detect real changes and suppress repeats), and schedule/failure
-- state (last_checked_at / last_success_at / next_check_at / consecutive_failures / last_error).
create table public.lead_monitors (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  lead_id text not null references public.leads(id) on delete cascade,
  enabled boolean not null default true,
  -- Conservative default: weekly, not daily — avoids burning API/Claude-equivalent quota on leads
  -- nobody asked to watch closely. The user can tighten it per lead.
  frequency text not null default 'weekly',
  signal_types jsonb not null default '["website_down","website_recovered","website_changed","booking_link_added","social_profile_added"]'::jsonb,
  min_significance integer not null default 50,
  cooldown_days integer not null default 7,
  fingerprint jsonb,
  last_checked_at timestamptz,
  last_success_at timestamptz,
  next_check_at timestamptz not null default now(),
  consecutive_failures integer not null default 0,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint lead_monitors_one_per_lead unique (lead_id),
  constraint lead_monitors_frequency_check check (frequency in ('daily', 'weekly')),
  constraint lead_monitors_min_significance_check check (min_significance between 0 and 100),
  constraint lead_monitors_cooldown_check check (cooldown_days between 1 and 90),
  constraint lead_monitors_failures_check check (consecutive_failures >= 0),
  constraint lead_monitors_last_error_check check (last_error is null or char_length(last_error) <= 500)
);

create trigger lead_monitors_set_updated_at before update on public.lead_monitors for each row execute function public.set_updated_at();

-- The scheduler's own query: "enabled monitors due now", oldest-due first, in one index.
create index lead_monitors_due_idx on public.lead_monitors (next_check_at) where enabled;

-- Per-owner cap: a DB-level invariant (not just a client-side nicety) bounding how many leads any
-- one owner can have under active monitoring, so a scheduled run's total cost per owner per cycle
-- stays bounded regardless of what the client sends.
create or replace function public.enforce_lead_monitor_cap() returns trigger as $$
declare
  active_count integer;
begin
  if NEW.enabled then
    select count(*) into active_count from public.lead_monitors
      where owner_id = NEW.owner_id and enabled and id <> NEW.id;
    if active_count >= 50 then
      raise exception 'You can monitor at most 50 leads at a time — disable one before adding another.';
    end if;
  end if;
  return NEW;
end;
$$ language plpgsql;

create trigger lead_monitors_cap before insert or update on public.lead_monitors
  for each row execute function public.enforce_lead_monitor_cap();

alter table public.lead_monitors enable row level security;

create policy "lead_monitors_select_own" on public.lead_monitors for select to authenticated
  using (exists (select 1 from public.leads l where l.id = lead_monitors.lead_id and l.owner_id = (select auth.uid())));
create policy "lead_monitors_insert_own" on public.lead_monitors for insert to authenticated
  with check (
    owner_id = (select auth.uid())
    and exists (select 1 from public.leads l where l.id = lead_monitors.lead_id and l.owner_id = (select auth.uid()))
  );
create policy "lead_monitors_update_own" on public.lead_monitors for update to authenticated
  using (exists (select 1 from public.leads l where l.id = lead_monitors.lead_id and l.owner_id = (select auth.uid())))
  with check (
    owner_id = (select auth.uid())
    and exists (select 1 from public.leads l where l.id = lead_monitors.lead_id and l.owner_id = (select auth.uid()))
  );
create policy "lead_monitors_delete_own" on public.lead_monitors for delete to authenticated
  using (exists (select 1 from public.leads l where l.id = lead_monitors.lead_id and l.owner_id = (select auth.uid())));

-- `lead_signals` — the detected-opportunity log. Every row is evidence-backed: a category, a short
-- human summary, an optional evidence excerpt and source URL, a deterministic significance score,
-- a stable `fingerprint` (what makes this particular condition unique, used for dedup/cooldown), and
-- a status that moves new -> dismissed | converted. The scheduled check (api/monitor-run.js) is the
-- only writer in practice (via the Supabase service role, which bypasses RLS) — the policies below
-- exist for the browser's read/dismiss/convert path and as defense in depth, the same as every other
-- lead-child table.
create table public.lead_signals (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  lead_id text not null references public.leads(id) on delete cascade,
  category text not null,
  summary text not null,
  evidence text,
  source_url text,
  significance integer not null default 0,
  fingerprint text not null,
  status text not null default 'new',
  detected_at timestamptz not null default now(),
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint lead_signals_category_check check (category in ('website_down', 'website_recovered', 'website_changed', 'booking_link_added', 'social_profile_added')),
  constraint lead_signals_status_check check (status in ('new', 'dismissed', 'converted')),
  constraint lead_signals_significance_check check (significance between 0 and 100),
  constraint lead_signals_summary_check check (char_length(summary) between 1 and 500),
  constraint lead_signals_evidence_check check (evidence is null or char_length(evidence) <= 2000),
  constraint lead_signals_fingerprint_check check (char_length(fingerprint) between 1 and 200),
  -- Same shape as tasks_completed_at_check: resolved_at is set exactly when the signal has been
  -- acted on (dismissed or converted), never while it's still new.
  constraint lead_signals_resolved_at_check check ((status in ('dismissed', 'converted')) = (resolved_at is not null))
);

create trigger lead_signals_set_updated_at before update on public.lead_signals for each row execute function public.set_updated_at();

create index lead_signals_lead_idx on public.lead_signals (lead_id, detected_at desc);
create index lead_signals_owner_status_idx on public.lead_signals (owner_id, status, detected_at desc);
-- The dedup/cooldown lookup: "has this exact condition on this lead already been recorded recently?"
create index lead_signals_dedup_idx on public.lead_signals (lead_id, category, fingerprint, detected_at);

alter table public.lead_signals enable row level security;

create policy "lead_signals_select_own" on public.lead_signals for select to authenticated
  using (exists (select 1 from public.leads l where l.id = lead_signals.lead_id and l.owner_id = (select auth.uid())));
create policy "lead_signals_insert_own" on public.lead_signals for insert to authenticated
  with check (
    owner_id = (select auth.uid())
    and exists (select 1 from public.leads l where l.id = lead_signals.lead_id and l.owner_id = (select auth.uid()))
  );
create policy "lead_signals_update_own" on public.lead_signals for update to authenticated
  using (exists (select 1 from public.leads l where l.id = lead_signals.lead_id and l.owner_id = (select auth.uid())))
  with check (
    owner_id = (select auth.uid())
    and exists (select 1 from public.leads l where l.id = lead_signals.lead_id and l.owner_id = (select auth.uid()))
  );
create policy "lead_signals_delete_own" on public.lead_signals for delete to authenticated
  using (exists (select 1 from public.leads l where l.id = lead_signals.lead_id and l.owner_id = (select auth.uid())));
