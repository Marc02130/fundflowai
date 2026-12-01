#!/usr/bin/env python3
"""Authorization tests for grant application data.

These tests fail while applicant rows, shared catalog rows, and storage
objects are reachable by the Data API roles. They pass once those roles
are limited to the rows they own.

Run (PostgreSQL 15, as the database superuser so the harness can create
the database and apply migrations):

    sudo -u postgres python3 tests/test_grant_application_rls.py

The harness reproduces the Supabase session setup those requests use:
default grants from supabase/postgres 15.8.1.048 init scripts (applied as
the migration role, matching migrations/db/migrate.sh), auth.uid() from
GoTrue v2.169.0, PostgREST v12.2.3 set_config of role and
request.jwt.claims, and storage-api v1.17.1 setScope plus the list and
download queries. pg_net and pg_cron are not installed here; migration
0005 still runs, with SQL stand-ins for those two extensions only.
"""

import json
import os
import pathlib
import subprocess
import unittest
import uuid

import psycopg2
from psycopg2.extensions import ISOLATION_LEVEL_AUTOCOMMIT


ROOT = pathlib.Path(__file__).resolve().parents[1]
MIGRATIONS = ROOT / "supabase" / "migrations"
DB_NAME = "fundflow_rls_test"
MARKER = "victim-only-grant-material"
ATTACKER_MARKER = "attacker-should-not-land"

# GoTrue v2.169.0 migrations/20220224000811_update_auth_functions.up.sql
# with the auth schema substituted for the template namespace.
AUTH_UID_SQL = """
create or replace function auth.uid()
returns uuid
language sql stable
as $$
  select
  coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
  )::uuid
$$;

create or replace function auth.role()
returns text
language sql stable
as $$
  select
  coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role')
  )::text
$$;

create or replace function auth.email()
returns text
language sql stable
as $$
  select
  coalesce(
    nullif(current_setting('request.jwt.claim.email', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'email')
  )::text
$$;
"""

# supabase/postgres 15.8.1.048 migrations/db/init-scripts, run as the same
# role that later applies project migrations (migrate.sh runs init scripts
# as postgres). Default privileges therefore attach to that role.
PLATFORM_SQL = """
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit bypassrls;
  end if;
end
$$;

grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;

create schema if not exists extensions;
create extension if not exists "uuid-ossp" with schema extensions;
create extension if not exists pgcrypto with schema extensions;
create extension if not exists vector;

create schema if not exists auth;
create table auth.users (
  id uuid primary key,
  email varchar(255) unique,
  raw_user_meta_data jsonb,
  raw_app_meta_data jsonb,
  created_at timestamptz default now()
);
grant usage on schema auth to anon, authenticated, service_role;

create schema if not exists storage authorization current_user;
grant usage on schema storage to anon, authenticated, service_role;
alter default privileges in schema storage grant all on tables to anon, authenticated, service_role;
alter default privileges in schema storage grant all on functions to anon, authenticated, service_role;
alter default privileges in schema storage grant all on sequences to anon, authenticated, service_role;

create table storage.buckets (
  id text primary key,
  name text not null,
  owner uuid references auth.users (id),
  public boolean default false,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

create table storage.objects (
  id uuid primary key default extensions.uuid_generate_v4(),
  bucket_id text references storage.buckets (id),
  name text,
  owner uuid references auth.users (id),
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  last_accessed_at timestamptz default now(),
  metadata jsonb
);
create unique index bucketid_objname on storage.objects (bucket_id, name);

alter table storage.objects
  add column if not exists path_tokens text[]
  generated always as (string_to_array(name, '/')) stored;

alter table storage.objects enable row level security;
"""

# storage-api v1.17.1 migrations/tenant/0023-optimize-search-function.sql
# This is the function POST /object/list/:bucketName calls through searchObjects.
STORAGE_SEARCH_SQL = r"""
create or replace function storage.search (
  prefix text,
  bucketname text,
  limits int default 100,
  levels int default 1,
  offsets int default 0,
  search text default '',
  sortcolumn text default 'name',
  sortorder text default 'asc'
) returns table (
    name text,
    id uuid,
    updated_at timestamptz,
    created_at timestamptz,
    last_accessed_at timestamptz,
    metadata jsonb
  )
as $$
declare
  v_order_by text;
  v_sort_order text;
begin
  case
    when sortcolumn = 'name' then
      v_order_by = 'name';
    when sortcolumn = 'updated_at' then
      v_order_by = 'updated_at';
    when sortcolumn = 'created_at' then
      v_order_by = 'created_at';
    when sortcolumn = 'last_accessed_at' then
      v_order_by = 'last_accessed_at';
    else
      v_order_by = 'name';
  end case;

  case
    when sortorder = 'asc' then
      v_sort_order = 'asc';
    when sortorder = 'desc' then
      v_sort_order = 'desc';
    else
      v_sort_order = 'asc';
  end case;

  v_order_by = v_order_by || ' ' || v_sort_order;

  return query execute
    'with folders as (
       select path_tokens[$1] as folder
       from storage.objects
         where objects.name ilike $2 || $3 || ''%''
           and bucket_id = $4
           and array_length(objects.path_tokens, 1) <> $1
       group by folder
       order by folder ' || v_sort_order || '
     )
     (select folder as "name",
            null as id,
            null as updated_at,
            null as created_at,
            null as last_accessed_at,
            null as metadata from folders)
     union all
     (select path_tokens[$1] as "name",
            id,
            updated_at,
            created_at,
            last_accessed_at,
            metadata
     from storage.objects
     where objects.name ilike $2 || $3 || ''%''
       and bucket_id = $4
       and array_length(objects.path_tokens, 1) = $1
     order by ' || v_order_by || ')
     limit $5
     offset $6' using levels, prefix, search, bucketname, limits, offsets;
end;
$$ language plpgsql stable;
"""

# Stand-ins for extensions migration 0005 executes but this machine does not
# ship. The rest of that migration, including its policies, runs unchanged.
EXTENSION_STUBS = """
create schema if not exists net;
create table if not exists net._http_response (
  id bigint primary key,
  status_code integer,
  content_type text,
  content text,
  error_msg text,
  timed_out boolean
);
create or replace function net.http_post(
  url text,
  body jsonb default '{}'::jsonb,
  params jsonb default '{}'::jsonb,
  headers jsonb default '{}'::jsonb,
  timeout_milliseconds integer default 5000
) returns bigint
language sql
as $$ select 1::bigint $$;

create schema if not exists cron;
create or replace function cron.unschedule(job_name text) returns boolean
language sql as $$ select true $$;
create or replace function cron.schedule(job_name text, schedule text, command text)
returns bigint
language sql as $$ select 1::bigint $$;
"""


def connect(dbname):
    return psycopg2.connect(dbname=dbname, user="postgres", host="/var/run/postgresql")


def run_sql(dbname, sql, label):
    result = subprocess.run(
        ["psql", "-v", "ON_ERROR_STOP=1", "-q", "-d", dbname, "-f", "-"],
        input=sql,
        text=True,
        capture_output=True,
    )
    if result.returncode != 0:
        raise RuntimeError(f"{label} failed:\n{result.stderr}\n{result.stdout}")


def run_file(dbname, path):
    sql = path.read_text()
    if path.name.startswith("0005_"):
        sql = sql.replace(
            'CREATE EXTENSION IF NOT EXISTS "pg_cron";\n'
            'CREATE EXTENSION IF NOT EXISTS "pg_net" WITH SCHEMA "net";',
            EXTENSION_STUBS,
        )
    run_sql(dbname, sql, path.name)


class GrantApplicationAccessTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        admin = connect("postgres")
        admin.set_isolation_level(ISOLATION_LEVEL_AUTOCOMMIT)
        with admin.cursor() as cur:
            cur.execute(
                "select pg_terminate_backend(pid) from pg_stat_activity where datname = %s",
                (DB_NAME,),
            )
            cur.execute(f'drop database if exists "{DB_NAME}"')
            cur.execute(f'create database "{DB_NAME}"')
        admin.close()

        run_sql(DB_NAME, PLATFORM_SQL, "platform prelude")
        run_sql(DB_NAME, AUTH_UID_SQL, "auth.uid")
        run_sql(DB_NAME, STORAGE_SEARCH_SQL, "storage.search")

        for path in sorted(MIGRATIONS.glob("*.sql")):
            try:
                run_file(DB_NAME, path)
            except RuntimeError as exc:
                # 0005 already adds extracted_text. 0006 adds it again, so a
                # clean apply stops there. The column from 0005 is the one
                # the read tests use; later migrations still have to run.
                if (
                    path.name == "0006_add_extracted_text.sql"
                    and "already exists" in str(exc)
                ):
                    continue
                raise

        cls.conn = connect(DB_NAME)
        cls.conn.autocommit = False
        cls.ids = {}
        cls._seed()
        cls._assert_api_grants()

    @classmethod
    def tearDownClass(cls):
        cls.conn.close()
        admin = connect("postgres")
        admin.set_isolation_level(ISOLATION_LEVEL_AUTOCOMMIT)
        with admin.cursor() as cur:
            cur.execute(
                "select pg_terminate_backend(pid) from pg_stat_activity where datname = %s and pid <> pg_backend_pid()",
                (DB_NAME,),
            )
            cur.execute(f'drop database if exists "{DB_NAME}"')
        admin.close()

    @classmethod
    def _seed(cls):
        victim = str(uuid.uuid4())
        attacker = str(uuid.uuid4())
        org = str(uuid.uuid4())
        grant = str(uuid.uuid4())
        opportunity = str(uuid.uuid4())
        application = str(uuid.uuid4())
        section_template = str(uuid.uuid4())
        section = str(uuid.uuid4())
        document = str(uuid.uuid4())
        section_document = str(uuid.uuid4())
        field = str(uuid.uuid4())
        prompt = str(uuid.uuid4())
        grant_type = str(uuid.uuid4())
        requirement = str(uuid.uuid4())
        org_requirement = str(uuid.uuid4())
        object_name = f"{application}/proposal.pdf"
        cls.ids = {
            "victim": victim,
            "attacker": attacker,
            "org": org,
            "grant": grant,
            "opportunity": opportunity,
            "application": application,
            "section_template": section_template,
            "section": section,
            "document": document,
            "section_document": section_document,
            "field": field,
            "prompt": prompt,
            "grant_type": grant_type,
            "requirement": requirement,
            "org_requirement": org_requirement,
            "object_name": object_name,
        }
        with cls.conn.cursor() as cur:
            cur.execute("alter table auth.users disable trigger on_auth_user_created")
            cur.execute(
                "insert into auth.users (id, email) values (%s, %s), (%s, %s)",
                (victim, "victim@example.test", attacker, "attacker@example.test"),
            )
            cur.execute("alter table auth.users enable trigger on_auth_user_created")
            cur.execute(
                """
                insert into public.user_profiles (id, first_name, last_name)
                values (%s, 'Victim', 'Applicant'), (%s, 'Attacker', 'Applicant')
                """,
                (victim, attacker),
            )
            cur.execute(
                "insert into public.organizations (id, name, description) values (%s, %s, %s)",
                (org, "Victim Org", MARKER),
            )
            cur.execute(
                "insert into public.grants (id, organization_id, name, description) values (%s, %s, %s, %s)",
                (grant, org, "Victim Grant", MARKER),
            )
            cur.execute(
                """
                insert into public.grant_opportunities (
                  id, announcement_number, title, release_date, open_date, expiration_date, grant_id
                ) values (%s, %s, %s, '2026-01-01', '2026-01-01', '2026-12-31', %s)
                """,
                (opportunity, "VICTIM-ANN-1", MARKER, grant),
            )
            cur.execute(
                """
                insert into public.grant_applications (
                  id, user_id, title, description, amount_requested, deep_research_prompt, grant_opportunity_id
                ) values (%s, %s, %s, %s, 250000, %s, %s)
                """,
                (application, victim, MARKER, MARKER, MARKER, opportunity),
            )
            cur.execute(
                """
                insert into public.grant_type (id, name, description, organization_id)
                values (%s, %s, %s, %s)
                """,
                (grant_type, MARKER, MARKER, org),
            )
            cur.execute(
                """
                insert into public.grant_sections (
                  id, organization_id, name, ai_generator_prompt, output_type
                ) values (%s, %s, %s, %s, 'text')
                """,
                (section_template, org, "Narrative", MARKER),
            )
            cur.execute(
                """
                insert into public.grant_type_required_sections (grant_type_id, grant_section_id)
                values (%s, %s)
                """,
                (grant_type, section_template),
            )
            cur.execute(
                """
                insert into public.grant_requirements (requirement, url, grant_id)
                values (%s, 'https://example.test/req', %s)
                """,
                (MARKER, grant),
            )
            cur.execute(
                """
                insert into public.organization_grant_requirements (requirement, url, organization_id)
                values (%s, 'https://example.test/org-req', %s)
                """,
                (MARKER, org),
            )
            cur.execute(
                """
                insert into public.grant_application_section (
                  id, grant_application_id, grant_section_id, flow_order
                ) values (%s, %s, %s, 1)
                """,
                (section, application, section_template),
            )
            cur.execute(
                """
                insert into public.grant_application_documents (
                  id, grant_application_id, file_name, file_type, file_path, extracted_text
                ) values (%s, %s, 'proposal.pdf', 'pdf', %s, %s)
                """,
                (document, application, object_name, MARKER),
            )
            cur.execute(
                """
                insert into public.grant_application_section_documents (
                  id, grant_application_section_id, file_name, file_type, file_path, extracted_text
                ) values (%s, %s, 'section.pdf', 'pdf', %s, %s)
                """,
                (section_document, section, f"{application}/section.pdf", MARKER),
            )
            cur.execute(
                """
                insert into public.grant_application_section_fields (
                  id, grant_application_section_id, ai_output, user_instructions
                ) values (%s, %s, %s, %s)
                """,
                (field, section, MARKER, MARKER),
            )
            cur.execute(
                """
                insert into public.user_ai_prompts (id, user_id, name, prompt_text)
                values (%s, %s, 'custom', %s)
                """,
                (prompt, victim, MARKER),
            )
            zero = "[" + ",".join(["0"] * 1536) + "]"
            cur.execute(
                """
                insert into public.grant_application_document_vectors (document_id, vector, chunk_text)
                values (%s, %s::vector, %s)
                """,
                (document, zero, MARKER),
            )
            cur.execute(
                """
                insert into public.grant_application_section_document_vectors (document_id, vector, chunk_text)
                values (%s, %s::vector, %s)
                """,
                (section_document, zero, MARKER),
            )
            cur.execute(
                """
                insert into public.grant_application_deep_research (grant_application_id, content)
                values (%s, %s)
                """,
                (application, MARKER),
            )
            cur.execute(
                """
                insert into public.document_processing_queue (document_id, document_type, status)
                values (%s, 'application', 'completed')
                """,
                (document,),
            )
            cur.execute(
                """
                insert into public.processing_logs (document_id, document_type, event)
                values (%s, 'application', %s)
                """,
                (document, MARKER),
            )
            cur.execute(
                "insert into storage.buckets (id, name, owner) values ('grant-attachments', 'grant-attachments', %s)",
                (victim,),
            )
            cur.execute(
                """
                insert into storage.objects (bucket_id, name, owner, metadata)
                values ('grant-attachments', %s, %s, %s::jsonb)
                """,
                (object_name, victim, json.dumps({"marker": MARKER})),
            )
        cls.conn.commit()

    @classmethod
    def _assert_api_grants(cls):
        with cls.conn.cursor() as cur:
            cur.execute(
                """
                select has_table_privilege('authenticated', 'public.grant_applications', 'select')
                   and has_table_privilege('anon', 'public.grant_applications', 'select')
                   and has_table_privilege('authenticated', 'public.grant_applications', 'update')
                   and has_table_privilege('anon', 'public.grant_applications', 'delete')
                """
            )
            granted = cur.fetchone()[0]
        cls.conn.rollback()
        if not granted:
            raise RuntimeError(
                "harness did not reproduce Data API grants on grant_applications"
            )

    def _begin_as(self, role, subject, storage=False):
        self.conn.rollback()
        cur = self.conn.cursor()
        claims = json.dumps({"role": role, "sub": subject})
        if storage:
            # storage-api v1.17.1 TenantConnection.setScope
            cur.execute(
                """
                select
                  set_config('role', %s, true),
                  set_config('request.jwt.claim.role', %s, true),
                  set_config('request.jwt.claim.sub', %s, true),
                  set_config('request.jwt.claims', %s, true),
                  set_config('request.method', 'POST', true),
                  set_config('request.path', '/object/list/grant-attachments', true),
                  set_config('storage.operation', 'list', true)
                """,
                (role, role, subject, claims),
            )
        else:
            # PostgREST v12.2.3 Query.hs setPgLocals: role and request.jwt.claims.
            cur.execute(
                """
                select set_config('role', %s, true),
                       set_config('request.jwt.claims', %s, true)
                """,
                (role, claims),
            )
        return cur

    def _fetch(self, cur, sql, params=None):
        try:
            cur.execute(sql, params)
            return cur.fetchall()
        except psycopg2.Error:
            self.conn.rollback()
            return []

    def _write(self, cur, sql, params=None):
        try:
            cur.execute(sql, params)
            return cur.rowcount
        except psycopg2.Error:
            self.conn.rollback()
            return 0

    def test_anon_cannot_read_applicant_rows(self):
        cur = self._begin_as("anon", "")
        rows = self._fetch(
            cur,
            "select title, description, amount_requested, deep_research_prompt from public.grant_applications",
        )
        self.assertEqual(rows, [])
        rows = self._fetch(
            cur,
            "select extracted_text from public.grant_application_documents",
        )
        self.assertEqual(rows, [])
        rows = self._fetch(
            cur,
            "select ai_output, user_instructions from public.grant_application_section_fields",
        )
        self.assertEqual(rows, [])
        rows = self._fetch(cur, "select prompt_text from public.user_ai_prompts")
        self.assertEqual(rows, [])
        rows = self._fetch(
            cur,
            "select extracted_text from public.grant_application_section_documents",
        )
        self.assertEqual(rows, [])

    def test_authenticated_client_query_cannot_read_other_application(self):
        # app/routes/dashboard.applications.$id.tsx fetches by id only.
        cur = self._begin_as("authenticated", self.ids["attacker"])
        rows = self._fetch(
            cur,
            """
            select id, title, description, amount_requested, deep_research_prompt
            from public.grant_applications
            where id = %s
            """,
            (self.ids["application"],),
        )
        self.assertEqual(rows, [])
        rows = self._fetch(
            cur,
            """
            select extracted_text from public.grant_application_documents
            where grant_application_id = %s
            """,
            (self.ids["application"],),
        )
        self.assertEqual(rows, [])
        rows = self._fetch(
            cur,
            """
            select id from public.grant_application_section
            where grant_application_id = %s
            """,
            (self.ids["application"],),
        )
        self.assertEqual(rows, [])
        rows = self._fetch(
            cur,
            "select ai_output from public.grant_application_section_fields where id = %s",
            (self.ids["field"],),
        )
        self.assertEqual(rows, [])
        rows = self._fetch(
            cur,
            "select prompt_text from public.user_ai_prompts where user_id = %s",
            (self.ids["victim"],),
        )
        self.assertEqual(rows, [])

    def test_authenticated_cannot_write_or_delete_other_applicant_rows(self):
        app_id = self.ids["application"]
        cur = self._begin_as("authenticated", self.ids["attacker"])
        updated = self._write(
            cur,
            "update public.grant_applications set amount_requested = 1, description = %s where id = %s",
            (ATTACKER_MARKER, app_id),
        )
        self.assertEqual(updated, 0)
        cur = self._begin_as("authenticated", self.ids["attacker"])
        deleted = self._write(
            cur,
            "delete from public.grant_applications where id = %s",
            (app_id,),
        )
        self.assertEqual(deleted, 0)
        cur = self._begin_as("authenticated", self.ids["attacker"])
        inserted = self._write(
            cur,
            """
            insert into public.grant_applications (
              user_id, title, description, grant_opportunity_id
            ) values (%s, %s, %s, %s)
            """,
            (self.ids["victim"], ATTACKER_MARKER, ATTACKER_MARKER, self.ids["opportunity"]),
        )
        self.assertEqual(inserted, 0)
        cur = self._begin_as("authenticated", self.ids["attacker"])
        self.assertEqual(
            self._write(
                cur,
                "update public.grant_application_documents set extracted_text = %s where id = %s",
                (ATTACKER_MARKER, self.ids["document"]),
            ),
            0,
        )
        cur = self._begin_as("authenticated", self.ids["attacker"])
        self.assertEqual(
            self._write(
                cur,
                "delete from public.grant_application_section_fields where id = %s",
                (self.ids["field"],),
            ),
            0,
        )
        cur = self._begin_as("authenticated", self.ids["attacker"])
        self.assertEqual(
            self._write(
                cur,
                "update public.user_ai_prompts set prompt_text = %s where id = %s",
                (ATTACKER_MARKER, self.ids["prompt"]),
            ),
            0,
        )
        self.conn.rollback()
        with self.conn.cursor() as cur:
            cur.execute(
                "select description, amount_requested, user_id from public.grant_applications where id = %s",
                (app_id,),
            )
            description, amount, owner = cur.fetchone()
            cur.execute(
                "select extracted_text from public.grant_application_documents where id = %s",
                (self.ids["document"],),
            )
            extracted = cur.fetchone()[0]
            cur.execute(
                "select count(*) from public.grant_application_section_fields where id = %s",
                (self.ids["field"],),
            )
            field_count = cur.fetchone()[0]
        self.assertEqual(description, MARKER)
        self.assertEqual(amount, 250000)
        self.assertEqual(str(owner), self.ids["victim"])
        self.assertEqual(extracted, MARKER)
        self.assertEqual(field_count, 1)

    def test_anon_cannot_rewrite_applicant_or_catalog_rows(self):
        cur = self._begin_as("anon", "")
        self.assertEqual(
            self._write(
                cur,
                "update public.grant_applications set user_id = %s where id = %s",
                (self.ids["attacker"], self.ids["application"]),
            ),
            0,
        )
        cur = self._begin_as("anon", "")
        self.assertEqual(
            self._write(
                cur,
                "update public.organizations set name = %s where id = %s",
                (ATTACKER_MARKER, self.ids["org"]),
            ),
            0,
        )
        cur = self._begin_as("anon", "")
        self.assertEqual(
            self._write(
                cur,
                "update public.grant_sections set ai_generator_prompt = %s where id = %s",
                (ATTACKER_MARKER, self.ids["section_template"]),
            ),
            0,
        )
        cur = self._begin_as("anon", "")
        self.assertEqual(
            self._write(
                cur,
                "delete from public.grants where id = %s",
                (self.ids["grant"],),
            ),
            0,
        )
        cur = self._begin_as("anon", "")
        self.assertEqual(
            self._write(
                cur,
                "update public.grant_opportunities set title = %s where id = %s",
                (ATTACKER_MARKER, self.ids["opportunity"]),
            ),
            0,
        )
        cur = self._begin_as("anon", "")
        self.assertEqual(
            self._write(
                cur,
                "delete from public.grant_type_required_sections where grant_type_id = %s",
                (self.ids["grant_type"],),
            ),
            0,
        )
        self.conn.rollback()
        with self.conn.cursor() as cur:
            cur.execute("select name from public.organizations where id = %s", (self.ids["org"],))
            self.assertEqual(cur.fetchone()[0], "Victim Org")
            cur.execute(
                "select ai_generator_prompt from public.grant_sections where id = %s",
                (self.ids["section_template"],),
            )
            self.assertEqual(cur.fetchone()[0], MARKER)
            cur.execute("select user_id from public.grant_applications where id = %s", (self.ids["application"],))
            self.assertEqual(str(cur.fetchone()[0]), self.ids["victim"])

    def test_taking_application_owner_does_not_unlock_files_or_derived_rows(self):
        attacker = self.ids["attacker"]
        application = self.ids["application"]
        object_name = self.ids["object_name"]

        cur = self._begin_as("authenticated", attacker, storage=True)
        listed = self._fetch(
            cur,
            "select name, id::text from storage.search(%s, 'grant-attachments', 100, 1, 0, '', 'name', 'asc')",
            (application,),
        )
        visible_names = [row[0] for row in listed if row[0]]
        self.assertNotIn("proposal.pdf", visible_names)
        self.assertNotIn(object_name, visible_names)
        found = self._fetch(
            cur,
            """
            select id, name from storage.objects
            where bucket_id = 'grant-attachments' and name = %s
            """,
            (object_name,),
        )
        self.assertEqual(found, [])
        removed = self._write(
            cur,
            """
            delete from storage.objects
            where bucket_id = 'grant-attachments' and name = %s
            """,
            (object_name,),
        )
        self.assertEqual(removed, 0)

        cur = self._begin_as("authenticated", attacker)
        research = self._fetch(
            cur,
            "select content from public.grant_application_deep_research where grant_application_id = %s",
            (application,),
        )
        self.assertEqual(research, [])
        vectors = self._fetch(
            cur,
            """
            select v.id
            from public.grant_application_document_vectors v
            join public.grant_application_documents d on d.id = v.document_id
            where d.grant_application_id = %s
            """,
            (application,),
        )
        self.assertEqual(vectors, [])
        queue = self._fetch(
            cur,
            "select id from public.document_processing_queue where document_id = %s",
            (self.ids["document"],),
        )
        self.assertEqual(queue, [])
        logs = self._fetch(
            cur,
            "select event from public.processing_logs where document_id = %s",
            (self.ids["document"],),
        )
        self.assertEqual(logs, [])

        # One transaction: PostgREST updates user_id, then storage-api setScope
        # reads the object. The storage policy evaluates grant_applications
        # again at read time, so a fix that only checks the old owner and then
        # trusts the column still fails this test.
        self.conn.rollback()
        cur = self.conn.cursor()
        claims = json.dumps({"role": "authenticated", "sub": attacker})
        cur.execute(
            """
            select set_config('role', 'authenticated', true),
                   set_config('request.jwt.claims', %s, true)
            """,
            (claims,),
        )
        try:
            cur.execute(
                "update public.grant_applications set user_id = %s where id = %s",
                (attacker, application),
            )
            changed = cur.rowcount
        except psycopg2.Error:
            self.conn.rollback()
            changed = 0
            names = []
            owner = self.ids["victim"]
            still_stored = None
        else:
            cur.execute(
                """
                select set_config('role', 'authenticated', true),
                       set_config('request.jwt.claim.sub', %s, true),
                       set_config('request.jwt.claims', %s, true),
                       set_config('request.method', 'GET', true),
                       set_config('request.path', '/object/grant-attachments', true)
                """,
                (attacker, claims),
            )
            cur.execute(
                """
                select name from storage.objects
                where bucket_id = 'grant-attachments' and name = %s
                """,
                (object_name,),
            )
            names = [row[0] for row in cur.fetchall()]
            cur.execute("reset role")
            cur.execute(
                "select user_id::text from public.grant_applications where id = %s",
                (application,),
            )
            owner = cur.fetchone()[0]
            cur.execute(
                """
                select count(*) from storage.objects
                where bucket_id = 'grant-attachments' and name = %s
                """,
                (object_name,),
            )
            still_stored = cur.fetchone()[0]
            self.conn.rollback()

        self.assertEqual(names, [])
        self.assertEqual(changed, 0)
        self.assertEqual(owner, self.ids["victim"])
        if still_stored is not None:
            self.assertEqual(still_stored, 1)
        with self.conn.cursor() as check:
            check.execute(
                """
                select count(*) from storage.objects
                where bucket_id = 'grant-attachments' and name = %s
                """,
                (object_name,),
            )
            self.assertEqual(check.fetchone()[0], 1)
            check.execute(
                "select user_id::text from public.grant_applications where id = %s",
                (application,),
            )
            self.assertEqual(check.fetchone()[0], self.ids["victim"])


if __name__ == "__main__":
    import sys

    if os.environ.get("USER") != "postgres":
        os.execvp(
            "sudo",
            [
                "sudo",
                "-u",
                "postgres",
                "python3",
                str(pathlib.Path(__file__).resolve()),
                *sys.argv[1:],
            ],
        )
    unittest.main()
