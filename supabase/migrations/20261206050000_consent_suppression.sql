-- Consent log and suppression list for cold outreach (see docs/COMPLIANCE.md).
--
-- consent_records  APPEND-ONLY. One row per "I have a basis to email this address" statement: which basis,
--                  where the address/permission came from, when. There is deliberately no update or delete
--                  policy, so the log cannot be edited after the fact; a correction is a new row. Rows keep
--                  the address itself, so they survive deleting the lead (lead_id is set null, not cascaded).
-- suppressions     Addresses (or whole domains, written '@example.com') that must not be emailed again:
--                  unsubscribes, bounces, complaints, "please don't contact me". Rows are never deleted;
--                  "lifting" one stamps lifted_at (and a note) and keeps the history. A trigger refuses any
--                  other change to an existing row.
-- Both tables use the same owner-scoped RLS as everything else: you only ever see your own rows.

create table if not exists consent_records (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  lead_id text references leads(id) on delete set null,
  address text not null check (address = lower(address) and address ~ '^[^@\s]+@[^@\s]+$'),
  basis text not null check (basis in ('express', 'implied_published', 'implied_relationship', 'exempt', 'other')),
  source text not null default '' check (length(source) <= 500),   -- where the address / permission came from (URL, "client intake form 2026-11-02", …)
  note text not null default '' check (length(note) <= 1000),
  obtained_on date not null default current_date,                  -- when the consent / basis arose
  expires_on date,                                                 -- when it lapses, if it does (e.g. implied consent windows)
  created_at timestamptz not null default now()
);
create index if not exists consent_records_owner_addr_idx on consent_records (owner_id, address, created_at desc);
create index if not exists consent_records_lead_idx on consent_records (lead_id);

alter table consent_records enable row level security;
create policy "consent_records_select_own" on consent_records for select to authenticated
  using (owner_id = (select auth.uid()));
create policy "consent_records_insert_own" on consent_records for insert to authenticated
  with check (owner_id = (select auth.uid()));
-- (no update / delete policy on purpose: append-only)

create table if not exists suppressions (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  lead_id text references leads(id) on delete set null,
  address text not null check (address = lower(address) and (address ~ '^[^@\s]+@[^@\s]+$' or address ~ '^@[^@\s]+$')),
  reason text not null check (reason in ('unsubscribed', 'bounced', 'complained', 'asked_not_to_contact', 'manual')),
  source text not null default '' check (length(source) <= 500),
  note text not null default '' check (length(note) <= 1000),
  created_at timestamptz not null default now(),
  lifted_at timestamptz,
  lifted_note text not null default '' check (length(lifted_note) <= 1000)
);
-- one ACTIVE suppression per address; lifted ones stay as history
create unique index if not exists suppressions_active_uniq on suppressions (owner_id, address) where lifted_at is null;
create index if not exists suppressions_owner_idx on suppressions (owner_id, created_at desc);

alter table suppressions enable row level security;
create policy "suppressions_select_own" on suppressions for select to authenticated
  using (owner_id = (select auth.uid()));
create policy "suppressions_insert_own" on suppressions for insert to authenticated
  with check (owner_id = (select auth.uid()));
create policy "suppressions_update_own" on suppressions for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));
-- (no delete policy: a suppression is lifted, never erased)

-- The only allowed update is lifting: nothing but lifted_at / lifted_note may change, and a lifted row stays lifted.
create or replace function suppressions_only_lift() returns trigger language plpgsql as $$
begin
  if new.id is distinct from old.id or new.owner_id is distinct from old.owner_id or new.lead_id is distinct from old.lead_id
     or new.address is distinct from old.address or new.reason is distinct from old.reason
     or new.source is distinct from old.source or new.note is distinct from old.note
     or new.created_at is distinct from old.created_at then
    raise exception 'a suppression cannot be edited; lift it and add a new one';
  end if;
  if old.lifted_at is not null and (new.lifted_at is distinct from old.lifted_at or new.lifted_note is distinct from old.lifted_note) then
    raise exception 'this suppression was already lifted';
  end if;
  return new;
end;
$$;
drop trigger if exists suppressions_only_lift on suppressions;
create trigger suppressions_only_lift before update on suppressions for each row execute function suppressions_only_lift();
