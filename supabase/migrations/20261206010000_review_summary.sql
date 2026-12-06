-- Cached Claude summary of a lead's real Google reviews: {themes:[{text,sentiment,supportingQuote}],
-- summary, reviewsUsed, model, sig, at}. NULL = not generated yet. Written by the app (owner-scoped
-- by the existing leads policies); regenerated when the stored reviews change.
alter table leads add column if not exists review_summary jsonb;
