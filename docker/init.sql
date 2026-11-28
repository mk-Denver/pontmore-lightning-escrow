-- ============================================================================
-- docker/init.sql — Local Postgres initialization for Docker testing
--
-- This runs on first container start. It creates the application schema,
-- applies schema.sql, and grants the service_role the permissions that
-- Supabase JS client expects (the anon role is not used locally; the
-- service_role key bypasses RLS in Supabase, and PostgREST maps it to
-- the `service_role` database role).
-- ============================================================================

-- Create the roles that PostgREST / Supabase JS expects.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'postgrest_admin') then
    create role postgrest_admin;
  end if;
exception when others then
  null;
end $$;

-- pgcrypto provides gen_random_uuid() used by schema.sql.
create extension if not exists pgcrypto;

-- Grant schema usage to the roles PostgREST will use.
grant usage on schema public to anon, authenticated, service_role;

-- Run the full application schema. \i resolves relative to the Docker
-- entrypoint init directory (docker-entrypoint-initdb.d).
\i /docker-entrypoint-initdb.d/schema.sql

-- Grant full access to the service_role (Supabase service role key
-- bypasses RLS; PostgREST authenticates as service_role).
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
grant execute on all functions in schema public to service_role;

-- Allow anon to read (health checks, descriptor serving).
grant select on public.escrow_instances to anon;
