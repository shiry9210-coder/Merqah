import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import {
  buildPoolConfig,
  checkDatabaseHealth,
  type DatabaseHealthReport,
} from './connection.js';

function readSqlFile(filename: string): string {
  const sqlDir = path.resolve(process.cwd(), 'db', 'sql');
  const resolved = path.resolve(sqlDir, filename);
  if (!resolved.startsWith(sqlDir + path.sep)) {
    throw new Error(`Invalid SQL path: ${filename}`);
  }
  return fs.readFileSync(resolved, 'utf8');
}

function splitVerificationBlocks(sql: string): Array<{ title: string; body: string }> {
  const parts = sql.split(/(?=^-- Test \d+:)/m).filter((chunk) => chunk.trim().startsWith('-- Test '));
  return parts.map((chunk) => {
    const firstLine = chunk.split('\n')[0]?.trim() ?? 'Test';
    return { title: firstLine.replace(/^--\s*/, ''), body: chunk.trim() };
  });
}

export interface SetupStepLog {
  step: string;
  status: 'ok' | 'skipped' | 'error';
  detail: string;
}

export interface DatabaseSetupResult {
  ok: boolean;
  steps: SetupStepLog[];
  health: DatabaseHealthReport | null;
  error?: string;
}

export async function runDatabaseSetup(): Promise<DatabaseSetupResult> {
  const steps: SetupStepLog[] = [];
  const adminUrl = process.env.DATABASE_URL?.trim();
  if (!adminUrl) {
    return {
      ok: false,
      steps: [{ step: 'env', status: 'error', detail: 'DATABASE_URL is not configured' }],
      health: null,
      error: 'DATABASE_URL is not configured',
    };
  }

  const adminPool = new Pool(buildPoolConfig(adminUrl, 2));
  const migratorUrl = process.env.DATABASE_URL_MIGRATOR?.trim();
  const migratorPool = migratorUrl ? new Pool(buildPoolConfig(migratorUrl, 2)) : null;

  try {
    // Step 1: Check version
    const verRes = await adminPool.query<{
      server_version: string;
      server_version_num: string;
      current_user: string;
    }>(
      "SELECT current_setting('server_version') AS server_version, current_setting('server_version_num') AS server_version_num, current_user"
    );
    const { server_version, server_version_num, current_user } = verRes.rows[0];
    if (Number(server_version_num) < 160000) {
      throw new Error(`PostgreSQL 16+ required (found ${server_version})`);
    }
    steps.push({
      step: 'connect',
      status: 'ok',
      detail: `Connected to PostgreSQL ${server_version} as ${current_user}`,
    });

    // Step 2: Bootstrap extensions + 6 roles
    await adminPool.query(readSqlFile('00_bootstrap_admin.sql'));
    steps.push({
      step: '00_bootstrap_admin.sql',
      status: 'ok',
      detail: 'Extensions (pgcrypto, vector >= 0.8.0, btree_gin), 6 NOBYPASSRLS roles, and grants applied',
    });

    // Step 3: Schema + policies (idempotent check on users table)
    const existingCheck = await adminPool.query<{ exists: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'users') AS exists"
    );
    const alreadyInitialized = existingCheck.rows[0]?.exists === true;

    const targetPool = migratorPool ?? adminPool;
    const client = await targetPool.connect();
    try {
      if (!alreadyInitialized) {
        await client.query('BEGIN');
        if (!migratorPool) {
          await client.query('SET LOCAL ROLE mirqah_migrator');
        }
        await client.query(readSqlFile('01_schema_and_policies.sql'));
        await client.query('COMMIT');
        steps.push({
          step: '01_schema_and_policies.sql',
          status: 'ok',
          detail: 'Applied 28 Phase 1 tables + system_config, functions, triggers, and FORCE RLS as mirqah_migrator',
        });
      } else {
        steps.push({
          step: '01_schema_and_policies.sql',
          status: 'skipped',
          detail: 'Schema already initialized (public.users exists)',
        });
      }

      // Step 4: Reference seed (idempotent ON CONFLICT DO NOTHING)
      await client.query('BEGIN');
      if (!migratorPool) {
        await client.query('SET LOCAL ROLE mirqah_migrator');
      }
      await client.query(readSqlFile('02_seed_reference.sql'));
      await client.query(readSqlFile('04_auth_lookup_fn.sql'));
      await client.query('COMMIT');
      steps.push({
        step: '02_seed_reference.sql',
        status: 'ok',
        detail: 'Seeded active gemini-embedding-2 (768d) profile, model pricing rows, and auth lookup function',
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    const health = await checkDatabaseHealth();
    const ok =
      health.connected &&
      health.rolesMissing.length === 0 &&
      health.tablesMissing.length === 0;
    return {
      ok,
      steps,
      health,
      ...(ok ? {} : { error: 'Database health check reported missing roles or tables after setup' }),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    steps.push({ step: 'error', status: 'error', detail: message });
    const health = await checkDatabaseHealth().catch(() => null);
    return { ok: false, steps, health, error: message };
  } finally {
    await adminPool.end().catch(() => {});
    if (migratorPool) await migratorPool.end().catch(() => {});
  }
}

export const CHUNK_QUALITY_SCHEMA_SQL = `
ALTER TABLE source_chunks
  ADD COLUMN IF NOT EXISTS quality_score SMALLINT NULL CHECK (quality_score BETWEEN 0 AND 100),
  ADD COLUMN IF NOT EXISTS quality_flags JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS extraction_method TEXT NOT NULL DEFAULT 'text_layer' CHECK (extraction_method IN ('text_layer','page_image_ocr','manual'));
`;

export const DELETE_SOURCE_FN_UPGRADE_SQL = `
CREATE OR REPLACE FUNCTION delete_source_with_edge_cleanup(p_source_id UUID)
RETURNS TABLE (
  deleted_source_id           UUID,
  deleted_orphaned_edge_count INTEGER,
  deleted_orphaned_edge_ids   UUID[],
  source_audit_log_id         UUID
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_owner_id          UUID := app_current_user_id();
  v_source_title      TEXT;
  v_orphaned_edge_ids UUID[];
  v_edge_id           UUID;
  v_source_audit_id   UUID;
BEGIN
  IF v_owner_id IS NULL THEN
    RAISE EXCEPTION 'app.current_user_id must be set before deleting a source'
      USING ERRCODE = '42501';
  END IF;

  SELECT title INTO v_source_title
    FROM sources
    WHERE owner_id = v_owner_id AND id = p_source_id
    FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Source % not found for current user', p_source_id
      USING ERRCODE = 'P0002';
  END IF;

  WITH candidate_edges AS (
    SELECT te.id
    FROM topic_edges te
    WHERE te.owner_id = v_owner_id
      AND EXISTS (
        SELECT 1 FROM topic_edge_evidence ev
        WHERE ev.owner_id = v_owner_id AND ev.edge_id = te.id AND ev.source_id = p_source_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM topic_edge_evidence ev2
        WHERE ev2.owner_id = v_owner_id AND ev2.edge_id = te.id AND ev2.source_id <> p_source_id
      )
    FOR UPDATE
  )
  SELECT COALESCE(array_agg(id), ARRAY[]::uuid[])
    INTO v_orphaned_edge_ids
    FROM candidate_edges;

  IF cardinality(v_orphaned_edge_ids) > 0 THEN
    DELETE FROM topic_edges
      WHERE owner_id = v_owner_id AND id = ANY(v_orphaned_edge_ids);

    FOREACH v_edge_id IN ARRAY v_orphaned_edge_ids LOOP
      PERFORM write_audit_log(
        'user_session',
        'topic_edge',
        v_edge_id,
        'delete',
        jsonb_build_object(
          'reason', 'sole_evidence_source_deleted',
          'triggering_source_id', p_source_id,
          'triggering_source_title', v_source_title
        )
      );
    END LOOP;
  END IF;

  -- Clear ingestion_jobs first so ai_operations' ON DELETE SET NULL (job_id) runs
  -- before sources' ON DELETE SET NULL (source_id), satisfying ai_operations_check.
  DELETE FROM ingestion_jobs
    WHERE owner_id = v_owner_id AND source_id = p_source_id;

  DELETE FROM sources
    WHERE owner_id = v_owner_id AND id = p_source_id;

  v_source_audit_id := write_audit_log(
    'user_session',
    'source',
    p_source_id,
    'delete',
    jsonb_build_object(
      'title', v_source_title,
      'deleted_orphaned_edge_count', cardinality(v_orphaned_edge_ids),
      'deleted_orphaned_edge_ids', v_orphaned_edge_ids
    )
  );

  RETURN QUERY SELECT
    p_source_id,
    cardinality(v_orphaned_edge_ids),
    v_orphaned_edge_ids,
    v_source_audit_id;
END;
$$;

REVOKE ALL ON FUNCTION delete_source_with_edge_cleanup(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION delete_source_with_edge_cleanup(UUID) TO mirqah_app;
`;

export async function ensureAuthLookupFunction(): Promise<void> {
  const adminUrl = process.env.DATABASE_URL?.trim();
  if (!adminUrl) return;
  const pool = new Pool(buildPoolConfig(adminUrl, 2));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE mirqah_migrator');
    await client.query(readSqlFile('04_auth_lookup_fn.sql'));
    await client.query(CHUNK_QUALITY_SCHEMA_SQL);
    await client.query(DELETE_SOURCE_FN_UPGRADE_SQL);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
    await pool.end().catch(() => {});
  }
}

let runtimeUpgradePromise: Promise<void> | null = null;

export function ensureRuntimeSchemaUpgradesOnce(): Promise<void> {
  if (!runtimeUpgradePromise) {
    runtimeUpgradePromise = ensureAuthLookupFunction().catch((err) => {
      runtimeUpgradePromise = null;
      console.error('Mirqah runtime schema upgrade skipped:', err instanceof Error ? err.message : err);
    });
  }
  return runtimeUpgradePromise;
}

export interface VerifyTestResult {
  title: string;
  passed: boolean;
  notices: string[];
  error?: string;
}

export interface DatabaseVerifyResult {
  ok: boolean;
  passedCount: number;
  totalCount: number;
  tests: VerifyTestResult[];
  error?: string;
}

export async function runDatabaseVerify(): Promise<DatabaseVerifyResult> {
  const adminUrl = process.env.DATABASE_URL?.trim();
  if (!adminUrl) {
    return {
      ok: false,
      passedCount: 0,
      totalCount: 7,
      tests: [],
      error: 'DATABASE_URL is not configured',
    };
  }

  const fullSql = readSqlFile('03_verify_fixes.sql');
  const blocks = splitVerificationBlocks(fullSql);
  const tests: VerifyTestResult[] = [];

  const pool = new Pool(buildPoolConfig(adminUrl, 2));
  const client = await pool.connect();
  const currentNotices: string[] = [];
  client.on('notice', (msg) => {
    if (msg.message) currentNotices.push(msg.message);
  });

  try {
    for (const block of blocks) {
      currentNotices.length = 0;
      try {
        await client.query(block.body);
        tests.push({
          title: block.title,
          passed: true,
          notices: [...currentNotices],
        });
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        await client.query('RESET ROLE').catch(() => {});
        tests.push({
          title: block.title,
          passed: false,
          notices: [...currentNotices],
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    const passedCount = tests.filter((t) => t.passed).length;
    return {
      ok: passedCount === blocks.length && blocks.length === 7,
      passedCount,
      totalCount: blocks.length,
      tests,
    };
  } finally {
    client.release();
    await pool.end().catch(() => {});
  }
}
