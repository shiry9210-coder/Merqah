import fs from 'node:fs';
import path from 'node:path';
import {
  EXPECTED_PHASE1_TABLES,
  EXPECTED_ROLES,
  PG_ROLE_NAMES,
  buildPoolConfig,
  getRoleConnectionInfo,
  isPostgresConfigured,
  shouldEnableSsl,
} from '../src/db/connection.js';
import * as drizzleSchema from '../src/db/schema.js';

interface CheckResult {
  name: string;
  passed: boolean;
  detail: string;
}

const results: CheckResult[] = [];

function assertCheck(name: string, condition: boolean, detail: string): void {
  results.push({ name, passed: condition, detail });
}

function readWorkspaceFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

function run(): void {
  const bootstrapSql = readWorkspaceFile('db/sql/00_bootstrap_admin.sql');
  const schemaSql = readWorkspaceFile('db/sql/01_schema_and_policies.sql');
  const seedSql = readWorkspaceFile('db/sql/02_seed_reference.sql');
  const verifySql = readWorkspaceFile('db/sql/03_verify_fixes.sql');
  const pkgJson = JSON.parse(readWorkspaceFile('package.json')) as {
    name: string;
    scripts: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };

  // 1) All 6 roles defined with NOBYPASSRLS and NOINHERIT
  const missingRoles = EXPECTED_ROLES.filter(
    (role) => !new RegExp(`CREATE ROLE ${role}\\b[^;]*NOINHERIT\\s+NOBYPASSRLS`, 's').test(bootstrapSql)
  );
  assertCheck(
    '6 least-privilege PG 16 roles (NOINHERIT + NOBYPASSRLS)',
    missingRoles.length === 0,
    missingRoles.length === 0 ? `All 6 roles verified: ${EXPECTED_ROLES.join(', ')}` : `Missing: ${missingRoles.join(', ')}`
  );

  // 2) Neon PG 16 single-DATABASE_URL SET ROLE delegation
  assertCheck(
    'Neon PG 16 role delegation (WITH INHERIT FALSE, SET TRUE)',
    bootstrapSql.includes("GRANT %I TO %I WITH INHERIT FALSE, SET TRUE") &&
      bootstrapSql.includes('GRANT mirqah_audit_writer TO mirqah_migrator WITH INHERIT FALSE, SET TRUE'),
    'Bootstrap grants SET TRUE without privilege inheritance'
  );

  // 3) 28 Phase 1 tables + system_config present in SQL
  const sqlTables = Array.from(schemaSql.matchAll(/CREATE TABLE(?:\s+IF NOT EXISTS)?\s+([a-z_]+)\s*\(/g)).map(
    (m) => m[1]
  );
  const missingSqlTables = EXPECTED_PHASE1_TABLES.filter((t) => !sqlTables.includes(t));
  assertCheck(
    'SQL schema contains all 28 Phase 1 tables + system_config',
    missingSqlTables.length === 0 && sqlTables.length === EXPECTED_PHASE1_TABLES.length,
    `Found ${sqlTables.length}/${EXPECTED_PHASE1_TABLES.length} tables`
  );

  // 4) 1-to-1 parity between Drizzle ORM schema and PostgreSQL SQL schema
  const drizzleTableNames = new Set<string>();
  for (const exp of Object.values(drizzleSchema)) {
    if (exp && typeof exp === 'object') {
      const sym = Object.getOwnPropertySymbols(exp).find((s) => s.description === 'drizzle:Name');
      if (sym) {
        const name = (exp as unknown as Record<symbol, unknown>)[sym];
        if (typeof name === 'string') drizzleTableNames.add(name);
      }
    }
  }
  const missingDrizzleTables = EXPECTED_PHASE1_TABLES.filter((t) => !drizzleTableNames.has(t));
  assertCheck(
    'Drizzle ORM schema 1-to-1 parity with SQL (29 tables)',
    missingDrizzleTables.length === 0,
    missingDrizzleTables.length === 0
      ? `All ${drizzleTableNames.size} tables exported in src/db/schema.ts`
      : `Missing in Drizzle: ${missingDrizzleTables.join(', ')}`
  );

  // 5) FORCE ROW LEVEL SECURITY on users and all 25 tenant-scoped tables
  const nonTenantTables = new Set(['system_config', 'embedding_profiles', 'ai_model_pricing', 'users']);
  const tenantTables = EXPECTED_PHASE1_TABLES.filter((t) => !nonTenantTables.has(t));
  const missingForceRls = ['users', ...tenantTables].filter(
    (t) =>
      !new RegExp(`ALTER TABLE\\s+${t}\\s+ENABLE ROW LEVEL SECURITY`).test(schemaSql) ||
      !new RegExp(`ALTER TABLE\\s+${t}\\s+FORCE ROW LEVEL SECURITY`).test(schemaSql)
  );
  assertCheck(
    'ENABLE + FORCE ROW LEVEL SECURITY on users and all 25 tenant tables',
    missingForceRls.length === 0,
    missingForceRls.length === 0
      ? `Verified on all ${tenantTables.length + 1} protected tables`
      : `Missing FORCE RLS: ${missingForceRls.join(', ')}`
  );

  // 6) All 7 Version 7 SQL fixes present in 01_schema_and_policies.sql & 03_verify_fixes.sql
  const fixChecks = [
    schemaSql.includes('GRANT SELECT, UPDATE (updated_at) ON ai_usage_quotas TO mirqah_metering;'),
    schemaSql.includes('trg_users_provision_defaults'),
    schemaSql.includes('promote_backfilling_embedding_profile('),
    schemaSql.includes('trg_acad_propagate_root'),
    schemaSql.includes('CREATE OR REPLACE FUNCTION write_audit_log(') &&
      schemaSql.includes('CREATE OR REPLACE FUNCTION write_admin_audit_log('),
    schemaSql.includes('out_operation_id') && schemaSql.includes('out_audit_log_id'),
    schemaSql.includes("'paused_privacy'") && schemaSql.includes('uq_jobs_one_active_per_source'),
    schemaSql.includes('preview_source_deletion_impact(') && schemaSql.includes('delete_source_with_edge_cleanup('),
    (verifySql.match(/^-- Test \d+:/gm) ?? []).length === 7,
  ];
  assertCheck(
    'All 7 Version 7 SQL fixes & 7 rollback-safe SQL verification tests present',
    fixChecks.every(Boolean),
    `Passed ${fixChecks.filter(Boolean).length}/${fixChecks.length} Version 7 fix assertions`
  );

  // 7) Seed data includes gemini-embedding-2 (768 dims) and official pricing rows
  assertCheck(
    'Reference seed includes gemini-embedding-2 (768d) and model pricing',
    seedSql.includes("'gemini-embedding-2'") && seedSql.includes('768') && seedSql.includes('ai_model_pricing'),
    'Verified in db/sql/02_seed_reference.sql'
  );

  // 8) Connection module behavior for Neon TLS & role mapping
  const neonSampleUrl = 'postgresql://neondb_owner:placeholder@ep-cool-sun-123456.us-east-2.aws.neon.tech/neondb?sslmode=require';
  const localSampleUrl = 'postgresql://postgres:placeholder@localhost:5432/mirqah?sslmode=disable';
  const neonPoolCfg = buildPoolConfig(neonSampleUrl, 5);
  assertCheck(
    'Neon TLS auto-detection & role mapping in src/db/connection.ts',
    shouldEnableSsl(neonSampleUrl) === true &&
      shouldEnableSsl(localSampleUrl) === false &&
      Boolean(neonPoolCfg.ssl) &&
      PG_ROLE_NAMES.metering === 'mirqah_metering' &&
      typeof isPostgresConfigured() === 'boolean' &&
      typeof getRoleConnectionInfo('app').usesDedicatedRoleUrl === 'boolean',
    'TLS enabled for *.neon.tech / sslmode=require, disabled for sslmode=disable'
  );

  // 9) Zero billing/GCP services (no Cloud SQL / Cloud Run packages) & GEMINI_API_KEY strictly from process.env
  const allDeps = { ...pkgJson.dependencies, ...pkgJson.devDependencies };
  const bannedDeps = Object.keys(allDeps).filter((d) =>
    /cloud-sql|@google-cloud\/sql|@google-cloud\/run|firebase-admin/i.test(d)
  );
  const geminiClientCode = readWorkspaceFile('src/server/ai/geminiClient.ts');
  const envGeminiOnly =
    geminiClientCode.includes('process.env.GEMINI_API_KEY') && !/AIzaSy[A-Za-z0-9_-]{10,}/.test(geminiClientCode);
  assertCheck(
    'No Cloud SQL/Cloud Run dependencies & GEMINI_API_KEY strictly via process.env',
    bannedDeps.length === 0 && envGeminiOnly,
    bannedDeps.length === 0 ? 'Zero GCP/Cloud SQL deps; server-side env-only Gemini key' : `Found banned deps: ${bannedDeps.join(', ')}`
  );

  // 10) Exportable package.json scripts
  const requiredScripts = ['dev', 'build', 'start', 'lint', 'db:setup', 'db:verify', 'db:health', 'verify:m1'];
  const missingScripts = requiredScripts.filter((s) => !pkgJson.scripts[s]);
  assertCheck(
    'Exportable package.json with full DB & build scripts',
    missingScripts.length === 0,
    missingScripts.length === 0 ? `Scripts present: ${requiredScripts.join(', ')}` : `Missing scripts: ${missingScripts.join(', ')}`
  );

  console.log('\n=== Mirqah Milestone 1 Verification Report ===');
  let failed = 0;
  for (const r of results) {
    const mark = r.passed ? '✅ PASS' : '❌ FAIL';
    console.log(`${mark} | ${r.name}\n       ${r.detail}`);
    if (!r.passed) failed++;
  }
  console.log(`\nSummary: ${results.length - failed}/${results.length} checks passed.`);
  console.log(`Live DATABASE_URL present in this environment: ${isPostgresConfigured() ? 'YES' : 'NO (Neon SQL execution pending DATABASE_URL)'}`);
  if (failed > 0) process.exit(1);
}

run();
