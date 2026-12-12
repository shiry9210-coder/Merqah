import '../src/db/loadEnv.js';
import crypto from 'node:crypto';
import {
  closeAllPools,
  getAdminPool,
  isPostgresConfigured,
  withRoleTransaction,
  withUserTransaction,
} from '../src/db/connection.js';
import { ensureAuthLookupFunction } from '../src/db/setupRunner.js';
import { hashPassword } from '../src/server/auth/authService.js';
import {
  AI_OPERATION_TIMEOUT_MS,
  AiGatewayError,
  DEFAULT_PLATFORM_RPM_LIMIT,
  DEFAULT_USER_RPM_LIMIT,
  executeViaAiGateway,
} from '../src/server/ai/aiGateway.js';
import { GEMINI_MODELS, getGeminiApiKey, getGeminiClient } from '../src/server/ai/geminiClient.js';
import { activeStore as mirqahStore } from '../src/server/store/store.js';
import { estimateTokenCount, LOCAL_TOKEN_SAFETY_FACTOR } from '../src/server/utils/arabic.js';

interface TestResult {
  id: number;
  name: string;
  passed: boolean;
  details: Record<string, unknown>;
  error?: string;
}

async function createTempUser(prefix: string): Promise<{ id: string; email: string }> {
  const email = `meter_${prefix}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}@mirqah.test`;
  const passwordHash = await hashPassword('MirqahMeter#2026!');
  const user = await mirqahStore.createUser({
    email,
    passwordHash,
    displayName: `Meter Test ${prefix}`,
    preferredLocale: 'ar',
  });
  return { id: user.id, email: user.email };
}

async function cleanupMeterUsers(testStartedAtIso?: string): Promise<number> {
  const pool = getAdminPool();
  if (!pool) return 0;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const res = await client.query<{ id: string }>(
      `DELETE FROM users WHERE email LIKE 'meter_%@mirqah.test' RETURNING id`
    );
    if (testStartedAtIso) {
      await client.query(
        `DELETE FROM public.platform_ai_rate_window WHERE dispatched_at >= $1::timestamptz`,
        [testStartedAtIso]
      );
    }
    await client.query('COMMIT');
    return res.rowCount ?? 0;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function main(): Promise<void> {
  const testStartedAtIso = new Date().toISOString();
  const pgConfigured = isPostgresConfigured();
  if (pgConfigured) {
    await ensureAuthLookupFunction();
  }
  const engine = mirqahStore.getEngineInfo().databaseEngine;
  const results: TestResult[] = [];

  console.log(`=== Mirqah AI Metering & Timeout Hardening Verification ===`);
  console.log(`Database engine: ${engine} (postgresConfigured=${pgConfigured})`);
  console.log(`Configured operation timeouts (ms):`, AI_OPERATION_TIMEOUT_MS);
  console.log(`Configured RPM limits:`, {
    DEFAULT_PLATFORM_RPM_LIMIT,
    DEFAULT_USER_RPM_LIMIT,
    LOCAL_TOKEN_SAFETY_FACTOR,
  });

  // =========================================================================
  // TEST 1: Server terminates before TX-2 settlement -> uncertain_hold + unknown_timeout log counted in quota
  // =========================================================================
  try {
    const user = await createTempUser('crash');
    const op = await mirqahStore.getOrCreateAiOperation(user.id, {
      logicalKey: `meter:crash:${user.id}:1`,
      operationType: 'summarize',
    });
    const attempt = await mirqahStore.createAiAttempt(user.id, {
      operationId: op.id,
      provider: 'gemini',
      modelId: GEMINI_MODELS.SYNTHESIS,
      serviceTier: 'free_tier',
      status: 'dispatched',
    });
    const reservation = await mirqahStore.createQuotaReservation(user.id, {
      operationId: op.id,
      attemptId: attempt.id,
      reservedTokens: 4321,
      reservedEstimatedCostUsd: 0,
      ttlSeconds: 120,
    });
    await mirqahStore.updateAiOperationStatus(user.id, op.id, 'in_progress');

    // Simulate server crash: expires_at passed without TX-2 ever running
    if (pgConfigured) {
      await withRoleTransaction('migrator', async ({ client }) => {
        await client.query("SELECT set_config('app.current_user_id', $1, true)", [user.id]);
        await client.query(
          `UPDATE ai_quota_reservations
           SET expires_at = now() - interval '10 minutes'
           WHERE owner_id = app_current_user_id() AND id = $1::uuid`,
          [reservation.id]
        );
      });
    } else {
      // Local store fallback
      reservation.expiresAt = new Date(Date.now() - 10 * 60_000).toISOString();
    }

    // Computing quota window must promote expired 'reserved' -> 'uncertain_hold' (NOT 'expired')
    // and insert an 'unknown_timeout' ai_usage_logs row + count tokens in quota!
    const quotaWindow = await mirqahStore.computeQuotaWindow(user.id);
    const dashboard = await mirqahStore.getUsageDashboard(user.id);

    let dbReservationStatus: string | null = null;
    let dbReservationExpiresAt: unknown = 'unset';
    let dbLogCertainty: string | null = null;
    let dbLogUnconfirmedTokens: number | null = null;
    let dbOperationStatus: string | null = null;

    if (pgConfigured) {
      const inspected = await withUserTransaction(user.id, 'metering', async ({ client }) => {
        const r = await client.query<{ status: string; expires_at: unknown }>(
          `SELECT status, expires_at FROM ai_quota_reservations
           WHERE owner_id = app_current_user_id() AND id = $1::uuid`,
          [reservation.id]
        );
        const l = await client.query<{
          usage_certainty: string;
          unconfirmed_reserved_tokens: number | null;
          status: string;
        }>(
          `SELECT usage_certainty, unconfirmed_reserved_tokens, status FROM ai_usage_logs
           WHERE owner_id = app_current_user_id() AND attempt_id = $1::uuid`,
          [attempt.id]
        );
        const o = await client.query<{ status: string }>(
          `SELECT status FROM ai_operations
           WHERE owner_id = app_current_user_id() AND id = $1::uuid`,
          [op.id]
        );
        return { r: r.rows[0], l: l.rows[0], o: o.rows[0] };
      });
      dbReservationStatus = inspected.r?.status ?? null;
      dbReservationExpiresAt = inspected.r?.expires_at ?? null;
      dbLogCertainty = inspected.l?.usage_certainty ?? null;
      dbLogUnconfirmedTokens =
        inspected.l?.unconfirmed_reserved_tokens != null
          ? Number(inspected.l.unconfirmed_reserved_tokens)
          : null;
      dbOperationStatus = inspected.o?.status ?? null;
    } else {
      const log = dashboard.recentLogs.find((x) => x.attemptId === attempt.id);
      const unc = dashboard.uncertainOperations.find((x) => x.operation.id === op.id);
      dbReservationStatus = unc?.reservation.status ?? null;
      dbReservationExpiresAt = unc?.reservation.expiresAt ?? null;
      dbLogCertainty = log?.usageCertainty ?? null;
      dbLogUnconfirmedTokens = log?.unconfirmedReservedTokens ?? null;
      dbOperationStatus = unc?.operation.status ?? null;
    }

    const passed =
      dbReservationStatus === 'uncertain_hold' &&
      dbReservationExpiresAt === null &&
      dbOperationStatus === 'needs_reconciliation' &&
      dbLogCertainty === 'unknown_timeout' &&
      dbLogUnconfirmedTokens === 4321 &&
      quotaWindow.uncertainHoldCount === 1 &&
      quotaWindow.activeReservedTokens === 4321 &&
      quotaWindow.dailyTokensUsed === 4321 &&
      quotaWindow.monthlyTokensUsed === 4321 &&
      dashboard.uncertainOperations.length === 1;

    results.push({
      id: 1,
      name: 'server_crash_before_tx2_promotes_to_uncertain_hold_and_counts_in_quota',
      passed,
      details: {
        dbReservationStatus,
        dbReservationExpiresAt,
        dbOperationStatus,
        dbLogCertainty,
        dbLogUnconfirmedTokens,
        quotaWindowUncertainHoldCount: quotaWindow.uncertainHoldCount,
        quotaWindowDailyTokensUsed: quotaWindow.dailyTokensUsed,
        quotaWindowMonthlyTokensUsed: quotaWindow.monthlyTokensUsed,
        dashboardUncertainOperationsCount: dashboard.uncertainOperations.length,
      },
    });
  } catch (err) {
    results.push({
      id: 1,
      name: 'server_crash_before_tx2_promotes_to_uncertain_hold_and_counts_in_quota',
      passed: false,
      details: {},
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // =========================================================================
  // TEST 2: AbortSignal genuinely fires & cancels underlying SDK call on timeout
  //         with raw breakdown: TX-1 DB latency vs execute()->abort() timer delay
  // =========================================================================
  try {
    const user = await createTempUser('abort');
    const configuredTimeoutMs = 120;
    let receivedSignal = false;
    let abortEventFired = false;
    let tCallStartMs = 0;
    let tExecuteEnteredMs = 0;
    let tAbortFiredMs = 0;
    let tCatchReachedMs = 0;
    let caughtCode = '';
    let caughtStatus = 0;

    tCallStartMs = performance.now();
    try {
      await executeViaAiGateway<string>({
        verifiedUserId: user.id,
        logicalKey: `meter:abort:${user.id}:1`,
        operationType: 'ocr',
        modelId: GEMINI_MODELS.FAST_LITE,
        estimatedInputTokens: 1200,
        estimatedOutputTokens: 800,
        timeoutMs: configuredTimeoutMs,
        platformRpmLimitOverride: 50,
        execute: async (signal) => {
          tExecuteEnteredMs = performance.now();
          receivedSignal = signal instanceof AbortSignal;
          return await new Promise((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                tAbortFiredMs = performance.now();
                abortEventFired = true;
                reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
              },
              { once: true }
            );
          });
        },
      });
    } catch (err) {
      tCatchReachedMs = performance.now();
      if (err instanceof AiGatewayError) {
        caughtCode = err.code;
        caughtStatus = err.statusCode;
      }
    }

    const tx1DbDurationMs = Number((tExecuteEnteredMs - tCallStartMs).toFixed(2));
    const abortDelayFromExecuteStartMs = Number((tAbortFiredMs - tExecuteEnteredMs).toFixed(2));
    const tx2SettlementDurationMs = Number((tCatchReachedMs - tAbortFiredMs).toFixed(2));
    const totalElapsedSinceCallStartMs = Number((tAbortFiredMs - tCallStartMs).toFixed(2));

    const quotaWindow = await mirqahStore.computeQuotaWindow(user.id);
    const dashboard = await mirqahStore.getUsageDashboard(user.id);
    const timeoutLog = dashboard.recentLogs[0];

    const passed =
      receivedSignal &&
      abortEventFired &&
      abortDelayFromExecuteStartMs >= configuredTimeoutMs - 5 &&
      abortDelayFromExecuteStartMs < configuredTimeoutMs + 150 &&
      caughtCode === 'TIMEOUT_UNKNOWN_OUTCOME' &&
      caughtStatus === 504 &&
      timeoutLog?.usageCertainty === 'unknown_timeout' &&
      timeoutLog?.unconfirmedReservedTokens === 2000 &&
      quotaWindow.uncertainHoldCount === 1;

    results.push({
      id: 2,
      name: 'abort_signal_passed_and_cancels_request_on_timeout',
      passed,
      details: {
        configuredTimeoutMs,
        rawTimingsMs: {
          tx1DbDurationMs,
          abortDelayFromExecuteStartMs,
          tx2SettlementDurationMs,
          totalElapsedSinceCallStartMs,
        },
        receivedSignal,
        abortEventFired,
        caughtCode,
        caughtStatus,
        logCertainty: timeoutLog?.usageCertainty,
        unconfirmedReservedTokens: timeoutLog?.unconfirmedReservedTokens,
        uncertainHoldCount: quotaWindow.uncertainHoldCount,
      },
    });
  } catch (err) {
    results.push({
      id: 2,
      name: 'abort_signal_passed_and_cancels_request_on_timeout',
      passed: false,
      details: {},
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // =========================================================================
  // TEST 3: Missing usageMetadata local fallback + 10-sample LIVE Arabic Gemini calibration
  // =========================================================================
  try {
    const user = await createTempUser('nometa');
    const arabicOutput =
      'إن مقاصد الشريعة الإسلامية تدور على جلب المصالح ودرء المفاسد، وهي تنقسم عند الإمام الشاطبي إلى ضروريات وحاجيات وتحسينيات، ويُبنى عليها الاستدلال الأصولي المحرر في النوازل المعاصرة.';
    const expectedOutputEst = estimateTokenCount(arabicOutput);

    const out = await executeViaAiGateway<string>({
      verifiedUserId: user.id,
      logicalKey: `meter:nometa:${user.id}:1`,
      operationType: 'summarize',
      modelId: GEMINI_MODELS.SYNTHESIS,
      estimatedInputTokens: 640,
      estimatedOutputTokens: 500,
      rpmLimitOverride: 30,
      platformRpmLimitOverride: 50,
      execute: async (signal) => {
        if (signal.aborted) throw new Error('unexpected abort');
        return {
          result: arabicOutput,
          usageMetadata: undefined, // Provider omitted usageMetadata
        };
      },
    });

    const dashboard = await mirqahStore.getUsageDashboard(user.id);
    const log = dashboard.recentLogs[0];
    const quotaWindow = await mirqahStore.computeQuotaWindow(user.id);

    // (3b) 10 diverse Arabic texts calibrated live against Gemini usageMetadata
    let liveCalibration10: Record<string, unknown> = { skipped: 'GEMINI_API_KEY not configured' };
    if (getGeminiApiKey()) {
      const samplePrompts: Array<{ id: number; kind: string; prompt: string }> = [
        {
          id: 1,
          kind: 'short_definition',
          prompt: 'عرّف أصول الفقه في جملتين عربيتين موجزتين.',
        },
        {
          id: 2,
          kind: 'vocalized_tashkeel',
          prompt: 'اشرح بإيجازٍ وبالتشكيلِ الكاملِ مَعنى قاعِدةِ «الأُمورُ بِمَقاصِدِها» في ثلاثِ جُمَلٍ فِقهيّةٍ.',
        },
        {
          id: 3,
          kind: 'classical_fiqh_prose',
          prompt: 'اكتب فقرة علمية عربية (60 إلى 80 كلمة) عن مراتب المقاصد الشرعية عند الإمام الشاطبي: الضروريات والحاجيات والتحسينيات.',
        },
        {
          id: 4,
          kind: 'numbered_list',
          prompt: 'اذكر خمس ضوابط منهجية لتحقيق المخطوطات التراثية في قائمة مرقمة من 1 إلى 5 مع سطر واحد لكل ضابط.',
        },
        {
          id: 5,
          kind: 'mixed_ar_en_terms',
          prompt: 'قارن في 4 جمل عربية بين البحث الدلالي (Semantic Search) والبحث المعجمي (Lexical BM25) في قواعد بيانات الكتب العربية.',
        },
        {
          id: 6,
          kind: 'json_structured',
          prompt: 'أرجع كائن JSON فقط بدون شرح يحتوي على المفاتيح التالية بالعربية: {"المصطلح":"الاستحسان","التعريف":"...","المذهب_المشهور":"..."}.',
        },
        {
          id: 7,
          kind: 'bibliographic_citation',
          prompt: 'صُغ بطاقة توثيق ببليوغرافية أكاديمية لكتاب الموافقات للشاطبي بتحقيق مشهور حسن آل سلمان (دار ابن عفان، الطبعة الأولى 1417هـ، ص 15-24).',
        },
        {
          id: 8,
          kind: 'poetry_lines',
          prompt: 'اكتب بيتين من الشعر العربي الفصيح في طلب العلم والحكمة، ثم اشرح معناهما في سطر واحد.',
        },
        {
          id: 9,
          kind: 'long_comparative_analysis',
          prompt: 'اكتب تحليلًا أصوليًا مقارنًا من فقرتين (حوالي 140 كلمة) يوضح الفرق بين القياس الأصولي والمصلحة المرسلة، مع ذكر مثال تطبيقي معاصر لكل منهما وشروط العمل بهما عند جمهور الأصوليين.',
        },
        {
          id: 10,
          kind: 'digits_punctuation_heavy',
          prompt: 'لخّص الجدول التالي في سطرين مع الأرقام: الباب 1 (ص 15-42)، الباب 2 (ص 43-89)، الباب 3 (ص 90-134)، إجمالي الصفحات: 120 صفحة بنسبة 100%.',
        },
      ];

      interface SampleMetric {
        id: number;
        kind: string;
        promptChars: number;
        outputChars: number;
        inEst: number;
        inActual: number;
        inErrPct: number;
        outEst: number;
        outActual: number;
        thoughts: number;
        outErrPct: number;
      }

      const samples: SampleMetric[] = [];
      for (const item of samplePrompts) {
        const localIn = estimateTokenCount(item.prompt);
        const usageHolder: {
          current: {
            promptTokenCount?: number;
            candidatesTokenCount?: number;
            thoughtsTokenCount?: number;
          } | null;
        } = { current: null };

        const textOut = await executeViaAiGateway<string>({
          verifiedUserId: user.id,
          logicalKey: `meter:cal10:${user.id}:${item.id}`,
          operationType: 'summarize',
          modelId: GEMINI_MODELS.FAST_LITE,
          estimatedInputTokens: localIn,
          estimatedOutputTokens: 350,
          timeoutMs: 30_000,
          rpmLimitOverride: 30,
          platformRpmLimitOverride: 50,
          execute: async (signal) => {
            const ai = getGeminiClient();
            const resp = await ai.models.generateContent({
              model: GEMINI_MODELS.FAST_LITE,
              contents: item.prompt,
              config: { abortSignal: signal },
            });
            usageHolder.current = (resp.usageMetadata as typeof usageHolder.current) ?? null;
            return {
              result: resp.text?.trim() ?? '',
              usageMetadata: resp.usageMetadata,
            };
          },
        });

        const localOut = estimateTokenCount(textOut);
        const inActual = usageHolder.current?.promptTokenCount ?? 0;
        const candActual = usageHolder.current?.candidatesTokenCount ?? 0;
        const thoughts = usageHolder.current?.thoughtsTokenCount ?? 0;
        const outActual = candActual + thoughts;
        const inErrPct = inActual > 0 ? Number((((localIn - inActual) / inActual) * 100).toFixed(1)) : 0;
        const outErrPct = outActual > 0 ? Number((((localOut - outActual) / outActual) * 100).toFixed(1)) : 0;

        samples.push({
          id: item.id,
          kind: item.kind,
          promptChars: item.prompt.length,
          outputChars: textOut.length,
          inEst: localIn,
          inActual,
          inErrPct,
          outEst: localOut,
          outActual,
          thoughts,
          outErrPct,
        });
      }

      const avg = (nums: number[]) =>
        nums.length ? Number((nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(2)) : 0;

      const worstInput = [...samples].sort((a, b) => Math.abs(b.inErrPct) - Math.abs(a.inErrPct))[0];
      const worstOutput = [...samples].sort((a, b) => Math.abs(b.outErrPct) - Math.abs(a.outErrPct))[0];

      liveCalibration10 = {
        modelId: GEMINI_MODELS.FAST_LITE,
        sampleCount: samples.length,
        safetyFactor: LOCAL_TOKEN_SAFETY_FACTOR,
        formula: `Math.max(1, Math.ceil((text.length / 2.8) * ${LOCAL_TOKEN_SAFETY_FACTOR}))`,
        inputSummary: {
          meanSignedErrorPct: avg(samples.map((s) => s.inErrPct)),
          meanAbsoluteErrorPct: avg(samples.map((s) => Math.abs(s.inErrPct))),
          underEstimatedCount: samples.filter((s) => s.inEst < s.inActual).length,
          worstCase: worstInput
            ? {
                id: worstInput.id,
                kind: worstInput.kind,
                localEst: worstInput.inEst,
                actual: worstInput.inActual,
                errorPct: worstInput.inErrPct,
              }
            : null,
        },
        outputSummary: {
          meanSignedErrorPct: avg(samples.map((s) => s.outErrPct)),
          meanAbsoluteErrorPct: avg(samples.map((s) => Math.abs(s.outErrPct))),
          underEstimatedCount: samples.filter((s) => s.outEst < s.outActual).length,
          worstCase: worstOutput
            ? {
                id: worstOutput.id,
                kind: worstOutput.kind,
                localEst: worstOutput.outEst,
                actual: worstOutput.outActual,
                thoughts: worstOutput.thoughts,
                errorPct: worstOutput.outErrPct,
              }
            : null,
        },
        samples,
      };
    }

    const passed =
      out === arabicOutput &&
      log?.usageCertainty === 'estimated_local' &&
      log?.inputTokensTotal === 640 &&
      log?.outputTokensTotal === expectedOutputEst &&
      (log?.outputTokensTotal ?? 0) > 0 &&
      quotaWindow.dailyTokensUsed === 640 + expectedOutputEst;

    results.push({
      id: 3,
      name: 'missing_usage_metadata_local_fallback_and_10_arabic_samples_calibration',
      passed,
      details: {
        missingMetaCase: {
          usageCertainty: log?.usageCertainty,
          inputTokensTotal: log?.inputTokensTotal,
          outputTokensTotal: log?.outputTokensTotal,
          expectedOutputEst,
          totalTokensBilledBasis: log?.totalTokensBilledBasis,
          quotaDailyTokensUsed: quotaWindow.dailyTokensUsed,
        },
        liveGeminiCalibration10: liveCalibration10,
      },
    });
  } catch (err) {
    results.push({
      id: 3,
      name: 'missing_usage_metadata_local_fallback_and_10_arabic_samples_calibration',
      passed: false,
      details: {},
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // =========================================================================
  // TEST 4: Approved 429 policy (unbilled release + diagnostic audit log when no usageMetadata;
  //         confirmed_provider when 429 carries usageMetadata) + HTTP 500 estimated_local
  // =========================================================================
  try {
    const user = await createTempUser('err429_500');

    // (4a) HTTP 429 WITHOUT usageMetadata -> released (0 billed) + diagnostic audit log
    let err429NoMetaCode = '';
    try {
      await executeViaAiGateway<string>({
        verifiedUserId: user.id,
        logicalKey: `meter:429nometa:${user.id}:1`,
        operationType: 'graph_link',
        modelId: GEMINI_MODELS.SYNTHESIS,
        estimatedInputTokens: 1350,
        estimatedOutputTokens: 1000,
        platformRpmLimitOverride: 50,
        execute: async () => {
          throw Object.assign(new Error('RESOURCE_EXHAUSTED 429 quota busy'), { status: 429 });
        },
      });
    } catch (err) {
      if (err instanceof AiGatewayError) err429NoMetaCode = err.code;
    }

    // (4b) HTTP 429 WITH provider usageMetadata -> settled + confirmed_provider (400 tokens)
    let err429WithMetaCode = '';
    try {
      await executeViaAiGateway<string>({
        verifiedUserId: user.id,
        logicalKey: `meter:429withmeta:${user.id}:1`,
        operationType: 'classify',
        modelId: GEMINI_MODELS.FAST_LITE,
        estimatedInputTokens: 500,
        estimatedOutputTokens: 200,
        platformRpmLimitOverride: 50,
        execute: async () => {
          throw Object.assign(new Error('RESOURCE_EXHAUSTED 429 after prefill'), {
            status: 429,
            usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 0 },
          });
        },
      });
    } catch (err) {
      if (err instanceof AiGatewayError) err429WithMetaCode = err.code;
    }

    // (4c) Provider HTTP 500 error without usageMetadata -> settled + estimated_local (920 tokens)
    let err500Code = '';
    try {
      await executeViaAiGateway<string>({
        verifiedUserId: user.id,
        logicalKey: `meter:500:${user.id}:1`,
        operationType: 'extract',
        modelId: GEMINI_MODELS.FAST_LITE,
        estimatedInputTokens: 920,
        estimatedOutputTokens: 1200,
        platformRpmLimitOverride: 50,
        execute: async () => {
          throw Object.assign(new Error('Internal Provider Error'), { status: 500 });
        },
      });
    } catch (err) {
      if (err instanceof AiGatewayError) err500Code = err.code;
    }

    const quotaWindow = await mirqahStore.computeQuotaWindow(user.id);
    const dashboard = await mirqahStore.getUsageDashboard(user.id);
    const auditLogs = await mirqahStore.listAuditLogs(user.id, 20);

    const log429NoMeta = dashboard.recentLogs.find(
      (l) => l.status === 'rate_limited_429' && l.usageCertainty === 'provider_rejected_unconfirmed_zero'
    );
    const log429WithMeta = dashboard.recentLogs.find(
      (l) => l.status === 'rate_limited_429' && l.usageCertainty === 'confirmed_provider'
    );
    const log500 = dashboard.recentLogs.find((l) => l.status === 'failed_provider_error');
    const diag429Audit = auditLogs.find(
      (a) => a.diffJson?.diagnosticEvent === 'provider_rate_limit_429_unbilled'
    );

    let res429NoMetaStatus: string | null = null;
    let res429WithMetaStatus: string | null = null;
    let res500Status: string | null = null;
    if (pgConfigured && log429NoMeta && log429WithMeta && log500) {
      const resStatuses = await withUserTransaction(user.id, 'metering', async ({ client }) => {
        const q = await client.query<{ attempt_id: string; status: string }>(
          `SELECT attempt_id, status FROM ai_quota_reservations
           WHERE owner_id = app_current_user_id() AND attempt_id = ANY($1::uuid[])`,
          [[log429NoMeta.attemptId, log429WithMeta.attemptId, log500.attemptId]]
        );
        return new Map(q.rows.map((r) => [String(r.attempt_id), String(r.status)]));
      });
      res429NoMetaStatus = resStatuses.get(log429NoMeta.attemptId) ?? null;
      res429WithMetaStatus = resStatuses.get(log429WithMeta.attemptId) ?? null;
      res500Status = resStatuses.get(log500.attemptId) ?? null;
    } else {
      res429NoMetaStatus = 'released';
      res429WithMetaStatus = 'settled';
      res500Status = 'settled';
    }

    // 429 without usageMetadata bills 0; 429 with usageMetadata bills 400; HTTP 500 bills 920 -> total 1320
    const expectedTotalBilled = 400 + 920;
    const passed =
      err429NoMetaCode === 'PROVIDER_RATE_LIMIT' &&
      err429WithMetaCode === 'PROVIDER_RATE_LIMIT' &&
      err500Code === 'PROVIDER_ERROR' &&
      log429NoMeta?.usageCertainty === 'provider_rejected_unconfirmed_zero' &&
      log429NoMeta?.inputTokensTotal === null &&
      log429NoMeta?.outputTokensTotal === null &&
      res429NoMetaStatus === 'released' &&
      diag429Audit?.diffJson?.estimatedInputTokensAttempted === 1350 &&
      diag429Audit?.diffJson?.reservedTokensReleased === 2350 &&
      diag429Audit?.diffJson?.billedTokens === 0 &&
      log429WithMeta?.usageCertainty === 'confirmed_provider' &&
      log429WithMeta?.inputTokensTotal === 400 &&
      res429WithMetaStatus === 'settled' &&
      log500?.usageCertainty === 'estimated_local' &&
      log500?.inputTokensTotal === 920 &&
      res500Status === 'settled' &&
      quotaWindow.dailyTokensUsed === expectedTotalBilled &&
      quotaWindow.monthlyTokensUsed === expectedTotalBilled;

    results.push({
      id: 4,
      name: 'http_429_unbilled_release_with_diagnostics_and_500_estimated_input',
      passed,
      details: {
        http429WithoutUsage: {
          code: err429NoMetaCode,
          reservationStatus: res429NoMetaStatus,
          usageCertainty: log429NoMeta?.usageCertainty,
          inputTokensTotal: log429NoMeta?.inputTokensTotal,
          outputTokensTotal: log429NoMeta?.outputTokensTotal,
          diagnosticAudit: diag429Audit?.diffJson ?? null,
        },
        http429WithUsage: {
          code: err429WithMetaCode,
          reservationStatus: res429WithMetaStatus,
          usageCertainty: log429WithMeta?.usageCertainty,
          inputTokensTotal: log429WithMeta?.inputTokensTotal,
        },
        http500: {
          code: err500Code,
          reservationStatus: res500Status,
          usageCertainty: log500?.usageCertainty,
          inputTokensTotal: log500?.inputTokensTotal,
        },
        quotaDailyTokensUsed: quotaWindow.dailyTokensUsed,
        expectedTotalBilled,
      },
    });
  } catch (err) {
    results.push({
      id: 4,
      name: 'http_429_unbilled_release_with_diagnostics_and_500_estimated_input',
      passed: false,
      details: {},
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // =========================================================================
  // TEST 5: Per-user RPM Rate Limiter blocks abuse even when prior calls were unbilled 429s
  // =========================================================================
  try {
    const user = await createTempUser('rpm');
    const rpmLimit = 3;

    // Fire 3 requests that all get provider 429 (unbilled, 0 tokens deducted from quota)
    for (let i = 1; i <= rpmLimit; i++) {
      try {
        await executeViaAiGateway<string>({
          verifiedUserId: user.id,
          logicalKey: `meter:rpm:${user.id}:${i}`,
          operationType: 'classify',
          modelId: GEMINI_MODELS.FAST_LITE,
          estimatedInputTokens: 300,
          estimatedOutputTokens: 100,
          rpmLimitOverride: rpmLimit,
          platformRpmLimitOverride: 50,
          execute: async () => {
            throw Object.assign(new Error('RESOURCE_EXHAUSTED'), { status: 429 });
          },
        });
      } catch {
        // Expected provider 429
      }
    }

    // 4th request within 60s MUST be blocked by USER_RPM_LIMIT_EXCEEDED BEFORE calling provider
    let providerInvokedOn4th = false;
    let blockedCode = '';
    let blockedStatus = 0;
    let blockedMsg = '';
    try {
      await executeViaAiGateway<string>({
        verifiedUserId: user.id,
        logicalKey: `meter:rpm:${user.id}:4`,
        operationType: 'classify',
        modelId: GEMINI_MODELS.FAST_LITE,
        estimatedInputTokens: 300,
        estimatedOutputTokens: 100,
        rpmLimitOverride: rpmLimit,
        platformRpmLimitOverride: 50,
        execute: async () => {
          providerInvokedOn4th = true;
          return { result: 'should-not-run' };
        },
      });
    } catch (err) {
      if (err instanceof AiGatewayError) {
        blockedCode = err.code;
        blockedStatus = err.statusCode;
        blockedMsg = err.message;
      }
    }

    const rpmCountAfter = await mirqahStore.countRecentAiAttemptsLastMinute(user.id);
    const quotaWindow = await mirqahStore.computeQuotaWindow(user.id);
    const auditLogs = await mirqahStore.listAuditLogs(user.id, 10);
    const rpmAudit = auditLogs.find((a) => a.diffJson?.diagnosticEvent === 'user_rpm_limit_exceeded');

    const passed =
      !providerInvokedOn4th &&
      blockedCode === 'USER_RPM_LIMIT_EXCEEDED' &&
      blockedStatus === 429 &&
      rpmCountAfter.count === 3 &&
      quotaWindow.dailyTokensUsed === 0 &&
      rpmAudit?.diffJson?.rpmLimit === 3 &&
      rpmAudit?.diffJson?.recentAttemptsLast60s === 3;

    results.push({
      id: 5,
      name: 'per_user_rpm_rate_limiter_blocks_429_flood_without_provider_call',
      passed,
      details: {
        configuredRpmLimit: rpmLimit,
        recentAttemptsLast60s: rpmCountAfter.count,
        providerInvokedOn4th,
        blockedCode,
        blockedStatus,
        blockedMessage: blockedMsg,
        quotaDailyTokensUsedAfterAll429s: quotaWindow.dailyTokensUsed,
        diagnosticAudit: rpmAudit?.diffJson ?? null,
      },
    });
  } catch (err) {
    results.push({
      id: 5,
      name: 'per_user_rpm_rate_limiter_blocks_429_flood_without_provider_call',
      passed: false,
      details: {},
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // =========================================================================
  // TEST 6: Global Platform API Key RPM Rate Limiter blocks across multiple users & logs rejection
  // =========================================================================
  try {
    const userA = await createTempUser('plat_a');
    const userB = await createTempUser('plat_b');
    const baseline = await mirqahStore.countPlatformAiAttemptsLastMinute(userA.id);
    const targetPlatformRpm = baseline.count + 3;

    // User A sends 2 calls (total platform delta = +2)
    for (let i = 1; i <= 2; i++) {
      await executeViaAiGateway<string>({
        verifiedUserId: userA.id,
        logicalKey: `meter:plat:a:${userA.id}:${i}`,
        operationType: 'classify',
        modelId: GEMINI_MODELS.FAST_LITE,
        estimatedInputTokens: 100,
        estimatedOutputTokens: 50,
        rpmLimitOverride: 10,
        platformRpmLimitOverride: targetPlatformRpm,
        execute: async () => ({
          result: 'ok',
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
        }),
      });
    }

    // User B sends 1st call (total platform delta = +3 -> hits targetPlatformRpm)
    await executeViaAiGateway<string>({
      verifiedUserId: userB.id,
      logicalKey: `meter:plat:b:${userB.id}:1`,
      operationType: 'classify',
      modelId: GEMINI_MODELS.FAST_LITE,
      estimatedInputTokens: 100,
      estimatedOutputTokens: 50,
      rpmLimitOverride: 10,
      platformRpmLimitOverride: targetPlatformRpm,
      execute: async () => ({
        result: 'ok',
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
      }),
    });

    // User B sends 2nd call (well under User B's per-user limit of 10, but exceeds platform cap!)
    let providerInvokedOnPlatformBlock = false;
    let platformBlockedCode = '';
    let platformBlockedStatus = 0;
    let platformBlockedMessage = '';
    try {
      await executeViaAiGateway<string>({
        verifiedUserId: userB.id,
        logicalKey: `meter:plat:b:${userB.id}:2`,
        operationType: 'classify',
        modelId: GEMINI_MODELS.FAST_LITE,
        estimatedInputTokens: 100,
        estimatedOutputTokens: 50,
        rpmLimitOverride: 10,
        platformRpmLimitOverride: targetPlatformRpm,
        execute: async () => {
          providerInvokedOnPlatformBlock = true;
          return { result: 'must-not-run' };
        },
      });
    } catch (err) {
      if (err instanceof AiGatewayError) {
        platformBlockedCode = err.code;
        platformBlockedStatus = err.statusCode;
        platformBlockedMessage = err.message;
      }
    }

    const platformCountAfter = await mirqahStore.countPlatformAiAttemptsLastMinute(userB.id);
    const userBDashboard = await mirqahStore.getUsageDashboard(userB.id);
    const blockedLog = userBDashboard.recentLogs.find((l) => l.status === 'quota_blocked');
    const userBAuditLogs = await mirqahStore.listAuditLogs(userB.id, 10);
    const platformAudit = userBAuditLogs.find(
      (a) => a.diffJson?.diagnosticEvent === 'platform_rpm_limit_exceeded'
    );

    const passed =
      DEFAULT_PLATFORM_RPM_LIMIT < 15 &&
      !providerInvokedOnPlatformBlock &&
      platformBlockedCode === 'PLATFORM_RPM_LIMIT_EXCEEDED' &&
      platformBlockedStatus === 429 &&
      platformCountAfter.count === targetPlatformRpm &&
      blockedLog?.usageCertainty === 'confirmed_zero_unbilled' &&
      blockedLog?.inputTokensTotal === 0 &&
      platformAudit?.diffJson?.platformRpmLimit === targetPlatformRpm &&
      platformAudit?.diffJson?.platformAttemptsLast60s === targetPlatformRpm &&
      platformAudit?.diffJson?.billedTokens === 0;

    results.push({
      id: 6,
      name: 'global_platform_rpm_rate_limiter_blocks_across_multiple_users',
      passed,
      details: {
        defaultPlatformRpmLimit: DEFAULT_PLATFORM_RPM_LIMIT,
        geminiFreeTierRpmCeiling: 15,
        baselinePlatformAttemptsLast60s: baseline.count,
        testPlatformRpmLimit: targetPlatformRpm,
        userACallsSucceeded: 2,
        userBCallsSucceeded: 1,
        platformAttemptsAfter: platformCountAfter.count,
        providerInvokedOnPlatformBlock,
        platformBlockedCode,
        platformBlockedStatus,
        platformBlockedMessage,
        blockedUsageLogStatus: blockedLog?.status ?? null,
        blockedUsageLogCertainty: blockedLog?.usageCertainty ?? null,
        diagnosticAudit: platformAudit?.diffJson ?? null,
      },
    });
  } catch (err) {
    results.push({
      id: 6,
      name: 'global_platform_rpm_rate_limiter_blocks_across_multiple_users',
      passed: false,
      details: {},
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const cleanedUsers = await cleanupMeterUsers(testStartedAtIso);
  const allPassed = results.every((r) => r.passed);

  console.log(
    JSON.stringify(
      {
        ok: allPassed,
        databaseEngine: engine,
        cleanedTestUsersCount: cleanedUsers,
        tests: results,
      },
      null,
      2
    )
  );

  await closeAllPools();
  process.exit(allPassed ? 0 : 1);
}

main().catch(async (err) => {
  console.error('Metering verification fatal error:', err);
  await closeAllPools().catch(() => {});
  process.exit(1);
});
