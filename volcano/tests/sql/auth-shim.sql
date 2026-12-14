-- Test-only stand-in for the auth helpers Volcano installs in every project DB.
CREATE SCHEMA IF NOT EXISTS auth;
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('request.jwt_sub', true), '')::uuid $$;
CREATE ROLE app_user NOLOGIN;
GRANT USAGE ON SCHEMA auth TO app_user;
