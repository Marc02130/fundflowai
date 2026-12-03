-- Protect OpenAI Object IDs Migration
--
-- The assistant, thread, and vector store IDs on grant_applications are the
-- only record of objects allocated on the shared OpenAI project. Edge
-- functions running with the service role own them: create-grant-assistant
-- reuses a stored set and destroy-grant-assistants deletes it. Data API users
-- may not overwrite, clear, or forge these IDs, and may not delete an
-- application that still holds them, because the objects would then be left
-- allocated with nothing pointing at them.
-- User-scoped edge functions may still store the first openai_thread_id on an
-- application that has none.

-- Edge functions already use these columns; they predate the migration history.
ALTER TABLE public.grant_applications
  ADD COLUMN IF NOT EXISTS research_assistant_id TEXT,
  ADD COLUMN IF NOT EXISTS writing_assistant_id TEXT,
  ADD COLUMN IF NOT EXISTS review_assistant_id TEXT,
  ADD COLUMN IF NOT EXISTS openai_thread_id TEXT;

CREATE OR REPLACE FUNCTION public.protect_grant_application_openai_ids()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.research_assistant_id IS NOT NULL
      OR NEW.writing_assistant_id IS NOT NULL
      OR NEW.review_assistant_id IS NOT NULL
      OR NEW.openai_thread_id IS NOT NULL
      OR NEW.vector_store_id IS NOT NULL
      OR NEW.vector_store_expires_at IS NOT NULL THEN
      RAISE EXCEPTION 'grant application OpenAI ids are managed by the server'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF OLD.research_assistant_id IS NOT NULL
      OR OLD.writing_assistant_id IS NOT NULL
      OR OLD.review_assistant_id IS NOT NULL
      OR OLD.openai_thread_id IS NOT NULL
      OR OLD.vector_store_id IS NOT NULL THEN
      RAISE EXCEPTION 'release the grant application assistants before deleting it'
        USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  IF NEW.research_assistant_id IS DISTINCT FROM OLD.research_assistant_id
    OR NEW.writing_assistant_id IS DISTINCT FROM OLD.writing_assistant_id
    OR NEW.review_assistant_id IS DISTINCT FROM OLD.review_assistant_id
    OR NEW.vector_store_id IS DISTINCT FROM OLD.vector_store_id
    OR NEW.vector_store_expires_at IS DISTINCT FROM OLD.vector_store_expires_at
    OR (NEW.openai_thread_id IS DISTINCT FROM OLD.openai_thread_id
        AND (OLD.openai_thread_id IS NOT NULL OR NEW.openai_thread_id IS NULL)) THEN
    RAISE EXCEPTION 'grant application OpenAI ids are managed by the server'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS protect_grant_application_openai_ids ON public.grant_applications;
CREATE TRIGGER protect_grant_application_openai_ids
  BEFORE INSERT OR UPDATE OR DELETE ON public.grant_applications
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_grant_application_openai_ids();
