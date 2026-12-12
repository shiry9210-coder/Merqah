import { Pool, type PoolClient, type PoolConfig } from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from './schema.js';

export type DbRole = 'app' | 'metering' | 'worker' | 'migrator';

export type MirqahDb = NodePgDatabase<typeof schema>;

export const PG_ROLE_NAMES: Record<DbRole, string> = {
  app: 'mirqah_app',
  metering: 'mirqah_metering',
  worker: 'mirqah_worker_claimer',
  migrator: 'mirqah_migrator',
};

export const EXPECTED_ROLES = [
  'mirqah_migrator',
  'mirqah_app',
  'mirqah_metering',
  'mirqah_worker_claimer',
  'mirqah_audit_writer',
  'mirqah_maintenance',
] as const;

export const EXPECTED_PHASE1_TABLES = [
  'system_config',
  'users',
  'audit_logs',
  'academic_nodes',
  'series',
  'sources',
  'source_academic_links',
  'collections',
  'collection_sources',
  'tags',
  'source_tags',
  'source_toc_entries',
  'source_chunks',
  'embedding_profiles',
  'chunk_embeddings',
  'topics',
  'topic_source_mentions',
  'topic_edges',
  'topic_edge_evidence',
  'concepts_glossary',
  'ingestion_batches',
  'ingestion_jobs',
  'ai_model_pricing',
  'ai_usage_quotas',
  'user_ai_providers',
  'ai_operations',
  'ai_operation_attempts',
  'ai_quota_reservations',
  'ai_usage_logs',
] as const;

const pools: Partial<Record<DbRole | 'admin', Pool>> = {};

export function getRoleConnectionInfo(role: DbRole): {
  connectionString: string | undefined;
  usesDedicatedRoleUrl: boolean;
} {
  const fallback = process.env.DATABASE_URL?.trim() || undefined;
  let dedicated: string | undefined;
  switch (role) {
    case 'app':
      dedicated = process.env.DATABASE_URL_APP?.trim() || undefined;
      break;
    case 'metering':
      dedicated = process.env.DATABASE_URL_METERING?.trim() || undefined;
      break;
    case 'worker':
      dedicated = process.env.DATABASE_URL_WORKER?.trim() || undefined;
      break;
    case 'migrator':
      dedicated = process.env.DATABASE_URL_MIGRATOR?.trim() || undefined;
      break;
  }
  if (dedicated) {
    return { connectionString: dedicated, usesDedicatedRoleUrl: true };
  }
  return { connectionString: fallback, usesDedicatedRoleUrl: false };
}

export function shouldEnableSsl(connectionString: string): boolean {
  if (process.env.DATABASE_SSL === 'false') return false;
  if (process.env.DATABASE_SSL === 'true') return true;
  try {
    const parsed = new URL(connectionString);
    const sslMode = parsed.searchParams.get('sslmode')?.toLowerCase();
    if (sslMode === 'disable') return false;
    if (sslMode && ['require', 'verify-ca', 'verify-full'].includes(sslMode)) return true;
    return parsed.hostname.endsWith('.neon.tech') || parsed.hostname.includes('.neon.');
  } catch {
    return connectionString.includes('sslmode=require') || connectionString.includes('neon.tech');
  }
}

export function buildPoolConfig(connectionString: string, maxConnections = 10): PoolConfig {
  const useSsl = shouldEnableSsl(connectionString);
  return {
    connectionString,
    max: maxConnections,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 15_000,
    ...(useSsl ? { ssl: { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false' } } : {}),
  };
}

export function isPostgresConfigured(): boolean {
  return Boolean(
    process.env.DATABASE_URL?.trim() ||
      process.env.DATABASE_URL_APP?.trim() ||
      process.env.DATABASE_URL_METERING?.trim()
  );
}

export function getAdminPool(): Pool | null {
  const conn = process.env.DATABASE_URL?.trim();
  if (!conn) return null;
  if (!pools.admin) {
    pools.admin = new Pool(buildPoolConfig(conn, 4));
  }
  return pools.admin;
}

export function getPool(role: DbRole = 'app'): Pool | null {
  const { connectionString } = getRoleConnectionInfo(role);
  if (!connectionString) return null;
  if (!pools[role]) {
    pools[role] = new Pool(buildPoolConfig(connectionString, role === 'worker' ? 4 : 10));
  }
  return pools[role]!;
}

/**
 * Single authoritative transaction wrapper enforcing transaction-local RLS identity
 * and least-privilege PostgreSQL role boundaries (even when running with a single Neon DATABASE_URL).
 * Must ONLY be called with a server-verified user ID (`req.verifiedUserId`).
 */
export async function withUserTransaction<T>(
  verifiedUserId: string,
  role: DbRole,
  fn: (ctx: { client: PoolClient; db: MirqahDb }) => Promise<T>
): Promise<T> {
  const { connectionString, usesDedicatedRoleUrl } = getRoleConnectionInfo(role);
  if (!connectionString) {
    throw new Error('PostgreSQL connection pool is not configured (set DATABASE_URL)');
  }
  const pool = getPool(role)!;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // When using a single Neon DATABASE_URL (e.g. neondb_owner), drop privileges inside
    // the transaction via SET LOCAL ROLE so FORCE RLS & column grants are strictly enforced.
    if (!usesDedicatedRoleUrl) {
      const targetRole = PG_ROLE_NAMES[role];
      await client.query(`SET LOCAL ROLE ${targetRole}`);
    }
    await client.query("SELECT set_config('app.current_user_id', $1::text, true)", [verifiedUserId]);
    const db = drizzle(client, { schema });
    const result = await fn({ client, db });
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Transaction wrapper for role-scoped operations that do not bind a single user upfront
 * (e.g., mirqah_worker_claimer SKIP LOCKED claiming, mirqah_migrator reconciliation,
 * or mirqah_app pre-auth auth_find_user_by_email lookup).
 */
export async function withRoleTransaction<T>(
  role: DbRole,
  fn: (ctx: { client: PoolClient; db: MirqahDb }) => Promise<T>
): Promise<T> {
  const { connectionString, usesDedicatedRoleUrl } = getRoleConnectionInfo(role);
  if (!connectionString) {
    throw new Error('PostgreSQL connection pool is not configured (set DATABASE_URL)');
  }
  const pool = getPool(role)!;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (!usesDedicatedRoleUrl) {
      const targetRole = PG_ROLE_NAMES[role];
      await client.query(`SET LOCAL ROLE ${targetRole}`);
    }
    const db = drizzle(client, { schema });
    const result = await fn({ client, db });
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export interface DatabaseHealthReport {
  configured: boolean;
  connected: boolean;
  serverVersion: string | null;
  pgvectorVersion: string | null;
  pgcryptoInstalled: boolean;
  btreeGinInstalled: boolean;
  currentRole: string | null;
  rolesPresent: string[];
  rolesMissing: string[];
  tablesPresentCount: number;
  tablesExpectedCount: number;
  tablesMissing: string[];
  rlsForcedTablesCount: number;
  error?: string;
}

export async function checkDatabaseHealth(): Promise<DatabaseHealthReport> {
  if (!isPostgresConfigured()) {
    return {
      configured: false,
      connected: false,
      serverVersion: null,
      pgvectorVersion: null,
      pgcryptoInstalled: false,
      btreeGinInstalled: false,
      currentRole: null,
      rolesPresent: [],
      rolesMissing: [...EXPECTED_ROLES],
      tablesPresentCount: 0,
      tablesExpectedCount: EXPECTED_PHASE1_TABLES.length,
      tablesMissing: [...EXPECTED_PHASE1_TABLES],
      rlsForcedTablesCount: 0,
    };
  }

  const pool = getAdminPool() ?? getPool('app');
  if (!pool) {
    return {
      configured: false,
      connected: false,
      serverVersion: null,
      pgvectorVersion: null,
      pgcryptoInstalled: false,
      btreeGinInstalled: false,
      currentRole: null,
      rolesPresent: [],
      rolesMissing: [...EXPECTED_ROLES],
      tablesPresentCount: 0,
      tablesExpectedCount: EXPECTED_PHASE1_TABLES.length,
      tablesMissing: [...EXPECTED_PHASE1_TABLES],
      rlsForcedTablesCount: 0,
    };
  }

  const client = await pool.connect();
  try {
    const meta = await client.query<{ server_version: string; current_role: string }>(
      'SELECT current_setting(\'server_version\') AS server_version, current_user AS current_role'
    );
    const extRes = await client.query<{ extname: string; extversion: string }>(
      "SELECT extname, extversion FROM pg_extension WHERE extname IN ('vector', 'pgcrypto', 'btree_gin')"
    );
    const roleRes = await client.query<{ rolname: string }>(
      'SELECT rolname FROM pg_roles WHERE rolname = ANY($1::text[])',
      [[...EXPECTED_ROLES]]
    );
    const tblRes = await client.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'"
    );
    const rlsRes = await client.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relkind = 'r'
         AND c.relrowsecurity = true
         AND c.relforcerowsecurity = true`
    );

    const extMap = new Map(extRes.rows.map((r) => [r.extname, r.extversion]));
    const presentRoles = roleRes.rows.map((r) => r.rolname);
    const missingRoles = EXPECTED_ROLES.filter((r) => !presentRoles.includes(r));
    const presentTables = new Set(tblRes.rows.map((r) => r.table_name));
    const missingTables = EXPECTED_PHASE1_TABLES.filter((t) => !presentTables.has(t));

    return {
      configured: true,
      connected: true,
      serverVersion: meta.rows[0]?.server_version ?? null,
      pgvectorVersion: extMap.get('vector') ?? null,
      pgcryptoInstalled: extMap.has('pgcrypto'),
      btreeGinInstalled: extMap.has('btree_gin'),
      currentRole: meta.rows[0]?.current_role ?? null,
      rolesPresent: presentRoles,
      rolesMissing: missingRoles,
      tablesPresentCount: EXPECTED_PHASE1_TABLES.length - missingTables.length,
      tablesExpectedCount: EXPECTED_PHASE1_TABLES.length,
      tablesMissing: missingTables,
      rlsForcedTablesCount: Number(rlsRes.rows[0]?.cnt ?? 0),
    };
  } catch (err) {
    return {
      configured: true,
      connected: false,
      serverVersion: null,
      pgvectorVersion: null,
      pgcryptoInstalled: false,
      btreeGinInstalled: false,
      currentRole: null,
      rolesPresent: [],
      rolesMissing: [...EXPECTED_ROLES],
      tablesPresentCount: 0,
      tablesExpectedCount: EXPECTED_PHASE1_TABLES.length,
      tablesMissing: [...EXPECTED_PHASE1_TABLES],
      rlsForcedTablesCount: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    client.release();
  }
}

export async function closeAllPools(): Promise<void> {
  const active = Object.values(pools).filter((p): p is Pool => Boolean(p));
  await Promise.all(active.map((p) => p.end().catch(() => {})));
  for (const key of Object.keys(pools) as Array<keyof typeof pools>) {
    delete pools[key];
  }
}
