-- Cap the grant application description.
--
-- Owners can write description through the Data API, and grant setup, drafting,
-- and research copy it into OpenAI assistant instructions and prompts that run
-- on the shared OpenAI key. Keep the limit equal to MAX_GRANT_DESCRIPTION_LENGTH
-- in supabase/functions/shared/openai_assistant.ts.
--
-- NOT VALID so existing rows do not block the migration; every insert and
-- update is still checked, and the edge functions refuse stored values that
-- exceed the limit.
ALTER TABLE public.grant_applications
ADD CONSTRAINT grant_applications_description_length
CHECK (char_length(description) <= 10000) NOT VALID;
