-- Configuration that used to be baked into the source, now editable in Settings and stored per user:
--   * search_types      the business types the Lead Finder searches when none is typed ({cat, term})
--   * area_suggestions  the Finder's area autosuggest list
--   * gap_weights       gap severity: a base severity per gap type (0..1) and how much each extra
--                       unanswered-complaint review adds ("unanswered_step")
-- Column defaults are today's values, so every existing row is seeded with them.
alter table workspace_settings add column if not exists search_types jsonb not null default '[{"cat": "Dental", "term": "dentists"}, {"cat": "Medical", "term": "medical clinics"}, {"cat": "Veterinary", "term": "veterinary clinics"}, {"cat": "Hair & Beauty", "term": "hair salons and barbershops"}, {"cat": "Nail Salon", "term": "nail salons"}, {"cat": "Spa", "term": "spas and beauty clinics"}, {"cat": "Restaurant", "term": "restaurants"}, {"cat": "Cafe", "term": "cafes"}, {"cat": "Auto Repair", "term": "auto repair shops"}, {"cat": "Fitness", "term": "gyms and fitness studios"}, {"cat": "Plumbing", "term": "plumbers"}, {"cat": "HVAC", "term": "HVAC contractors"}, {"cat": "Electrical", "term": "electricians"}, {"cat": "Cleaning", "term": "cleaning services"}, {"cat": "Landscaping", "term": "landscaping companies"}, {"cat": "Real Estate", "term": "real estate agencies"}, {"cat": "Legal", "term": "law firms"}, {"cat": "Pet Grooming", "term": "pet groomers"}]'::jsonb;
alter table workspace_settings add column if not exists area_suggestions jsonb not null default '["Mississauga, ON", "Oakville, ON", "North York, ON", "Vaughan, ON", "Scarborough, ON", "Toronto, ON", "Etobicoke, ON", "Brampton, ON", "Richmond Hill, ON", "Markham, ON", "Muscat, Oman", "Salalah, Oman", "Sohar, Oman", "Nizwa, Oman", "Sur, Oman", "Rustaq, Oman"]'::jsonb;
alter table workspace_settings add column if not exists gap_weights jsonb not null default '{"weights": {"unanswered": 0.6, "no_website": 0.7, "odd_status": 0.6, "weak_site": 0.4, "low_rating": 0.28, "few_reviews": 0.16}, "unanswered_step": 0.15}'::jsonb;

-- Make sure every existing user has a settings row (so the seeded values are visible, not just implied).
insert into workspace_settings (owner_id)
select distinct owner_id from (
  select owner_id from leads union select owner_id from hunter_settings union select owner_id from reps
) o
on conflict do nothing;

-- Email sender: there is no longer a built-in default in the code (it was one person's name, company
-- and site). It comes from the saved Client Hunter brief, so seed any brief that lacks it with the
-- values the app used to fall back to. Anything already saved in the brief wins (existing || order).
update hunter_settings
set brief = jsonb_build_object('senderName','John Albano','senderCompany','OmniGrid Digital','senderSite','omnigriddigital.ca','senderCity','Toronto')
            || coalesce(brief, '{}'::jsonb)
where id = 'default';
insert into hunter_settings (id, owner_id, brief)
select 'default', w.owner_id, jsonb_build_object('senderName','John Albano','senderCompany','OmniGrid Digital','senderSite','omnigriddigital.ca','senderCity','Toronto')
from workspace_settings w
where not exists (select 1 from hunter_settings h where h.owner_id = w.owner_id and h.id = 'default');
