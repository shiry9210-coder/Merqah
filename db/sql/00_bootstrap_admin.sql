-- Mirqah (مِرقاة) Phase 1 — One-Time Admin Bootstrap Script (PostgreSQL 16 + pgvector >= 0.8.0)
-- Execute ONCE with a privileged role (e.g., postgres or neon_superuser) that has CREATEROLE.

-- 1) Mandatory extensions + pgvector >= 0.8.0 version check
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS btree_gin;

DO $$
DECLARE v_ver TEXT; v_parts INT[];
BEGIN
  SELECT extversion INTO v_ver FROM pg_extension WHERE extname = 'vector';
  v_parts := string_to_array(split_part(v_ver, '-', 1), '.')::INT[];
  IF v_parts IS NULL OR (v_parts[1] < 0) OR (v_parts[1] = 0 AND COALESCE(v_parts[2], 0) < 8) THEN
    RAISE EXCEPTION 'pgvector >= 0.8.0 is required for halfvec and hnsw.iterative_scan (found: %)', v_ver;
  END IF;
END $$;

-- 2) Least-privilege roles (NOBYPASSRLS on all roles)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mirqah_migrator') THEN
    CREATE ROLE mirqah_migrator       LOGIN   NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mirqah_app') THEN
    CREATE ROLE mirqah_app            LOGIN   NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mirqah_metering') THEN
    CREATE ROLE mirqah_metering       LOGIN   NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mirqah_worker_claimer') THEN
    CREATE ROLE mirqah_worker_claimer LOGIN   NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mirqah_audit_writer') THEN
    CREATE ROLE mirqah_audit_writer   NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mirqah_maintenance') THEN
    CREATE ROLE mirqah_maintenance    NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END $$;

-- 3) Public schema grants
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO mirqah_migrator, mirqah_audit_writer, mirqah_maintenance;
GRANT USAGE         ON SCHEMA public TO mirqah_app, mirqah_metering, mirqah_worker_claimer;

-- 4) PG 16 role delegation without automatic privilege inheritance
GRANT mirqah_audit_writer TO mirqah_migrator WITH INHERIT FALSE, SET TRUE;
GRANT mirqah_maintenance  TO mirqah_migrator WITH INHERIT FALSE, SET TRUE;

-- 5) Allow the non-superuser bootstrap caller (e.g., Neon neondb_owner) to switch into
--    Mirqah roles via SET [LOCAL] ROLE without inheriting their privileges automatically.
DO $$
DECLARE
  v_caller TEXT := current_user;
  v_is_super BOOLEAN;
  v_role TEXT;
BEGIN
  SELECT rolsuper INTO v_is_super FROM pg_roles WHERE rolname = v_caller;
  IF NOT COALESCE(v_is_super, false) THEN
    FOREACH v_role IN ARRAY ARRAY['mirqah_migrator','mirqah_app','mirqah_metering','mirqah_worker_claimer'] LOOP
      IF v_caller <> v_role THEN
        EXECUTE format('GRANT %I TO %I WITH INHERIT FALSE, SET TRUE', v_role, v_caller);
      END IF;
    END LOOP;
  END IF;
END $$;

