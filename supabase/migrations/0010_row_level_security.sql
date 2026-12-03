-- Row Level Security Migration
--
-- Restricts the tables created by the initial schema (and the grant type
-- junction table) to the rows each Data API role is entitled to:
--   * applicant data is limited to the user who owns the grant application
--   * shared catalog data is readable by signed-in users, writable by admins
--   * the anon role matches no policy, so it sees and changes nothing
-- Application id and owner are immutable, because storage, vector, and
-- deep-research policies identify the owner through grant_applications.user_id.

-- Admin check for catalog write policies. SECURITY DEFINER so it reads the
-- caller's profile regardless of the policies on user_profiles.
CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.user_profiles
    WHERE id = auth.uid()
      AND role = 'admin'
      AND deleted_at IS NULL
  );
$$;

REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated, service_role;

-- Enable and force RLS on every table in scope
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'organizations',
    'user_profiles',
    'grants',
    'organization_grant_requirements',
    'grant_type',
    'grant_sections',
    'grant_requirements',
    'grant_opportunities',
    'grant_type_required_sections',
    'grant_applications',
    'grant_application_documents',
    'grant_application_section',
    'grant_application_section_documents',
    'grant_application_section_fields',
    'user_ai_prompts'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
  END LOOP;
END
$$;

-- Applicant data: grant applications and everything hanging off them

CREATE POLICY "Users manage their own grant applications"
  ON public.grant_applications
  FOR ALL
  TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (user_id = auth.uid());

CREATE POLICY "Users manage documents of their own applications"
  ON public.grant_application_documents
  FOR ALL
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.grant_applications ga
      WHERE ga.id = grant_application_documents.grant_application_id
        AND ga.user_id = auth.uid()
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.grant_applications ga
      WHERE ga.id = grant_application_documents.grant_application_id
        AND ga.user_id = auth.uid()
    )
  );

CREATE POLICY "Users manage sections of their own applications"
  ON public.grant_application_section
  FOR ALL
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.grant_applications ga
      WHERE ga.id = grant_application_section.grant_application_id
        AND ga.user_id = auth.uid()
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.grant_applications ga
      WHERE ga.id = grant_application_section.grant_application_id
        AND ga.user_id = auth.uid()
    )
  );

CREATE POLICY "Users manage section documents of their own applications"
  ON public.grant_application_section_documents
  FOR ALL
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.grant_application_section s
      JOIN public.grant_applications ga ON ga.id = s.grant_application_id
      WHERE s.id = grant_application_section_documents.grant_application_section_id
        AND ga.user_id = auth.uid()
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.grant_application_section s
      JOIN public.grant_applications ga ON ga.id = s.grant_application_id
      WHERE s.id = grant_application_section_documents.grant_application_section_id
        AND ga.user_id = auth.uid()
    )
  );

CREATE POLICY "Users manage section fields of their own applications"
  ON public.grant_application_section_fields
  FOR ALL
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.grant_application_section s
      JOIN public.grant_applications ga ON ga.id = s.grant_application_id
      WHERE s.id = grant_application_section_fields.grant_application_section_id
        AND ga.user_id = auth.uid()
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.grant_application_section s
      JOIN public.grant_applications ga ON ga.id = s.grant_application_id
      WHERE s.id = grant_application_section_fields.grant_application_section_id
        AND ga.user_id = auth.uid()
    )
  );

CREATE POLICY "Users manage their own AI prompts"
  ON public.user_ai_prompts
  FOR ALL
  TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (user_id = auth.uid());

-- Application id and owner never change after creation. Storage policies use
-- the id as the folder name and user_id as the folder owner.
CREATE OR REPLACE FUNCTION public.prevent_grant_application_owner_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION 'grant application id and owner cannot be changed'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS prevent_grant_application_owner_change ON public.grant_applications;
CREATE TRIGGER prevent_grant_application_owner_change
  BEFORE UPDATE ON public.grant_applications
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_grant_application_owner_change();

-- User profiles: users already update their own row (0002). The role column
-- gates the admin policies below, so only admins may set it through the API.
CREATE OR REPLACE FUNCTION public.prevent_user_profile_role_escalation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user NOT IN ('anon', 'authenticated') OR public.is_admin() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.role IS DISTINCT FROM 'user' THEN
      RAISE EXCEPTION 'only admins can assign user roles' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.role IS DISTINCT FROM OLD.role THEN
    RAISE EXCEPTION 'only admins can change user roles' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS prevent_user_profile_role_escalation ON public.user_profiles;
CREATE TRIGGER prevent_user_profile_role_escalation
  BEFORE INSERT OR UPDATE ON public.user_profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_user_profile_role_escalation();

-- Shared catalog: readable by signed-in users, writable only by admins
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'organizations',
    'grants',
    'organization_grant_requirements',
    'grant_type',
    'grant_sections',
    'grant_requirements',
    'grant_opportunities',
    'grant_type_required_sections'
  ]
  LOOP
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (true)',
      'Signed-in users can read ' || t, t
    );
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR INSERT TO authenticated WITH CHECK (public.is_admin())',
      'Admins can insert ' || t, t
    );
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR UPDATE TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin())',
      'Admins can update ' || t, t
    );
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR DELETE TO authenticated USING (public.is_admin())',
      'Admins can delete ' || t, t
    );
  END LOOP;
END
$$;
