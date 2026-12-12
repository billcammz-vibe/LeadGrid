-- Phase 4: a dedicated follow-up/task table.
--
-- `events` (meetings: a fixed start time + duration, shown on the weekly calendar grid) and
-- `leads.next_action`/`next_action_at` (one freeform text field + one date per lead, no status)
-- were both evaluated and neither fits a real follow-up: a follow-up needs a title, an optional
-- description, an optional time (not just a date), and a status that moves through
-- open -> done | cancelled so "overdue" and "completed" can be queried directly instead of
-- inferred from free text. So this adds a new, additive `tasks` table rather than overloading
-- either existing one. `events` and `leads.next_action`/`next_action_at` are both left exactly as
-- they are — the calendar keeps scheduling meetings, and the next-action field keeps working for
-- whoever still uses it as a quick note; tasks are a separate, complementary feature.
create table public.tasks (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  lead_id text not null references public.leads(id) on delete cascade,
  title text not null,
  description text,
  due_at timestamptz not null,
  status text not null default 'open',
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint tasks_title_check check (char_length(title) between 1 and 200),
  constraint tasks_description_check check (description is null or char_length(description) <= 2000),
  constraint tasks_status_check check (status in ('open', 'done', 'cancelled')),
  -- completed_at is set exactly when (and only when) a task is done or cancelled — so "how long did
  -- this sit before it was resolved" and "is this still open" are both answerable from the columns
  -- directly, with no state that can silently drift out of sync.
  constraint tasks_completed_at_check check ((status in ('done', 'cancelled')) = (completed_at is not null))
);

create trigger tasks_set_updated_at before update on public.tasks for each row execute function public.set_updated_at();

-- Common queries: "my open tasks due soon/overdue" (owner_id, status, due_at) and "this lead's
-- tasks" (lead_id). A single composite index on (owner_id, status, due_at) covers both the
-- due-date-range and the overdue (due_at < now() and status = 'open') queries; lead_id gets its own
-- since it is filtered alone (one prospect's follow-ups) as often as combined with status.
create index tasks_owner_status_due_idx on public.tasks (owner_id, status, due_at);
create index tasks_lead_id_idx on public.tasks (lead_id);

alter table public.tasks enable row level security;

-- Same "follow the parent lead's owner" shape as events/lead_history (20261206000000_owner_scoped_rls.sql):
-- a row is only visible/writable when both its own owner_id AND its parent lead's owner_id are the
-- caller's — so a task can never be created against, or keep pointing at, a lead you don't own.
create policy "tasks_select_own" on public.tasks for select to authenticated
  using (exists (select 1 from public.leads l where l.id = tasks.lead_id and l.owner_id = (select auth.uid())));
create policy "tasks_insert_own" on public.tasks for insert to authenticated
  with check (
    owner_id = (select auth.uid())
    and exists (select 1 from public.leads l where l.id = tasks.lead_id and l.owner_id = (select auth.uid()))
  );
create policy "tasks_update_own" on public.tasks for update to authenticated
  using (exists (select 1 from public.leads l where l.id = tasks.lead_id and l.owner_id = (select auth.uid())))
  with check (
    owner_id = (select auth.uid())
    and exists (select 1 from public.leads l where l.id = tasks.lead_id and l.owner_id = (select auth.uid()))
  );
create policy "tasks_delete_own" on public.tasks for delete to authenticated
  using (exists (select 1 from public.leads l where l.id = tasks.lead_id and l.owner_id = (select auth.uid())));
