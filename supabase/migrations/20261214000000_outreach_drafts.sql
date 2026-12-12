-- Phase 7: Evidence-backed AI Outreach Engine — the persisted outreach draft/lifecycle table.
--
-- A new, additive, lead-child table (same shape as `tasks`/`lead_monitors`/`lead_signals`: RLS scoped
-- via the parent lead's owner_id, not a direct owner column check alone) rather than overloading
-- `lead_history` (an append-only timeline, no editable body or lifecycle status) or `hunter_settings`/
-- `hunts` (Client Hunter's own brief + run history, unrelated to a specific drafted message). Every
-- generated or hand-written outreach message a user keeps gets one row here; `lead_history` still gets
-- one line per lifecycle transition (drafted/sent/replied/closed), exactly as it already does for every
-- other activity — see src/history.js's new 'outreach' kind.
create table public.outreach_drafts (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  lead_id text not null references public.leads(id) on delete cascade,
  -- The monitoring signal (if any) this draft was generated in response to. ON DELETE SET NULL: if the
  -- signal itself is ever removed some other way, the draft (and its own evidence snapshot) survives —
  -- the signal is a trigger for generation, not something the draft structurally depends on.
  signal_id uuid references public.lead_signals(id) on delete set null,
  objective text not null,
  objective_label text, -- user-typed label, only meaningful when objective = 'custom'
  subject text not null default '',
  body text not null default '',
  status text not null default 'draft',
  -- Snapshot of the evidence actually offered to the model for this draft: [{label, detail, sourceUrl,
  -- kind: 'verified'|'interpretation'}] — kept so a later audit of "why did this email say that" never
  -- depends on evidence that may since have changed (a lead's notes edited, a signal dismissed, ...).
  evidence jsonb not null default '[]',
  -- A fingerprint of the normalized body text (src/helpers.js's hash()), used only to warn when a new
  -- draft is substantially identical to one already sent — never a security control.
  message_hash text,
  model text, -- which model generated this draft; null for a hand-written/fully-replaced body
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  sent_at timestamptz,
  replied_at timestamptz,
  closed_at timestamptz,
  constraint outreach_drafts_objective_check check (char_length(objective) between 1 and 60),
  constraint outreach_drafts_objective_label_check check (objective_label is null or char_length(objective_label) <= 120),
  constraint outreach_drafts_subject_check check (char_length(subject) <= 200),
  constraint outreach_drafts_body_check check (char_length(body) <= 8000),
  constraint outreach_drafts_status_check check (status in ('draft', 'reviewed', 'sent', 'replied', 'follow_up_due', 'closed')),
  -- 'sent'/'replied'/'follow_up_due' all imply the message was actually sent manually; 'closed' may be
  -- reached either way (sent-then-closed, or drafted-then-no-longer-relevant), so it alone carries no
  -- sent_at requirement. 'draft'/'reviewed' must NOT have a sent_at yet — that would claim a send that
  -- the app never recorded.
  constraint outreach_drafts_sent_consistency check (
    (status in ('draft', 'reviewed') and sent_at is null)
    or (status in ('sent', 'replied', 'follow_up_due') and sent_at is not null)
    or status = 'closed'
  ),
  constraint outreach_drafts_replied_consistency check (replied_at is null or sent_at is not null)
);

create trigger outreach_drafts_set_updated_at before update on public.outreach_drafts for each row execute function public.set_updated_at();

-- "Prevent accidental duplicate drafts" — enforced in the database, not just the UI: a lead can only
-- have ONE non-closed draft per objective (a custom objective is distinguished by its own label, so
-- two different custom asks on the same lead don't collide). Closing a draft (status = 'closed') frees
-- that objective up for a fresh one. Regenerating edits the existing row in place rather than inserting
-- a second one, so this index is never hit on the normal "Regenerate" path.
create unique index outreach_drafts_active_objective_idx
  on public.outreach_drafts (lead_id, objective, coalesce(objective_label, ''))
  where status <> 'closed';

-- "Warn when recently contacted" / "avoid substantially identical messaging" queries: every sent
-- message for a lead, newest first.
create index outreach_drafts_lead_sent_idx on public.outreach_drafts (lead_id, sent_at desc) where sent_at is not null;
create index outreach_drafts_owner_id_idx on public.outreach_drafts (owner_id);
create index outreach_drafts_signal_id_idx on public.outreach_drafts (signal_id) where signal_id is not null;

alter table public.outreach_drafts enable row level security;

-- Same "follow the parent lead's owner" shape as tasks/lead_monitors/lead_signals: a row is only
-- visible/writable when both its own owner_id AND its parent lead's owner_id are the caller's, so a
-- draft can never be created against, or kept pointing at, a lead the caller doesn't own.
create policy "outreach_drafts_select_own" on public.outreach_drafts for select to authenticated
  using (exists (select 1 from public.leads l where l.id = outreach_drafts.lead_id and l.owner_id = (select auth.uid())));
create policy "outreach_drafts_insert_own" on public.outreach_drafts for insert to authenticated
  with check (
    owner_id = (select auth.uid())
    and exists (select 1 from public.leads l where l.id = outreach_drafts.lead_id and l.owner_id = (select auth.uid()))
  );
create policy "outreach_drafts_update_own" on public.outreach_drafts for update to authenticated
  using (exists (select 1 from public.leads l where l.id = outreach_drafts.lead_id and l.owner_id = (select auth.uid())))
  with check (
    owner_id = (select auth.uid())
    and exists (select 1 from public.leads l where l.id = outreach_drafts.lead_id and l.owner_id = (select auth.uid()))
  );
create policy "outreach_drafts_delete_own" on public.outreach_drafts for delete to authenticated
  using (exists (select 1 from public.leads l where l.id = outreach_drafts.lead_id and l.owner_id = (select auth.uid())));
