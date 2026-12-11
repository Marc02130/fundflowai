-- Assistant Run Lease Migration
--
-- Every assistant run is billed to the project's single OpenAI key. Edge
-- functions hold one lease per applicant while a run is active, written to all
-- of the applicant's grant_applications rows, so one applicant cannot stack
-- parallel runs. Only the service role may set or clear the lease; Data API
-- users could otherwise clear it and start runs in parallel again.

ALTER TABLE public.grant_applications
  ADD COLUMN IF NOT EXISTS assistant_run_lease TEXT,
  ADD COLUMN IF NOT EXISTS assistant_run_lease_expires_at TIMESTAMPTZ;

COMMENT ON COLUMN public.grant_applications.assistant_run_lease IS 'Token of the applicant''s active OpenAI assistant run; managed by edge functions';
COMMENT ON COLUMN public.grant_applications.assistant_run_lease_expires_at IS 'When an unreleased assistant run lease may be reclaimed';

CREATE OR REPLACE FUNCTION public.protect_grant_application_run_lease()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.assistant_run_lease IS NOT NULL OR NEW.assistant_run_lease_expires_at IS NOT NULL THEN
      RAISE EXCEPTION 'assistant run lease is managed by the server'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.assistant_run_lease IS DISTINCT FROM OLD.assistant_run_lease
    OR NEW.assistant_run_lease_expires_at IS DISTINCT FROM OLD.assistant_run_lease_expires_at THEN
    RAISE EXCEPTION 'assistant run lease is managed by the server'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS protect_grant_application_run_lease ON public.grant_applications;
CREATE TRIGGER protect_grant_application_run_lease
  BEFORE INSERT OR UPDATE ON public.grant_applications
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_grant_application_run_lease();
