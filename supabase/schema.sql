-- ============================================================================================
-- GENERATED FILE — DO NOT EDIT BY HAND.
-- This is a snapshot of the database as it looks after every file in supabase/migrations/ has run
-- (the migrations are the single source of truth). Regenerate it with:   npm run schema
-- It was built from: 20261215000000_outreach_drafts_lifecycle_guard.sql
--
-- Fresh project, no CLI:  paste this whole file into the Supabase SQL editor and run it ONCE.
-- Fresh project, CLI:     don't use this file — run `supabase db push` (it applies the migrations).
-- Existing project:       never run this file; apply new migrations with `supabase db push`.
-- ============================================================================================

SET check_function_bodies = false;

--
-- Name: enforce_lead_monitor_cap(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.enforce_lead_monitor_cap() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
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
$$;

--
-- Name: outreach_drafts_validate_transition(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.outreach_drafts_validate_transition() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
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

--
-- Name: set_updated_at(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.set_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin new.updated_at = now(); return new; end;
$$;

--
-- Name: suppressions_only_lift(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.suppressions_only_lift() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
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

--
-- Name: usage_by_route(timestamp with time zone); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.usage_by_route(p_since timestamp with time zone) RETURNS TABLE(route text, calls bigint, cost numeric, unpriced bigint)
    LANGUAGE sql STABLE
    AS $$
  select route, count(*), coalesce(sum(estimated_cost), 0), count(*) filter (where estimated_cost is null)
  from api_usage
  where created_at >= p_since
  group by route
  order by 3 desc;
$$;

--
-- Name: api_usage; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.api_usage (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_id uuid DEFAULT auth.uid() NOT NULL,
    route text NOT NULL,
    stage text,
    model text NOT NULL,
    run_id text,
    input_tokens integer DEFAULT 0 NOT NULL,
    output_tokens integer DEFAULT 0 NOT NULL,
    cache_write_tokens integer DEFAULT 0 NOT NULL,
    cache_read_tokens integer DEFAULT 0 NOT NULL,
    web_searches integer DEFAULT 0 NOT NULL,
    estimated_cost numeric(12,6),
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: consent_records; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.consent_records (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_id uuid DEFAULT auth.uid() NOT NULL,
    lead_id text,
    address text NOT NULL,
    basis text NOT NULL,
    source text DEFAULT ''::text NOT NULL,
    note text DEFAULT ''::text NOT NULL,
    obtained_on date DEFAULT CURRENT_DATE NOT NULL,
    expires_on date,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT consent_records_address_check CHECK (((address = lower(address)) AND (address ~ '^[^@\s]+@[^@\s]+$'::text))),
    CONSTRAINT consent_records_basis_check CHECK ((basis = ANY (ARRAY['express'::text, 'implied_published'::text, 'implied_relationship'::text, 'exempt'::text, 'other'::text]))),
    CONSTRAINT consent_records_note_check CHECK ((length(note) <= 1000)),
    CONSTRAINT consent_records_source_check CHECK ((length(source) <= 500))
);

--
-- Name: events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    lead_id text,
    rep_id text,
    type text,
    starts_at timestamp with time zone NOT NULL,
    duration_minutes integer DEFAULT 30,
    created_at timestamp with time zone DEFAULT now(),
    owner_id uuid DEFAULT auth.uid() NOT NULL
);

--
-- Name: hunter_settings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.hunter_settings (
    id text DEFAULT 'default'::text NOT NULL,
    brief jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now(),
    owner_id uuid DEFAULT auth.uid() NOT NULL
);

--
-- Name: hunts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.hunts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    brief jsonb DEFAULT '{}'::jsonb NOT NULL,
    status text DEFAULT 'done'::text,
    summary text,
    result jsonb DEFAULT '{}'::jsonb NOT NULL,
    owner_id uuid DEFAULT auth.uid() NOT NULL,
    cost numeric(12,6),
    cost_unpriced integer DEFAULT 0 NOT NULL
);

--
-- Name: lead_history; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.lead_history (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    lead_id text,
    at timestamp with time zone DEFAULT now(),
    kind text NOT NULL,
    body text,
    meta jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone DEFAULT now(),
    owner_id uuid DEFAULT auth.uid() NOT NULL
);

--
-- Name: lead_monitors; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.lead_monitors (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_id uuid DEFAULT auth.uid() NOT NULL,
    lead_id text NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    frequency text DEFAULT 'weekly'::text NOT NULL,
    signal_types jsonb DEFAULT '["website_down", "website_recovered", "website_changed", "booking_link_added", "social_profile_added"]'::jsonb NOT NULL,
    min_significance integer DEFAULT 50 NOT NULL,
    cooldown_days integer DEFAULT 7 NOT NULL,
    fingerprint jsonb,
    last_checked_at timestamp with time zone,
    last_success_at timestamp with time zone,
    next_check_at timestamp with time zone DEFAULT now() NOT NULL,
    consecutive_failures integer DEFAULT 0 NOT NULL,
    last_error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT lead_monitors_cooldown_check CHECK (((cooldown_days >= 1) AND (cooldown_days <= 90))),
    CONSTRAINT lead_monitors_failures_check CHECK ((consecutive_failures >= 0)),
    CONSTRAINT lead_monitors_frequency_check CHECK ((frequency = ANY (ARRAY['daily'::text, 'weekly'::text]))),
    CONSTRAINT lead_monitors_last_error_check CHECK (((last_error IS NULL) OR (char_length(last_error) <= 500))),
    CONSTRAINT lead_monitors_min_significance_check CHECK (((min_significance >= 0) AND (min_significance <= 100)))
);

--
-- Name: lead_signals; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.lead_signals (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_id uuid DEFAULT auth.uid() NOT NULL,
    lead_id text NOT NULL,
    category text NOT NULL,
    summary text NOT NULL,
    evidence text,
    source_url text,
    significance integer DEFAULT 0 NOT NULL,
    fingerprint text NOT NULL,
    status text DEFAULT 'new'::text NOT NULL,
    detected_at timestamp with time zone DEFAULT now() NOT NULL,
    resolved_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT lead_signals_category_check CHECK ((category = ANY (ARRAY['website_down'::text, 'website_recovered'::text, 'website_changed'::text, 'booking_link_added'::text, 'social_profile_added'::text]))),
    CONSTRAINT lead_signals_evidence_check CHECK (((evidence IS NULL) OR (char_length(evidence) <= 2000))),
    CONSTRAINT lead_signals_fingerprint_check CHECK (((char_length(fingerprint) >= 1) AND (char_length(fingerprint) <= 200))),
    CONSTRAINT lead_signals_resolved_at_check CHECK (((status = ANY (ARRAY['dismissed'::text, 'converted'::text])) = (resolved_at IS NOT NULL))),
    CONSTRAINT lead_signals_significance_check CHECK (((significance >= 0) AND (significance <= 100))),
    CONSTRAINT lead_signals_status_check CHECK ((status = ANY (ARRAY['new'::text, 'dismissed'::text, 'converted'::text]))),
    CONSTRAINT lead_signals_summary_check CHECK (((char_length(summary) >= 1) AND (char_length(summary) <= 500)))
);

--
-- Name: leads; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.leads (
    id text NOT NULL,
    source_id text,
    name text NOT NULL,
    cat text,
    city text,
    province text,
    postal text,
    street text,
    address text,
    lat double precision,
    lng double precision,
    phone text,
    website boolean,
    web text,
    rating numeric,
    review_count integer,
    value numeric,
    email text,
    socials jsonb DEFAULT '{}'::jsonb,
    reviews jsonb DEFAULT '[]'::jsonb,
    hot boolean DEFAULT false,
    score integer,
    stage text DEFAULT 'new'::text,
    rep_id text,
    enrich_checked boolean DEFAULT false,
    enrich_ok boolean,
    enrich_note text,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    gaps jsonb,
    gap_summary text,
    demand_signal numeric,
    business_status text,
    notes text,
    next_action text,
    next_action_at timestamp with time zone,
    site_audit jsonb,
    owner_id uuid DEFAULT auth.uid() NOT NULL,
    review_summary jsonb,
    opportunity_score integer,
    opportunity_breakdown jsonb,
    opportunity_score_version integer
);

--
-- Name: outreach_drafts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.outreach_drafts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_id uuid DEFAULT auth.uid() NOT NULL,
    lead_id text NOT NULL,
    signal_id uuid,
    objective text NOT NULL,
    objective_label text,
    subject text DEFAULT ''::text NOT NULL,
    body text DEFAULT ''::text NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    evidence jsonb DEFAULT '[]'::jsonb NOT NULL,
    message_hash text,
    model text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    sent_at timestamp with time zone,
    replied_at timestamp with time zone,
    closed_at timestamp with time zone,
    CONSTRAINT outreach_drafts_body_check CHECK ((char_length(body) <= 8000)),
    CONSTRAINT outreach_drafts_objective_check CHECK (((char_length(objective) >= 1) AND (char_length(objective) <= 60))),
    CONSTRAINT outreach_drafts_objective_label_check CHECK (((objective_label IS NULL) OR (char_length(objective_label) <= 120))),
    CONSTRAINT outreach_drafts_replied_consistency CHECK (((replied_at IS NULL) OR (sent_at IS NOT NULL))),
    CONSTRAINT outreach_drafts_sent_consistency CHECK ((((status = ANY (ARRAY['draft'::text, 'reviewed'::text])) AND (sent_at IS NULL)) OR ((status = ANY (ARRAY['sent'::text, 'replied'::text, 'follow_up_due'::text])) AND (sent_at IS NOT NULL)) OR (status = 'closed'::text))),
    CONSTRAINT outreach_drafts_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'reviewed'::text, 'sent'::text, 'replied'::text, 'follow_up_due'::text, 'closed'::text]))),
    CONSTRAINT outreach_drafts_subject_check CHECK ((char_length(subject) <= 200))
);

--
-- Name: reps; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.reps (
    id text NOT NULL,
    name text NOT NULL,
    init text,
    color text,
    area text,
    created_at timestamp with time zone DEFAULT now(),
    owner_id uuid DEFAULT auth.uid() NOT NULL
);

--
-- Name: suppressions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.suppressions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_id uuid DEFAULT auth.uid() NOT NULL,
    lead_id text,
    address text NOT NULL,
    reason text NOT NULL,
    source text DEFAULT ''::text NOT NULL,
    note text DEFAULT ''::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    lifted_at timestamp with time zone,
    lifted_note text DEFAULT ''::text NOT NULL,
    CONSTRAINT suppressions_address_check CHECK (((address = lower(address)) AND ((address ~ '^[^@\s]+@[^@\s]+$'::text) OR (address ~ '^@[^@\s]+$'::text)))),
    CONSTRAINT suppressions_lifted_note_check CHECK ((length(lifted_note) <= 1000)),
    CONSTRAINT suppressions_note_check CHECK ((length(note) <= 1000)),
    CONSTRAINT suppressions_reason_check CHECK ((reason = ANY (ARRAY['unsubscribed'::text, 'bounced'::text, 'complained'::text, 'asked_not_to_contact'::text, 'manual'::text]))),
    CONSTRAINT suppressions_source_check CHECK ((length(source) <= 500))
);

--
-- Name: tasks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tasks (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_id uuid DEFAULT auth.uid() NOT NULL,
    lead_id text NOT NULL,
    title text NOT NULL,
    description text,
    due_at timestamp with time zone NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    completed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT tasks_completed_at_check CHECK (((status = ANY (ARRAY['done'::text, 'cancelled'::text])) = (completed_at IS NOT NULL))),
    CONSTRAINT tasks_description_check CHECK (((description IS NULL) OR (char_length(description) <= 2000))),
    CONSTRAINT tasks_status_check CHECK ((status = ANY (ARRAY['open'::text, 'done'::text, 'cancelled'::text]))),
    CONSTRAINT tasks_title_check CHECK (((char_length(title) >= 1) AND (char_length(title) <= 200)))
);

--
-- Name: workspace_settings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workspace_settings (
    id text DEFAULT 'default'::text NOT NULL,
    owner_id uuid DEFAULT auth.uid() NOT NULL,
    packages jsonb DEFAULT '[]'::jsonb NOT NULL,
    stage_probabilities jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now(),
    search_types jsonb DEFAULT '[{"cat": "Dental", "term": "dentists"}, {"cat": "Medical", "term": "medical clinics"}, {"cat": "Veterinary", "term": "veterinary clinics"}, {"cat": "Hair & Beauty", "term": "hair salons and barbershops"}, {"cat": "Nail Salon", "term": "nail salons"}, {"cat": "Spa", "term": "spas and beauty clinics"}, {"cat": "Restaurant", "term": "restaurants"}, {"cat": "Cafe", "term": "cafes"}, {"cat": "Auto Repair", "term": "auto repair shops"}, {"cat": "Fitness", "term": "gyms and fitness studios"}, {"cat": "Plumbing", "term": "plumbers"}, {"cat": "HVAC", "term": "HVAC contractors"}, {"cat": "Electrical", "term": "electricians"}, {"cat": "Cleaning", "term": "cleaning services"}, {"cat": "Landscaping", "term": "landscaping companies"}, {"cat": "Real Estate", "term": "real estate agencies"}, {"cat": "Legal", "term": "law firms"}, {"cat": "Pet Grooming", "term": "pet groomers"}]'::jsonb NOT NULL,
    area_suggestions jsonb DEFAULT '["Mississauga, ON", "Oakville, ON", "North York, ON", "Vaughan, ON", "Scarborough, ON", "Toronto, ON", "Etobicoke, ON", "Brampton, ON", "Richmond Hill, ON", "Markham, ON", "Muscat, Oman", "Salalah, Oman", "Sohar, Oman", "Nizwa, Oman", "Sur, Oman", "Rustaq, Oman"]'::jsonb NOT NULL,
    gap_weights jsonb DEFAULT '{"weights": {"weak_site": 0.4, "low_rating": 0.28, "no_website": 0.7, "odd_status": 0.6, "unanswered": 0.6, "few_reviews": 0.16}, "unanswered_step": 0.15}'::jsonb NOT NULL
);

--
-- Name: api_usage api_usage_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_usage
    ADD CONSTRAINT api_usage_pkey PRIMARY KEY (id);

--
-- Name: consent_records consent_records_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consent_records
    ADD CONSTRAINT consent_records_pkey PRIMARY KEY (id);

--
-- Name: events events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.events
    ADD CONSTRAINT events_pkey PRIMARY KEY (id);

--
-- Name: hunter_settings hunter_settings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.hunter_settings
    ADD CONSTRAINT hunter_settings_pkey PRIMARY KEY (owner_id, id);

--
-- Name: hunts hunts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.hunts
    ADD CONSTRAINT hunts_pkey PRIMARY KEY (id);

--
-- Name: lead_history lead_history_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_history
    ADD CONSTRAINT lead_history_pkey PRIMARY KEY (id);

--
-- Name: lead_monitors lead_monitors_one_per_lead; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_monitors
    ADD CONSTRAINT lead_monitors_one_per_lead UNIQUE (lead_id);

--
-- Name: lead_monitors lead_monitors_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_monitors
    ADD CONSTRAINT lead_monitors_pkey PRIMARY KEY (id);

--
-- Name: lead_signals lead_signals_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_signals
    ADD CONSTRAINT lead_signals_pkey PRIMARY KEY (id);

--
-- Name: leads leads_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.leads
    ADD CONSTRAINT leads_pkey PRIMARY KEY (id);

--
-- Name: outreach_drafts outreach_drafts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_drafts
    ADD CONSTRAINT outreach_drafts_pkey PRIMARY KEY (id);

--
-- Name: reps reps_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reps
    ADD CONSTRAINT reps_pkey PRIMARY KEY (id);

--
-- Name: suppressions suppressions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.suppressions
    ADD CONSTRAINT suppressions_pkey PRIMARY KEY (id);

--
-- Name: tasks tasks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_pkey PRIMARY KEY (id);

--
-- Name: workspace_settings workspace_settings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_settings
    ADD CONSTRAINT workspace_settings_pkey PRIMARY KEY (owner_id, id);

--
-- Name: api_usage_owner_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX api_usage_owner_created_idx ON public.api_usage USING btree (owner_id, created_at DESC);

--
-- Name: api_usage_run_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX api_usage_run_idx ON public.api_usage USING btree (owner_id, run_id);

--
-- Name: consent_records_lead_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX consent_records_lead_idx ON public.consent_records USING btree (lead_id);

--
-- Name: consent_records_owner_addr_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX consent_records_owner_addr_idx ON public.consent_records USING btree (owner_id, address, created_at DESC);

--
-- Name: events_lead_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX events_lead_id ON public.events USING btree (lead_id);

--
-- Name: events_owner_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX events_owner_id ON public.events USING btree (owner_id);

--
-- Name: hunts_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX hunts_created_at ON public.hunts USING btree (created_at DESC);

--
-- Name: hunts_owner_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX hunts_owner_id ON public.hunts USING btree (owner_id, created_at DESC);

--
-- Name: lead_history_lead_id_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX lead_history_lead_id_at ON public.lead_history USING btree (lead_id, at DESC);

--
-- Name: lead_history_owner_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX lead_history_owner_id ON public.lead_history USING btree (owner_id);

--
-- Name: lead_monitors_due_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX lead_monitors_due_idx ON public.lead_monitors USING btree (next_check_at) WHERE enabled;

--
-- Name: lead_signals_dedup_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX lead_signals_dedup_idx ON public.lead_signals USING btree (lead_id, category, fingerprint, detected_at);

--
-- Name: lead_signals_lead_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX lead_signals_lead_idx ON public.lead_signals USING btree (lead_id, detected_at DESC);

--
-- Name: lead_signals_owner_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX lead_signals_owner_status_idx ON public.lead_signals USING btree (owner_id, status, detected_at DESC);

--
-- Name: leads_owner_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX leads_owner_id ON public.leads USING btree (owner_id);

--
-- Name: leads_source_id_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX leads_source_id_unique ON public.leads USING btree (owner_id, source_id) WHERE (source_id IS NOT NULL);

--
-- Name: outreach_drafts_active_objective_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX outreach_drafts_active_objective_idx ON public.outreach_drafts USING btree (lead_id, objective, COALESCE(objective_label, ''::text)) WHERE (status <> 'closed'::text);

--
-- Name: outreach_drafts_lead_sent_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX outreach_drafts_lead_sent_idx ON public.outreach_drafts USING btree (lead_id, sent_at DESC) WHERE (sent_at IS NOT NULL);

--
-- Name: outreach_drafts_owner_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX outreach_drafts_owner_id_idx ON public.outreach_drafts USING btree (owner_id);

--
-- Name: outreach_drafts_signal_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX outreach_drafts_signal_id_idx ON public.outreach_drafts USING btree (signal_id) WHERE (signal_id IS NOT NULL);

--
-- Name: reps_owner_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX reps_owner_id ON public.reps USING btree (owner_id);

--
-- Name: suppressions_active_uniq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX suppressions_active_uniq ON public.suppressions USING btree (owner_id, address) WHERE (lifted_at IS NULL);

--
-- Name: suppressions_owner_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX suppressions_owner_idx ON public.suppressions USING btree (owner_id, created_at DESC);

--
-- Name: tasks_lead_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tasks_lead_id_idx ON public.tasks USING btree (lead_id);

--
-- Name: tasks_owner_status_due_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tasks_owner_status_due_idx ON public.tasks USING btree (owner_id, status, due_at);

--
-- Name: lead_monitors lead_monitors_cap; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER lead_monitors_cap BEFORE INSERT OR UPDATE ON public.lead_monitors FOR EACH ROW EXECUTE FUNCTION public.enforce_lead_monitor_cap();

--
-- Name: lead_monitors lead_monitors_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER lead_monitors_set_updated_at BEFORE UPDATE ON public.lead_monitors FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: lead_signals lead_signals_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER lead_signals_set_updated_at BEFORE UPDATE ON public.lead_signals FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: leads leads_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER leads_set_updated_at BEFORE UPDATE ON public.leads FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: outreach_drafts outreach_drafts_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER outreach_drafts_set_updated_at BEFORE UPDATE ON public.outreach_drafts FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: outreach_drafts outreach_drafts_validate_transition_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER outreach_drafts_validate_transition_trg BEFORE UPDATE ON public.outreach_drafts FOR EACH ROW EXECUTE FUNCTION public.outreach_drafts_validate_transition();

--
-- Name: suppressions suppressions_only_lift; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER suppressions_only_lift BEFORE UPDATE ON public.suppressions FOR EACH ROW EXECUTE FUNCTION public.suppressions_only_lift();

--
-- Name: tasks tasks_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER tasks_set_updated_at BEFORE UPDATE ON public.tasks FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

--
-- Name: api_usage api_usage_owner_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_usage
    ADD CONSTRAINT api_usage_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: consent_records consent_records_lead_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consent_records
    ADD CONSTRAINT consent_records_lead_id_fkey FOREIGN KEY (lead_id) REFERENCES public.leads(id) ON DELETE SET NULL;

--
-- Name: consent_records consent_records_owner_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consent_records
    ADD CONSTRAINT consent_records_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: events events_lead_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.events
    ADD CONSTRAINT events_lead_id_fkey FOREIGN KEY (lead_id) REFERENCES public.leads(id) ON DELETE CASCADE;

--
-- Name: events events_owner_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.events
    ADD CONSTRAINT events_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: events events_rep_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.events
    ADD CONSTRAINT events_rep_id_fkey FOREIGN KEY (rep_id) REFERENCES public.reps(id) ON DELETE CASCADE;

--
-- Name: hunter_settings hunter_settings_owner_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.hunter_settings
    ADD CONSTRAINT hunter_settings_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: hunts hunts_owner_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.hunts
    ADD CONSTRAINT hunts_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: lead_history lead_history_lead_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_history
    ADD CONSTRAINT lead_history_lead_id_fkey FOREIGN KEY (lead_id) REFERENCES public.leads(id) ON DELETE CASCADE;

--
-- Name: lead_history lead_history_owner_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_history
    ADD CONSTRAINT lead_history_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: lead_monitors lead_monitors_lead_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_monitors
    ADD CONSTRAINT lead_monitors_lead_id_fkey FOREIGN KEY (lead_id) REFERENCES public.leads(id) ON DELETE CASCADE;

--
-- Name: lead_monitors lead_monitors_owner_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_monitors
    ADD CONSTRAINT lead_monitors_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: lead_signals lead_signals_lead_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_signals
    ADD CONSTRAINT lead_signals_lead_id_fkey FOREIGN KEY (lead_id) REFERENCES public.leads(id) ON DELETE CASCADE;

--
-- Name: lead_signals lead_signals_owner_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_signals
    ADD CONSTRAINT lead_signals_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: leads leads_owner_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.leads
    ADD CONSTRAINT leads_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: leads leads_rep_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.leads
    ADD CONSTRAINT leads_rep_id_fkey FOREIGN KEY (rep_id) REFERENCES public.reps(id) ON DELETE SET NULL;

--
-- Name: outreach_drafts outreach_drafts_lead_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_drafts
    ADD CONSTRAINT outreach_drafts_lead_id_fkey FOREIGN KEY (lead_id) REFERENCES public.leads(id) ON DELETE CASCADE;

--
-- Name: outreach_drafts outreach_drafts_owner_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_drafts
    ADD CONSTRAINT outreach_drafts_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: outreach_drafts outreach_drafts_signal_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_drafts
    ADD CONSTRAINT outreach_drafts_signal_id_fkey FOREIGN KEY (signal_id) REFERENCES public.lead_signals(id) ON DELETE SET NULL;

--
-- Name: reps reps_owner_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reps
    ADD CONSTRAINT reps_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: suppressions suppressions_lead_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.suppressions
    ADD CONSTRAINT suppressions_lead_id_fkey FOREIGN KEY (lead_id) REFERENCES public.leads(id) ON DELETE SET NULL;

--
-- Name: suppressions suppressions_owner_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.suppressions
    ADD CONSTRAINT suppressions_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: tasks tasks_lead_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_lead_id_fkey FOREIGN KEY (lead_id) REFERENCES public.leads(id) ON DELETE CASCADE;

--
-- Name: tasks tasks_owner_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: workspace_settings workspace_settings_owner_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_settings
    ADD CONSTRAINT workspace_settings_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: api_usage; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.api_usage ENABLE ROW LEVEL SECURITY;

--
-- Name: api_usage api_usage_delete_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY api_usage_delete_own ON public.api_usage FOR DELETE TO authenticated USING ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: api_usage api_usage_insert_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY api_usage_insert_own ON public.api_usage FOR INSERT TO authenticated WITH CHECK ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: api_usage api_usage_select_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY api_usage_select_own ON public.api_usage FOR SELECT TO authenticated USING ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: api_usage api_usage_update_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY api_usage_update_own ON public.api_usage FOR UPDATE TO authenticated USING ((owner_id = ( SELECT auth.uid() AS uid))) WITH CHECK ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: consent_records; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.consent_records ENABLE ROW LEVEL SECURITY;

--
-- Name: consent_records consent_records_insert_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY consent_records_insert_own ON public.consent_records FOR INSERT TO authenticated WITH CHECK ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: consent_records consent_records_select_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY consent_records_select_own ON public.consent_records FOR SELECT TO authenticated USING ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: events; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.events ENABLE ROW LEVEL SECURITY;

--
-- Name: events events_delete_via_lead; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY events_delete_via_lead ON public.events FOR DELETE TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = events.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid))))));

--
-- Name: events events_insert_via_lead; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY events_insert_via_lead ON public.events FOR INSERT TO authenticated WITH CHECK (((owner_id = ( SELECT auth.uid() AS uid)) AND (EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = events.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid))))) AND ((rep_id IS NULL) OR (EXISTS ( SELECT 1
   FROM public.reps r
  WHERE ((r.id = events.rep_id) AND (r.owner_id = ( SELECT auth.uid() AS uid))))))));

--
-- Name: events events_select_via_lead; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY events_select_via_lead ON public.events FOR SELECT TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = events.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid))))));

--
-- Name: events events_update_via_lead; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY events_update_via_lead ON public.events FOR UPDATE TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = events.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid)))))) WITH CHECK (((owner_id = ( SELECT auth.uid() AS uid)) AND (EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = events.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid))))) AND ((rep_id IS NULL) OR (EXISTS ( SELECT 1
   FROM public.reps r
  WHERE ((r.id = events.rep_id) AND (r.owner_id = ( SELECT auth.uid() AS uid))))))));

--
-- Name: hunter_settings; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.hunter_settings ENABLE ROW LEVEL SECURITY;

--
-- Name: hunter_settings hunter_settings_delete_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY hunter_settings_delete_own ON public.hunter_settings FOR DELETE TO authenticated USING ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: hunter_settings hunter_settings_insert_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY hunter_settings_insert_own ON public.hunter_settings FOR INSERT TO authenticated WITH CHECK ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: hunter_settings hunter_settings_select_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY hunter_settings_select_own ON public.hunter_settings FOR SELECT TO authenticated USING ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: hunter_settings hunter_settings_update_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY hunter_settings_update_own ON public.hunter_settings FOR UPDATE TO authenticated USING ((owner_id = ( SELECT auth.uid() AS uid))) WITH CHECK ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: hunts; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.hunts ENABLE ROW LEVEL SECURITY;

--
-- Name: hunts hunts_delete_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY hunts_delete_own ON public.hunts FOR DELETE TO authenticated USING ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: hunts hunts_insert_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY hunts_insert_own ON public.hunts FOR INSERT TO authenticated WITH CHECK ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: hunts hunts_select_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY hunts_select_own ON public.hunts FOR SELECT TO authenticated USING ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: hunts hunts_update_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY hunts_update_own ON public.hunts FOR UPDATE TO authenticated USING ((owner_id = ( SELECT auth.uid() AS uid))) WITH CHECK ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: lead_history; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.lead_history ENABLE ROW LEVEL SECURITY;

--
-- Name: lead_history lead_history_delete_via_lead; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY lead_history_delete_via_lead ON public.lead_history FOR DELETE TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = lead_history.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid))))));

--
-- Name: lead_history lead_history_insert_via_lead; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY lead_history_insert_via_lead ON public.lead_history FOR INSERT TO authenticated WITH CHECK (((owner_id = ( SELECT auth.uid() AS uid)) AND (EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = lead_history.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid)))))));

--
-- Name: lead_history lead_history_select_via_lead; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY lead_history_select_via_lead ON public.lead_history FOR SELECT TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = lead_history.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid))))));

--
-- Name: lead_history lead_history_update_via_lead; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY lead_history_update_via_lead ON public.lead_history FOR UPDATE TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = lead_history.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid)))))) WITH CHECK (((owner_id = ( SELECT auth.uid() AS uid)) AND (EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = lead_history.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid)))))));

--
-- Name: lead_monitors; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.lead_monitors ENABLE ROW LEVEL SECURITY;

--
-- Name: lead_monitors lead_monitors_delete_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY lead_monitors_delete_own ON public.lead_monitors FOR DELETE TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = lead_monitors.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid))))));

--
-- Name: lead_monitors lead_monitors_insert_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY lead_monitors_insert_own ON public.lead_monitors FOR INSERT TO authenticated WITH CHECK (((owner_id = ( SELECT auth.uid() AS uid)) AND (EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = lead_monitors.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid)))))));

--
-- Name: lead_monitors lead_monitors_select_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY lead_monitors_select_own ON public.lead_monitors FOR SELECT TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = lead_monitors.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid))))));

--
-- Name: lead_monitors lead_monitors_update_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY lead_monitors_update_own ON public.lead_monitors FOR UPDATE TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = lead_monitors.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid)))))) WITH CHECK (((owner_id = ( SELECT auth.uid() AS uid)) AND (EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = lead_monitors.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid)))))));

--
-- Name: lead_signals; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.lead_signals ENABLE ROW LEVEL SECURITY;

--
-- Name: lead_signals lead_signals_delete_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY lead_signals_delete_own ON public.lead_signals FOR DELETE TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = lead_signals.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid))))));

--
-- Name: lead_signals lead_signals_insert_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY lead_signals_insert_own ON public.lead_signals FOR INSERT TO authenticated WITH CHECK (((owner_id = ( SELECT auth.uid() AS uid)) AND (EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = lead_signals.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid)))))));

--
-- Name: lead_signals lead_signals_select_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY lead_signals_select_own ON public.lead_signals FOR SELECT TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = lead_signals.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid))))));

--
-- Name: lead_signals lead_signals_update_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY lead_signals_update_own ON public.lead_signals FOR UPDATE TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = lead_signals.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid)))))) WITH CHECK (((owner_id = ( SELECT auth.uid() AS uid)) AND (EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = lead_signals.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid)))))));

--
-- Name: leads; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.leads ENABLE ROW LEVEL SECURITY;

--
-- Name: leads leads_delete_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY leads_delete_own ON public.leads FOR DELETE TO authenticated USING ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: leads leads_insert_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY leads_insert_own ON public.leads FOR INSERT TO authenticated WITH CHECK (((owner_id = ( SELECT auth.uid() AS uid)) AND ((rep_id IS NULL) OR (EXISTS ( SELECT 1
   FROM public.reps r
  WHERE ((r.id = leads.rep_id) AND (r.owner_id = ( SELECT auth.uid() AS uid))))))));

--
-- Name: leads leads_select_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY leads_select_own ON public.leads FOR SELECT TO authenticated USING ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: leads leads_update_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY leads_update_own ON public.leads FOR UPDATE TO authenticated USING ((owner_id = ( SELECT auth.uid() AS uid))) WITH CHECK (((owner_id = ( SELECT auth.uid() AS uid)) AND ((rep_id IS NULL) OR (EXISTS ( SELECT 1
   FROM public.reps r
  WHERE ((r.id = leads.rep_id) AND (r.owner_id = ( SELECT auth.uid() AS uid))))))));

--
-- Name: outreach_drafts; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.outreach_drafts ENABLE ROW LEVEL SECURITY;

--
-- Name: outreach_drafts outreach_drafts_delete_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY outreach_drafts_delete_own ON public.outreach_drafts FOR DELETE TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = outreach_drafts.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid))))));

--
-- Name: outreach_drafts outreach_drafts_insert_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY outreach_drafts_insert_own ON public.outreach_drafts FOR INSERT TO authenticated WITH CHECK (((owner_id = ( SELECT auth.uid() AS uid)) AND (EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = outreach_drafts.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid)))))));

--
-- Name: outreach_drafts outreach_drafts_select_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY outreach_drafts_select_own ON public.outreach_drafts FOR SELECT TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = outreach_drafts.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid))))));

--
-- Name: outreach_drafts outreach_drafts_update_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY outreach_drafts_update_own ON public.outreach_drafts FOR UPDATE TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = outreach_drafts.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid)))))) WITH CHECK (((owner_id = ( SELECT auth.uid() AS uid)) AND (EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = outreach_drafts.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid)))))));

--
-- Name: reps; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.reps ENABLE ROW LEVEL SECURITY;

--
-- Name: reps reps_delete_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY reps_delete_own ON public.reps FOR DELETE TO authenticated USING ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: reps reps_insert_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY reps_insert_own ON public.reps FOR INSERT TO authenticated WITH CHECK ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: reps reps_select_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY reps_select_own ON public.reps FOR SELECT TO authenticated USING ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: reps reps_update_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY reps_update_own ON public.reps FOR UPDATE TO authenticated USING ((owner_id = ( SELECT auth.uid() AS uid))) WITH CHECK ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: suppressions; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.suppressions ENABLE ROW LEVEL SECURITY;

--
-- Name: suppressions suppressions_insert_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY suppressions_insert_own ON public.suppressions FOR INSERT TO authenticated WITH CHECK ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: suppressions suppressions_select_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY suppressions_select_own ON public.suppressions FOR SELECT TO authenticated USING ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: suppressions suppressions_update_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY suppressions_update_own ON public.suppressions FOR UPDATE TO authenticated USING ((owner_id = ( SELECT auth.uid() AS uid))) WITH CHECK ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: tasks; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY;

--
-- Name: tasks tasks_delete_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tasks_delete_own ON public.tasks FOR DELETE TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = tasks.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid))))));

--
-- Name: tasks tasks_insert_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tasks_insert_own ON public.tasks FOR INSERT TO authenticated WITH CHECK (((owner_id = ( SELECT auth.uid() AS uid)) AND (EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = tasks.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid)))))));

--
-- Name: tasks tasks_select_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tasks_select_own ON public.tasks FOR SELECT TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = tasks.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid))))));

--
-- Name: tasks tasks_update_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tasks_update_own ON public.tasks FOR UPDATE TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = tasks.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid)))))) WITH CHECK (((owner_id = ( SELECT auth.uid() AS uid)) AND (EXISTS ( SELECT 1
   FROM public.leads l
  WHERE ((l.id = tasks.lead_id) AND (l.owner_id = ( SELECT auth.uid() AS uid)))))));

--
-- Name: workspace_settings; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.workspace_settings ENABLE ROW LEVEL SECURITY;

--
-- Name: workspace_settings workspace_settings_delete_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY workspace_settings_delete_own ON public.workspace_settings FOR DELETE TO authenticated USING ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: workspace_settings workspace_settings_insert_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY workspace_settings_insert_own ON public.workspace_settings FOR INSERT TO authenticated WITH CHECK ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: workspace_settings workspace_settings_select_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY workspace_settings_select_own ON public.workspace_settings FOR SELECT TO authenticated USING ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- Name: workspace_settings workspace_settings_update_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY workspace_settings_update_own ON public.workspace_settings FOR UPDATE TO authenticated USING ((owner_id = ( SELECT auth.uid() AS uid))) WITH CHECK ((owner_id = ( SELECT auth.uid() AS uid)));

--
-- PostgreSQL database dump complete
--
