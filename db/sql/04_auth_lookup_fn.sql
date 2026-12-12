-- Mirqah (مِرقاة) Phase 1 — Idempotent Auth Email Lookup Function (PostgreSQL 16+)
-- Allows mirqah_app to resolve a user row strictly by exact email during server-side login
-- without weakening FORCE RLS on the users table (mirqah_app still cannot scan users).
-- Execute as mirqah_migrator.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'users'
      AND policyname = 'users_migrator_auth_select'
  ) THEN
    CREATE POLICY users_migrator_auth_select ON users
      FOR SELECT TO mirqah_migrator
      USING (true);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION auth_find_user_by_email(p_email TEXT)
RETURNS TABLE (
  out_id               UUID,
  out_auth_provider    TEXT,
  out_auth_subject     TEXT,
  out_email            TEXT,
  out_password_hash    TEXT,
  out_display_name     TEXT,
  out_preferred_locale TEXT,
  out_preferred_theme  TEXT,
  out_created_at       TIMESTAMPTZ,
  out_updated_at       TIMESTAMPTZ
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT
    u.id,
    u.auth_provider,
    u.auth_subject,
    u.email,
    u.password_hash,
    u.display_name,
    u.preferred_locale,
    u.preferred_theme,
    u.created_at,
    u.updated_at
  FROM users u
  WHERE lower(u.email) = lower(trim(p_email))
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION auth_find_user_by_email(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_find_user_by_email(TEXT) TO mirqah_app;
