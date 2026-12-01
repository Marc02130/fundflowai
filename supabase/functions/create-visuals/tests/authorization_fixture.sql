-- Reproduces the privileges and storage policies the create-visuals attack depends on.
-- Role attributes and default grants: supabase/postgres 15.20.0.006
--   migrations/db/init-scripts/00000000000000-initial-schema.sql
-- auth.uid(): migrations/db/init-scripts/00000000000001-auth-schema.sql
-- storage.objects grants: supabase/storage v1.98.7 migrations/tenant/0046-buckets-objects-grants.sql
-- buckets.public default: supabase/storage v1.98.7 migrations/tenant/0008-add-public-to-buckets.sql
-- Product policies: supabase/migrations/0003_grant_type_required_sections.sql

DROP SCHEMA IF EXISTS public CASCADE;
DROP SCHEMA IF EXISTS storage CASCADE;
DROP SCHEMA IF EXISTS auth CASCADE;

CREATE SCHEMA auth;
CREATE TABLE auth.users (
  id uuid PRIMARY KEY
);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE
AS $$
  SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;

CREATE SCHEMA public;
GRANT USAGE ON SCHEMA public TO postgres, anon, authenticated, service_role;
GRANT ALL ON SCHEMA public TO postgres;

ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT ALL ON TABLES TO postgres, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT ALL ON SEQUENCES TO postgres, anon, authenticated, service_role;

\ir ../../../migrations/0001_initial_schema.sql

CREATE SCHEMA storage;
CREATE TABLE storage.buckets (
  id text PRIMARY KEY,
  name text NOT NULL,
  public boolean DEFAULT false
);
CREATE TABLE storage.objects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket_id text REFERENCES storage.buckets (id),
  name text
);
GRANT USAGE ON SCHEMA storage TO postgres, anon, authenticated, service_role;
GRANT ALL ON storage.buckets, storage.objects TO service_role, authenticated, anon;

\ir ../../../migrations/0003_grant_type_required_sections.sql

INSERT INTO storage.buckets (id, name)
VALUES ('grant-attachments', 'grant-attachments');

-- Fixed ids so the handler test can refer to the same rows.
INSERT INTO auth.users (id) VALUES
  ('11111111-1111-4111-8111-111111111111'),
  ('22222222-2222-4222-8222-222222222222');

INSERT INTO public.organizations (id, name) VALUES
  ('10000000-0000-4000-8000-000000000001', 'Test Org');

INSERT INTO public.grants (id, organization_id, name) VALUES
  ('10000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', 'Test Grant');

INSERT INTO public.grant_opportunities (
  id, announcement_number, title, release_date, open_date, expiration_date, grant_id
) VALUES (
  '10000000-0000-4000-8000-000000000003',
  'TEST-1',
  'Test Opportunity',
  DATE '2026-01-01',
  DATE '2026-01-01',
  DATE '2026-12-31',
  '10000000-0000-4000-8000-000000000002'
);

INSERT INTO public.grant_sections (id, name, output_type, ai_visualizations_prompt) VALUES
  (
    'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    'Figures',
    'text',
    'Generate a figure variation'
  );

INSERT INTO public.grant_applications (id, user_id, grant_opportunity_id, title) VALUES
  (
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    '11111111-1111-4111-8111-111111111111',
    '10000000-0000-4000-8000-000000000003',
    'Attacker application'
  ),
  (
    'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    '22222222-2222-4222-8222-222222222222',
    '10000000-0000-4000-8000-000000000003',
    'Victim application'
  );

INSERT INTO public.grant_application_section (id, grant_application_id, grant_section_id) VALUES
  (
    'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  ),
  (
    'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  );

INSERT INTO public.grant_application_section_documents (
  id, grant_application_section_id, file_name, file_type, file_path
) VALUES
  (
    'd1000000-0000-4000-8000-000000000001',
    'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    'photo.png',
    'png',
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/photo.png'
  ),
  (
    'e1000000-0000-4000-8000-000000000001',
    'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    'secret.png',
    'png',
    'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/secret.png'
  );

INSERT INTO storage.objects (bucket_id, name) VALUES
  ('grant-attachments', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/photo.png'),
  ('grant-attachments', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/secret.png'),
  ('grant-attachments', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/other.png');
