import crypto from 'node:crypto';
import { getAdminPool, withRoleTransaction, withUserTransaction } from '../../db/connection.js';
import { hashPassword } from '../auth/authService.js';
import { AiGatewayError, executeViaAiGateway } from '../ai/aiGateway.js';
import { GEMINI_MODELS } from '../ai/geminiClient.js';
import { postgresMirqahStore } from '../store/postgresRepository.js';

export interface Milestone3CheckResult {
  name: string;
  passed: boolean;
  details: Record<string, unknown>;
  error?: string;
}

export interface Milestone3Report {
  ok: boolean;
  executedAt: string;
  checks: Milestone3CheckResult[];
  cleanedTestUsersCount: number;
}

async function createIsolatedTestUser(prefix: string): Promise<{ id: string; email: string }> {
  const email = `${prefix}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}@mirqah.test`;
  const passwordHash = await hashPassword('MirqahM3#Verify2026!');
  const user = await postgresMirqahStore.createUser({
    email,
    passwordHash,
    displayName: `Test ${prefix}`,
    preferredLocale: 'ar',
  });
  return { id: user.id, email: user.email };
}

/**
 * Cleans up temporary automated verification accounts (`m2_*@mirqah.test` and `m3_*@mirqah.test`)
 * using the admin maintenance connection without weakening any least-privilege runtime role.
 */
export async function cleanupVerificationTestUsers(): Promise<number> {
  const pool = getAdminPool();
  if (!pool) return 0;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Only ever remove synthetic automated test emails under @mirqah.test
    const res = await client.query<{ id: string }>(
      `DELETE FROM users
       WHERE email LIKE 'm2_%@mirqah.test'
          OR email LIKE 'm3_%@mirqah.test'
       RETURNING id`
    );
    await client.query('COMMIT');
    return res.rowCount ?? 0;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function runMilestone3AcceptanceSuite(): Promise<Milestone3Report> {
  const checks: Milestone3CheckResult[] = [];

  // ==================== TEST 1: CONCURRENCY & ATOMIC QUOTA RESERVATION ====================
  try {
    const user = await createIsolatedTestUser('m3_conc');
    await withRoleTransaction('migrator', async ({ client }) => {
      await client.query(
        `UPDATE ai_usage_quotas
         SET daily_request_limit = 3,
             daily_token_limit = 20000,
             enforcement_policy = 'hard_block',
             updated_at = now()
         WHERE owner_id = $1::uuid`,
        [user.id]
      );
    });

    const tasks = Array.from({ length: 10 }, (_, idx) =>
      executeViaAiGateway<string>({
        verifiedUserId: user.id,
        logicalKey: `m3:conc:${user.id}:${idx}`,
        operationType: 'classify',
        modelId: GEMINI_MODELS.FAST_LITE,
        estimatedInputTokens: 4000,
        estimatedOutputTokens: 2000,
        serviceTier: 'free_tier',
        execute: async () => {
          await new Promise((r) => setTimeout(r, 400));
          return {
            result: `ok-${idx}`,
            usageMetadata: {
              promptTokenCount: 3800,
              candidatesTokenCount: 1800,
            },
          };
        },
      })
    );

    const settled = await Promise.allSettled(tasks);
    const fulfilledCount = settled.filter((r) => r.status === 'fulfilled').length;
    const quotaRejectedCount = settled.filter(
      (r) => r.status === 'rejected' && r.reason instanceof AiGatewayError && r.reason.code === 'QUOTA_EXCEEDED'
    ).length;

    const dbStats = await withUserTransaction(user.id, 'metering', async ({ client }) => {
      const resCount = await client.query<{ settled_cnt: string }>(
        `SELECT COUNT(*) FILTER (WHERE status = 'settled')::text AS settled_cnt
         FROM ai_quota_reservations WHERE owner_id = app_current_user_id()`
      );
      const logCount = await client.query<{ blocked_cnt: string; total_tokens: string; total_est_cost: string }>(
        `SELECT
           COUNT(*) FILTER (WHERE status = 'quota_blocked')::text AS blocked_cnt,
           COALESCE(SUM(total_tokens_billed_basis), 0)::text AS total_tokens,
           COALESCE(SUM(estimated_cost_usd), 0)::text AS total_est_cost
         FROM ai_usage_logs WHERE owner_id = app_current_user_id()`
      );
      return {
        settledReservations: Number(resCount.rows[0]?.settled_cnt ?? 0),
        quotaBlockedLogs: Number(logCount.rows[0]?.blocked_cnt ?? 0),
        totalBilledTokens: Number(logCount.rows[0]?.total_tokens ?? 0),
        totalEstimatedCostUsd: Number(logCount.rows[0]?.total_est_cost ?? 0),
      };
    });

    const passed =
      fulfilledCount === 3 &&
      quotaRejectedCount === 7 &&
      dbStats.settledReservations === 3 &&
      dbStats.quotaBlockedLogs === 7 &&
      dbStats.totalBilledTokens <= 20000 &&
      dbStats.totalEstimatedCostUsd === 0;

    checks.push({
      name: 'test_1_concurrency_atomic_quota',
      passed,
      details: { fulfilledCount, quotaRejectedCount, ...dbStats },
    });
  } catch (err) {
    checks.push({
      name: 'test_1_concurrency_atomic_quota',
      passed: false,
      details: {},
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // ==================== TEST 2: TIMEOUT -> UNCERTAIN_HOLD (25H) + RECONCILIATION ====================
  try {
    const user = await createIsolatedTestUser('m3_timeout');
    const logicalKey = `m3:timeout:${user.id}:1`;

    let timeoutStatusCode = 0;
    try {
      await executeViaAiGateway<string>({
        verifiedUserId: user.id,
        logicalKey,
        operationType: 'classify',
        modelId: GEMINI_MODELS.FAST_LITE,
        estimatedInputTokens: 3500,
        estimatedOutputTokens: 1500,
        execute: async () => {
          const abortErr = new Error('Simulated upstream timeout');
          abortErr.name = 'AbortError';
          throw abortErr;
        },
      });
    } catch (err) {
      if (err instanceof AiGatewayError) timeoutStatusCode = err.statusCode;
    }

    // Backdate reservation by 25 hours via admin/migrator and verify computeQuotaWindow NEVER expires uncertain_hold
    const opRow = await withUserTransaction(user.id, 'metering', async ({ client }) => {
      const r = await client.query<{ id: string }>(
        'SELECT id FROM ai_operations WHERE owner_id = app_current_user_id() AND logical_key = $1',
        [logicalKey]
      );
      return r.rows[0];
    });
    if (!opRow) throw new Error('Expected ai_operations row after timeout');

    await withRoleTransaction('migrator', async ({ client }) => {
      await client.query("SELECT set_config('app.current_user_id', $1, true)", [user.id]);
      await client.query(
        `UPDATE ai_quota_reservations
         SET created_at = now() - interval '25 hours'
         WHERE owner_id = app_current_user_id() AND operation_id = $1::uuid`,
        [opRow.id]
      );
    });

    const windowAfter25h = await postgresMirqahStore.computeQuotaWindow(user.id);

    const beforeReconcile = await withUserTransaction(user.id, 'metering', async ({ client }) => {
      const rRes = await client.query<{ status: string; expires_at: unknown }>(
        `SELECT status, expires_at FROM ai_quota_reservations
         WHERE owner_id = app_current_user_id() AND operation_id = $1::uuid`,
        [opRow.id]
      );
      const lRes = await client.query<{
        usage_certainty: string;
        input_tokens_total: unknown;
        output_tokens_total: unknown;
        unconfirmed_reserved_tokens: number | null;
      }>(
        `SELECT usage_certainty, input_tokens_total, output_tokens_total, unconfirmed_reserved_tokens
         FROM ai_usage_logs
         WHERE owner_id = app_current_user_id() AND operation_id = $1::uuid`,
        [opRow.id]
      );
      return { res: rRes.rows[0], log: lRes.rows[0] };
    });

    // Retry before reconciliation MUST be blocked (409 NEEDS_RECONCILIATION)
    let retryBlockedCode = '';
    try {
      await executeViaAiGateway<string>({
        verifiedUserId: user.id,
        logicalKey,
        operationType: 'classify',
        modelId: GEMINI_MODELS.FAST_LITE,
        estimatedInputTokens: 3500,
        estimatedOutputTokens: 1500,
        execute: async () => ({ result: 'should-not-run' }),
      });
    } catch (err) {
      if (err instanceof AiGatewayError) retryBlockedCode = err.code;
    }

    // Explicit audited reconciliation via PostgreSQL reconcile_uncertain_ai_operation
    const reconciled = await postgresMirqahStore.reconcileUncertainOperation(user.id, {
      operationId: opRow.id,
      resolution: 'reconciled_consumed',
      reconciledBy: 'ops_verifier@mirqah.test',
      reconciliationNote: 'Verified provider billing record in Milestone 3 acceptance test',
      resumeOperation: false,
    });

    const auditLogs = await postgresMirqahStore.listAuditLogs(user.id, 20);
    const hasReconcileAudit = auditLogs.some(
      (a) => a.action === 'reconcile_timeout' && a.actorType === 'admin_reconciliation' && a.entityId === opRow.id
    );

    const passed =
      timeoutStatusCode === 504 &&
      windowAfter25h.uncertainHoldCount === 1 &&
      beforeReconcile.res?.status === 'uncertain_hold' &&
      beforeReconcile.res?.expires_at === null &&
      beforeReconcile.log?.usage_certainty === 'unknown_timeout' &&
      beforeReconcile.log?.input_tokens_total === null &&
      beforeReconcile.log?.output_tokens_total === null &&
      Number(beforeReconcile.log?.unconfirmed_reserved_tokens) === 5000 &&
      retryBlockedCode === 'NEEDS_RECONCILIATION' &&
      reconciled.outNewReservationStatus === 'reconciled_consumed' &&
      reconciled.outNewOperationStatus === 'failed_terminal' &&
      hasReconcileAudit;

    checks.push({
      name: 'test_2_timeout_uncertain_hold_and_reconciliation',
      passed,
      details: {
        timeoutStatusCode,
        uncertainHoldCountAfter25h: windowAfter25h.uncertainHoldCount,
        reservationStatusAfter25h: beforeReconcile.res?.status,
        expiresAtIsNull: beforeReconcile.res?.expires_at === null,
        logCertainty: beforeReconcile.log?.usage_certainty,
        logInputTokensNull: beforeReconcile.log?.input_tokens_total === null,
        unconfirmedReservedTokens: beforeReconcile.log?.unconfirmed_reserved_tokens,
        retryBlockedCode,
        reconciled,
        hasReconcileAudit,
      },
    });
  } catch (err) {
    checks.push({
      name: 'test_2_timeout_uncertain_hold_and_reconciliation',
      passed: false,
      details: {},
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // ==================== TEST 3: HTTP 429 WITH AND WITHOUT usageMetadata ====================
  try {
    const user = await createIsolatedTestUser('m3_429');

    // (a) 429 without usageMetadata -> NULL totals + provider_rejected_unconfirmed_zero + reservation released -> attempt 2 succeeds
    const keyNoMeta = `m3:429:nometa:${user.id}`;
    try {
      await executeViaAiGateway<string>({
        verifiedUserId: user.id,
        logicalKey: keyNoMeta,
        operationType: 'classify',
        modelId: GEMINI_MODELS.FAST_LITE,
        estimatedInputTokens: 1000,
        estimatedOutputTokens: 500,
        execute: async () => {
          throw Object.assign(new Error('RESOURCE_EXHAUSTED'), { status: 429 });
        },
      });
    } catch {
      // Expected 429
    }

    // Attempt 2 succeeds on same logicalKey
    const retryResult = await executeViaAiGateway<string>({
      verifiedUserId: user.id,
      logicalKey: keyNoMeta,
      operationType: 'classify',
      modelId: GEMINI_MODELS.FAST_LITE,
      estimatedInputTokens: 1000,
      estimatedOutputTokens: 500,
      execute: async () => ({
        result: 'attempt-2-ok',
        usageMetadata: { promptTokenCount: 950, candidatesTokenCount: 250 },
      }),
    });

    // (b) 429 WITH usageMetadata -> confirmed_provider (1200 tokens) + reservation settled (NOT released!)
    const keyWithMeta = `m3:429:withmeta:${user.id}`;
    try {
      await executeViaAiGateway<string>({
        verifiedUserId: user.id,
        logicalKey: keyWithMeta,
        operationType: 'classify',
        modelId: GEMINI_MODELS.FAST_LITE,
        estimatedInputTokens: 1500,
        estimatedOutputTokens: 500,
        execute: async () => {
          throw Object.assign(new Error('RESOURCE_EXHAUSTED'), {
            status: 429,
            usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 0 },
          });
        },
      });
    } catch {
      // Expected 429
    }

    const db429 = await withUserTransaction(user.id, 'metering', async ({ client }) => {
      const noMetaRows = await client.query<{
        attempt_no: number;
        usage_certainty: string;
        input_tokens_total: number | null;
        output_tokens_total: number | null;
        res_status: string;
      }>(
        `SELECT a.attempt_no, l.usage_certainty, l.input_tokens_total, l.output_tokens_total, r.status AS res_status
         FROM ai_operations o
         JOIN ai_operation_attempts a ON a.owner_id = o.owner_id AND a.operation_id = o.id
         JOIN ai_usage_logs l ON l.owner_id = a.owner_id AND l.attempt_id = a.id
         JOIN ai_quota_reservations r ON r.owner_id = a.owner_id AND r.attempt_id = a.id
         WHERE o.owner_id = app_current_user_id() AND o.logical_key = $1
         ORDER BY a.attempt_no ASC`,
        [keyNoMeta]
      );
      const withMetaRows = await client.query<{
        usage_certainty: string;
        input_tokens_total: number | null;
        res_status: string;
      }>(
        `SELECT l.usage_certainty, l.input_tokens_total, r.status AS res_status
         FROM ai_operations o
         JOIN ai_operation_attempts a ON a.owner_id = o.owner_id AND a.operation_id = o.id
         JOIN ai_usage_logs l ON l.owner_id = a.owner_id AND l.attempt_id = a.id
         JOIN ai_quota_reservations r ON r.owner_id = a.owner_id AND r.attempt_id = a.id
         WHERE o.owner_id = app_current_user_id() AND o.logical_key = $1`,
        [keyWithMeta]
      );
      return { noMeta: noMetaRows.rows, withMeta: withMetaRows.rows[0] };
    });

    const a1 = db429.noMeta[0];
    const a2 = db429.noMeta[1];
    const wm = db429.withMeta;

    const passed =
      retryResult === 'attempt-2-ok' &&
      a1?.attempt_no === 1 &&
      a1?.usage_certainty === 'provider_rejected_unconfirmed_zero' &&
      a1?.input_tokens_total === null &&
      a1?.output_tokens_total === null &&
      a1?.res_status === 'released' &&
      a2?.attempt_no === 2 &&
      a2?.usage_certainty === 'confirmed_provider' &&
      a2?.res_status === 'settled' &&
      wm?.usage_certainty === 'confirmed_provider' &&
      wm?.input_tokens_total === 1200 &&
      wm?.res_status === 'settled';

    checks.push({
      name: 'test_3_http_429_with_and_without_usage',
      passed,
      details: { attempt1NoMeta: a1, attempt2Retry: a2, withMeta429: wm },
    });
  } catch (err) {
    checks.push({
      name: 'test_3_http_429_with_and_without_usage',
      passed: false,
      details: {},
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // ==================== TEST 4: WORKER LEASE CONTENTION + EXPIRY + FENCING TOKEN ====================
  try {
    const user = await createIsolatedTestUser('m3_fence');
    const src = await postgresMirqahStore.createSource(user.id, {
      title: 'مصدر اختبار قفل الطابور',
      sourceType: 'manual_entry',
      privacyMode: 'local_only_no_ai',
    });
    const enqueued = await postgresMirqahStore.enqueueIngestionJob(user.id, src.id, null);

    // Two workers race concurrently for the same queued job
    const [claimA, claimB] = await Promise.all([
      postgresMirqahStore.claimNextIngestionJob('m3-worker-A', 180),
      postgresMirqahStore.claimNextIngestionJob('m3-worker-B', 180),
    ]);

    const firstWinner = claimA?.id === enqueued.id ? claimA : claimB?.id === enqueued.id ? claimB : null;
    const claimedBothSameJob = claimA?.id === enqueued.id && claimB?.id === enqueued.id;
    if (!firstWinner || !firstWinner.leaseToken) {
      throw new Error('Expected one worker to claim the enqueued job');
    }
    const staleLeaseToken = firstWinner.leaseToken;

    // Simulate Worker A crash: expire lease_expires_at in the past via migrator
    await withRoleTransaction('migrator', async ({ client }) => {
      await client.query("SELECT set_config('app.current_user_id', $1, true)", [user.id]);
      await client.query(
        `UPDATE ingestion_jobs
         SET lease_expires_at = now() - interval '5 minutes'
         WHERE owner_id = app_current_user_id() AND id = $1::uuid`,
        [enqueued.id]
      );
    });

    // Worker B recovers the expired lease
    const recovered = await postgresMirqahStore.claimNextIngestionJob('m3-worker-B', 180);
    if (!recovered || recovered.id !== enqueued.id || !recovered.leaseToken) {
      throw new Error('Worker B failed to recover expired lease');
    }
    const freshLeaseToken = recovered.leaseToken;

    // Stale Worker A tries to advance checkpoint and finalize using stale lease token -> MUST FAIL
    const staleAdvanceOk = await postgresMirqahStore.advanceIngestionCheckpoint(
      user.id,
      enqueued.id,
      staleLeaseToken,
      'chunk',
      50,
      { staleAttempt: true }
    );
    const staleFinalizeOk = await postgresMirqahStore.finalizeIngestionTurn(
      user.id,
      enqueued.id,
      staleLeaseToken,
      'completed',
      null
    );

    // Worker B completes cleanly using fresh lease token -> MUST SUCCEED
    const freshFinalizeOk = await postgresMirqahStore.finalizeIngestionTurn(
      user.id,
      enqueued.id,
      freshLeaseToken,
      'completed',
      null
    );

    const passed =
      !claimedBothSameJob &&
      recovered.recoveryCount === 1 &&
      freshLeaseToken !== staleLeaseToken &&
      staleAdvanceOk === false &&
      staleFinalizeOk === false &&
      freshFinalizeOk === true;

    checks.push({
      name: 'test_4_worker_lease_and_fencing_token',
      passed,
      details: {
        claimedBothSameJob,
        recoveryCount: recovered.recoveryCount,
        leaseTokenRotated: freshLeaseToken !== staleLeaseToken,
        staleAdvanceRejected: !staleAdvanceOk,
        staleFinalizeRejected: !staleFinalizeOk,
        freshFinalizeSucceeded: freshFinalizeOk,
      },
    });
  } catch (err) {
    checks.push({
      name: 'test_4_worker_lease_and_fencing_token',
      passed: false,
      details: {},
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // ==================== TEST 5: PRIVACY LOCAL_ONLY_NO_AI HARD OVERRIDE ====================
  try {
    const user = await createIsolatedTestUser('m3_priv');
    const src = await postgresMirqahStore.createSource(user.id, {
      title: 'مخطوط خاص محلي فقط',
      sourceType: 'document',
      privacyMode: 'local_only_no_ai',
    });

    let outboundCalls = 0;
    let errorCode = '';
    let statusCode = 0;
    try {
      await executeViaAiGateway<string>({
        verifiedUserId: user.id,
        logicalKey: `m3:priv:${user.id}:1`,
        operationType: 'classify',
        modelId: GEMINI_MODELS.FAST_LITE,
        sourceId: src.id,
        estimatedInputTokens: 500,
        estimatedOutputTokens: 200,
        execute: async () => {
          outboundCalls += 1;
          return { result: 'should-never-execute' };
        },
      });
    } catch (err) {
      if (err instanceof AiGatewayError) {
        errorCode = err.code;
        statusCode = err.statusCode;
      }
    }

    const audits = await postgresMirqahStore.listAuditLogs(user.id, 20);
    const hasPrivacyAudit = audits.some((a) => a.action === 'privacy_block' && a.entityId === src.id);

    const passed =
      statusCode === 403 &&
      errorCode === 'PRIVACY_LOCAL_ONLY' &&
      outboundCalls === 0 &&
      hasPrivacyAudit;

    checks.push({
      name: 'test_5_privacy_local_only_override',
      passed,
      details: { statusCode, errorCode, outboundCalls, hasPrivacyAudit },
    });
  } catch (err) {
    checks.push({
      name: 'test_5_privacy_local_only_override',
      passed: false,
      details: {},
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // Clean up all synthetic verification accounts from Neon
  const cleanedTestUsersCount = await cleanupVerificationTestUsers();

  return {
    ok: checks.every((c) => c.passed),
    executedAt: new Date().toISOString(),
    checks,
    cleanedTestUsersCount,
  };
}
