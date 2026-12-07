-- Owner-scoped row-level security.
--
-- Before this migration every table had one policy, `auth.role() = 'authenticated'`, so ANY signed-in
-- user (including anyone who could sign up, or sign in anonymously) could read and write every
-- row. After it, a row is visible and writable only by the user who owns it.
--
-- Existing data (upgrading a database that already has rows): STEP 2 hands every row to the user id in
-- v_owner. It refuses to run if that id is not a real user, so it cannot silently strand your data
-- under a nonexistent owner. On a fresh database there are no rows, STEP 2 does nothing, and v_owner
-- is never checked.

-- =====================================================================================
-- STEP 1 — add owner_id (nullable for now so existing rows are allowed to exist)
-- =====================================================================================
-- `default auth.uid()` means the browser never has to send owner_id: on insert the database
-- stamps the caller's own id. (The with-check policies below stop anyone sending someone else's.)
-- on delete cascade: removing a user from Auth removes their data too.
alter table reps            add column if not exists owner_id uuid references auth.users(id) on delete cascade default auth.uid();
alter table leads           add column if not exists owner_id uuid references auth.users(id) on delete cascade default auth.uid();
alter table events          add column if not exists owner_id uuid references auth.users(id) on delete cascade default auth.uid();
alter table lead_history    add column if not exists owner_id uuid references auth.users(id) on delete cascade default auth.uid();
alter table hunter_settings add column if not exists owner_id uuid references auth.users(id) on delete cascade default auth.uid();
alter table hunts           add column if not exists owner_id uuid references auth.users(id) on delete cascade default auth.uid();

-- =====================================================================================
-- STEP 2 — backfill every existing row to YOU
-- =====================================================================================
do $$
declare
  -- Owner of all pre-existing data: the single existing account (user id below)
  v_owner constant uuid := '1fef2bfd-05bb-455b-99a9-5cd0c41dbf73';
begin
  -- A fresh project has no rows to hand over, so there is nothing to backfill and no owner to check.
  -- (This is what lets `supabase db push` build a new database from scratch.)
  if not exists (
    select 1 from (
      select owner_id from reps union all select owner_id from leads union all select owner_id from events
      union all select owner_id from lead_history union all select owner_id from hunter_settings
      union all select owner_id from hunts
    ) t where owner_id is null
  ) then
    return;
  end if;

  if v_owner = '00000000-0000-0000-0000-000000000000' then
    raise exception 'Edit this migration first: put your own user id (Authentication -> Users -> User UID) in v_owner.';
  end if;
  if not exists (select 1 from auth.users where id = v_owner) then
    raise exception 'v_owner % is not a user in auth.users — check you copied the User UID correctly.', v_owner;
  end if;

  update reps            set owner_id = v_owner where owner_id is null;
  update leads           set owner_id = v_owner where owner_id is null;
  update events          set owner_id = v_owner where owner_id is null;
  update lead_history    set owner_id = v_owner where owner_id is null;
  update hunter_settings set owner_id = v_owner where owner_id is null;
  update hunts           set owner_id = v_owner where owner_id is null;
end $$;

-- =====================================================================================
-- STEP 3 — now every row has an owner, so make that mandatory from here on
-- =====================================================================================
alter table reps            alter column owner_id set not null;
alter table leads           alter column owner_id set not null;
alter table events          alter column owner_id set not null;
alter table lead_history    alter column owner_id set not null;
alter table hunter_settings alter column owner_id set not null;
alter table hunts           alter column owner_id set not null;

-- Two things were global and would collide the moment there is a second user:
--  * hunter_settings had ONE row with id 'default' for the whole database. Make it one per owner.
--  * leads.source_id (Google Place id) was unique across the whole table, so user B could not save a
--    business user A had already saved. Make it unique per owner instead.
alter table hunter_settings drop constraint if exists hunter_settings_pkey;
alter table hunter_settings add primary key (owner_id, id);

drop index if exists leads_source_id_unique;
create unique index leads_source_id_unique on leads (owner_id, source_id) where source_id is not null;

-- Every policy filters on owner_id, so index it. (events/lead_history are also looked up by lead.)
create index if not exists reps_owner_id            on reps (owner_id);
create index if not exists leads_owner_id           on leads (owner_id);
create index if not exists events_owner_id          on events (owner_id);
create index if not exists events_lead_id           on events (lead_id);
create index if not exists lead_history_owner_id    on lead_history (owner_id);
create index if not exists hunts_owner_id           on hunts (owner_id, created_at desc);

-- =====================================================================================
-- STEP 4 — replace the "authenticated only" policies
-- =====================================================================================
-- Notes that apply to every policy below:
--  * `to authenticated` — the anonymous (not-logged-in) role gets nothing at all.
--  * `(select auth.uid())` instead of bare `auth.uid()` is the same value, but Postgres evaluates it
--    once per query instead of once per row, which matters as the tables grow.
--  * USING = which existing rows you may see / touch.  WITH CHECK = what a row must look like AFTER
--    you write it. On UPDATE both apply, so you cannot hand your row to someone else (the new
--    owner_id would fail the check) and cannot touch a row that is not yours (fails USING).
--  * Delete policies only have USING (there is no "new row" to check).
--  * RLS stays enabled on all six tables; a table with RLS on and no matching policy denies everything.

drop policy if exists "authenticated only" on reps;
drop policy if exists "authenticated only" on leads;
drop policy if exists "authenticated only" on events;
drop policy if exists "authenticated only" on lead_history;
drop policy if exists "authenticated only" on hunter_settings;
drop policy if exists "authenticated only" on hunts;

-- ---- reps: plain "mine only" ----------------------------------------------------------
create policy "reps_select_own" on reps for select to authenticated
  using (owner_id = (select auth.uid()));
create policy "reps_insert_own" on reps for insert to authenticated
  with check (owner_id = (select auth.uid()));
create policy "reps_update_own" on reps for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));
create policy "reps_delete_own" on reps for delete to authenticated
  using (owner_id = (select auth.uid()));

-- ---- leads: "mine only", and a lead may only be assigned to one of MY reps --------------
-- Without the rep check, a user could set rep_id to another user's rep id (guessing ids is easy:
-- they look like r_1760000000000). Foreign-key checks bypass RLS, so it would be accepted.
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

-- ---- events: follow the parent lead's owner (and the rep must be mine too) -------------
-- You can see/change a meeting only if the lead it belongs to is yours. owner_id is also required
-- to equal your id on write, so the column can never disagree with the lead's owner.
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

-- ---- lead_history: follow the parent lead's owner --------------------------------------
-- Same idea as events. (The app only ever inserts history; update/delete are included because you
-- asked for all four, but you could drop them to make the log tamper-proof — deleting a lead still
-- clears its history, because cascade deletes are performed by the database, not by RLS.)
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

-- ---- hunter_settings, hunts: plain "mine only" -----------------------------------------
create policy "hunter_settings_select_own" on hunter_settings for select to authenticated
  using (owner_id = (select auth.uid()));
create policy "hunter_settings_insert_own" on hunter_settings for insert to authenticated
  with check (owner_id = (select auth.uid()));
create policy "hunter_settings_update_own" on hunter_settings for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));
create policy "hunter_settings_delete_own" on hunter_settings for delete to authenticated
  using (owner_id = (select auth.uid()));

create policy "hunts_select_own" on hunts for select to authenticated
  using (owner_id = (select auth.uid()));
create policy "hunts_insert_own" on hunts for insert to authenticated
  with check (owner_id = (select auth.uid()));
create policy "hunts_update_own" on hunts for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));
create policy "hunts_delete_own" on hunts for delete to authenticated
  using (owner_id = (select auth.uid()));
