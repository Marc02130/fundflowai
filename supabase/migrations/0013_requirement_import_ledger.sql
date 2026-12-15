-- One row per requirement URL imported into a grant application.
--
-- vectorize-grant-requirements claims a URL here before it stores the file or
-- queues extraction, so a URL is imported at most once per application. Rows
-- have no foreign key and owners get no UPDATE or DELETE policy, so deleting
-- a document or an application does not free the slot or the daily allowance.

CREATE TABLE IF NOT EXISTS public.grant_application_requirement_imports (
  grant_application_id uuid NOT NULL,
  source_url text NOT NULL,
  user_id uuid NOT NULL DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT grant_application_requirement_imports_pkey
    PRIMARY KEY (grant_application_id, source_url)
);

CREATE INDEX IF NOT EXISTS idx_requirement_imports_user_created
  ON public.grant_application_requirement_imports (user_id, created_at);

ALTER TABLE public.grant_application_requirement_imports ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users read requirement imports of their own applications"
  ON public.grant_application_requirement_imports
  FOR SELECT
  TO authenticated
  USING (user_id = auth.uid());

CREATE POLICY "Users record requirement imports for their own applications"
  ON public.grant_application_requirement_imports
  FOR INSERT
  TO authenticated
  WITH CHECK (
    user_id = auth.uid()
    AND EXISTS (
      SELECT 1 FROM public.grant_applications ga
      WHERE ga.id = grant_application_requirement_imports.grant_application_id
        AND ga.user_id = auth.uid()
    )
  );

-- Caps how many requirement files one user can import per day, across all of
-- their applications. The advisory lock serialises concurrent claims by the
-- same user so the count cannot be raced past the limit.
CREATE OR REPLACE FUNCTION public.enforce_requirement_import_quota()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  daily_limit constant integer := 50;
  recent integer;
BEGIN
  NEW.created_at := now();

  PERFORM pg_advisory_xact_lock(
    hashtext('requirement_import_quota'),
    hashtext(NEW.user_id::text)
  );

  SELECT count(*) INTO recent
  FROM public.grant_application_requirement_imports
  WHERE user_id = NEW.user_id
    AND created_at > now() - interval '1 day';

  IF recent >= daily_limit THEN
    RAISE EXCEPTION 'requirement import limit reached'
      USING ERRCODE = 'P0429';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS enforce_requirement_import_quota
  ON public.grant_application_requirement_imports;

CREATE TRIGGER enforce_requirement_import_quota
  BEFORE INSERT ON public.grant_application_requirement_imports
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_requirement_import_quota();
