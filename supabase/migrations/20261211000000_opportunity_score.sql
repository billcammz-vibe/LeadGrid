-- Phase 2: a unified opportunity score, alongside (never replacing) the existing `score` column.
-- `score` keeps its original meaning and formula exactly as before — Finder's gap-severity x
-- demand-signal heuristic for Finder leads, the averaged-judge-score heuristic for Hunter leads —
-- and every existing sort/filter/assistant query that reads `score` keeps working unchanged.
--
-- `opportunity_score` (0-100) and `opportunity_breakdown` (its five-dimension explanation) are the
-- new unified number: computed client-side (preliminary) for Finder leads and server-side
-- (server/opportunityScore.js, server/hunter.js's 'score' stage) for Hunter leads. Both are NULL
-- for every row that existed before this migration and for any row not yet re-saved through the
-- new code path — nothing here fabricates a score for a lead that was never scored this way.
alter table leads add column if not exists opportunity_score int;
alter table leads add column if not exists opportunity_breakdown jsonb;
alter table leads add column if not exists opportunity_score_version int;

-- No RLS change needed: leads' existing owner-scoped policies (20261206000000_owner_scoped_rls.sql)
-- apply per row, not per column, so these new columns are already protected by them.
