-- Phase 7.1: database-enforced outreach lifecycle transitions.
--
-- Phase 7 already constrained which (status, sent_at/replied_at) COMBINATIONS are legal; this adds
-- the missing piece — which TRANSITIONS between them are legal. Without this, any caller with an
-- ordinary RLS-permitted UPDATE (the browser, under the owner's own session — see src/outreachDrafts.js)
-- could jump straight from 'draft' to 'replied', or move a 'closed' row back to any other status
-- ("silently reopening" it), since the Phase 7 check constraints only look at one row at a time, never
-- at what it used to be. src/outreachDrafts.js's setStatus() already only calls the transitions this
-- trigger allows, so this changes no normal-use behaviour; it is the server-side backstop the brief
-- asks for, not a new client flow.
create function public.outreach_drafts_validate_transition() returns trigger
language plpgsql as $$
begin
  if new.status is distinct from old.status then
    if not (
      case old.status
        when 'draft' then new.status in ('reviewed', 'closed')
        when 'reviewed' then new.status in ('draft', 'sent', 'closed')
        when 'sent' then new.status in ('replied', 'follow_up_due', 'closed')
        when 'replied' then new.status in ('follow_up_due', 'closed')
        when 'follow_up_due' then new.status in ('closed')
        -- 'closed' is terminal: a lead that wants another try gets a fresh row for that objective
        -- (the active-objective unique index already lets that happen, since it excludes closed rows).
        when 'closed' then false
        else false
      end
    ) then
      raise exception 'invalid outreach_drafts status transition: % -> %', old.status, new.status
        using errcode = '22023';
    end if;
  end if;

  -- Once a lifecycle timestamp is recorded it is immutable — it can only ever go from null to a
  -- value, never be edited or cleared afterwards. This is what "timestamps correspond to actual
  -- transitions" means at the data level: a sent_at can't be backdated or wiped after the fact.
  if old.sent_at is not null and new.sent_at is distinct from old.sent_at then
    raise exception 'outreach_drafts.sent_at cannot be changed once recorded' using errcode = '22023';
  end if;
  if old.replied_at is not null and new.replied_at is distinct from old.replied_at then
    raise exception 'outreach_drafts.replied_at cannot be changed once recorded' using errcode = '22023';
  end if;
  if old.closed_at is not null and new.closed_at is distinct from old.closed_at then
    raise exception 'outreach_drafts.closed_at cannot be changed once recorded' using errcode = '22023';
  end if;

  return new;
end;
$$;

create trigger outreach_drafts_validate_transition_trg
  before update on public.outreach_drafts
  for each row execute function public.outreach_drafts_validate_transition();
