-- Real deal values.
--
-- 1. workspace_settings: one row per user holding their own service packages (name + price) and the
--    stage probabilities used for the weighted pipeline. Same owner-scoped RLS as the other tables.
-- 2. leads.value was never entered by anyone: the app wrote 1600/1800 (a formula on review count) or
--    0 (Client Hunter). Those numbers are invented, so they are cleared to NULL = "unvalued". Only
--    those three values are touched; anything else would be a number someone typed and is kept.
create table if not exists workspace_settings (
  id text not null default 'default',
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  packages jsonb not null default '[]',            -- [{id,name,price}]
  stage_probabilities jsonb not null default '{}', -- {new:10,contacted:25,replied:50} (percent)
  updated_at timestamptz default now(),
  primary key (owner_id, id)
);
alter table workspace_settings enable row level security;

create policy "workspace_settings_select_own" on workspace_settings for select to authenticated
  using (owner_id = (select auth.uid()));
create policy "workspace_settings_insert_own" on workspace_settings for insert to authenticated
  with check (owner_id = (select auth.uid()));
create policy "workspace_settings_update_own" on workspace_settings for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));
create policy "workspace_settings_delete_own" on workspace_settings for delete to authenticated
  using (owner_id = (select auth.uid()));

update leads set value = null where value in (0, 1600, 1800);
