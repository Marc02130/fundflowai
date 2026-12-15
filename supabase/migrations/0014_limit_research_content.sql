-- Cap the size of saved research text. The research functions forward this
-- text to the shared OpenAI project, so an owner must not be able to store
-- arbitrarily large rows. Keep the limit in sync with MAX_RESEARCH_TEXT_BYTES
-- in supabase/functions/shared/research_limits.ts.
--
-- NOT VALID enforces the limit on every new insert and update without failing
-- the migration on rows that already exist; the functions still refuse to
-- forward any oversized existing row.
ALTER TABLE public.grant_application_deep_research
  ADD CONSTRAINT grant_application_deep_research_content_size
  CHECK (octet_length(content) <= 50000) NOT VALID;
