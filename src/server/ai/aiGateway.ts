import type { AiOperationType, UsageCertainty } from '../../shared/types.js';
import { activeStore as mirqahStore } from '../store/store.js';
import { estimateTokenCount } from '../utils/arabic.js';
import {
  calculateReferencePaidCostUsd,
  extractGeminiUsageMetadata,
  GEMINI_MODELS,
  getGeminiClient,
  type ExtractedUsageMetrics,
} from './geminiClient.js';

/**
 * Explicit timeout budget (in ms) per AI operation type.
 * Operations > 60s (`extract`, `transcribe`) and multi-stage book pipelines MUST run
 * inside the standalone continuous worker (`worker.ts`), never inside Vercel HTTP routes.
 */
export const AI_OPERATION_TIMEOUT_MS: Record<AiOperationType, number> = {
  embed: 20_000,            // 20s — single 768d embedding vector
  classify: 30_000,         // 30s — lightweight classification
  search_synthesis: 35_000, // 35s — grounded search synthesis
  ocr: 45_000,              // 45s — single page image OCR
  summarize: 50_000,        // 50s — scholarly summary
  graph_link: 120_000,      // 120s (>60s Vercel limit -> standalone worker only; deep structured analysis)
  extract: 90_000,          // 90s (>60s Vercel limit -> standalone worker only)
  transcribe: 180_000,      // 180s (>60s Vercel limit -> standalone worker only)
};

function estimateOutputTokensFromResult(result: unknown): number {
  if (typeof result === 'string') {
    return Math.max(1, estimateTokenCount(result));
  }
  if (result === null || result === undefined) {
    return 1;
  }
  try {
    const serialized = JSON.stringify(result);
    return Math.max(1, estimateTokenCount(serialized));
  } catch {
    return 1;
  }
}

// Platform-wide RPM cap across ALL users sharing GEMINI_API_KEY.
// Strictly below Gemini Free Tier's 15 RPM ceiling so the platform rejects & logs cleanly before upstream 429s.
export const DEFAULT_PLATFORM_RPM_LIMIT = Math.max(
  1,
  Number.parseInt(process.env.AI_PLATFORM_RPM_LIMIT ?? '12', 10) || 12
);

export const DEFAULT_USER_RPM_LIMIT = Math.max(
  1,
  Number.parseInt(process.env.AI_USER_RPM_LIMIT ?? '10', 10) || 10
);

export interface AiGatewayRequest<TResult> {
  verifiedUserId: string;
  logicalKey: string;
  operationType: AiOperationType;
  modelId: string;
  sourceId?: string | null;
  jobId?: string | null;
  estimatedInputTokens: number;
  estimatedOutputTokens?: number;
  timeoutMs?: number;
  rpmLimitOverride?: number;
  platformRpmLimitOverride?: number;
  serviceTier?: 'free_tier' | 'standard' | 'batch';
  execute: (signal: AbortSignal) => Promise<{
    result: TResult;
    usageMetadata?: unknown;
    fallbackInputTokens?: number;
    fallbackOutputTokens?: number;
    fallbackCertainty?: UsageCertainty;
    providerRequestId?: string | null;
  }>;
}

export class AiGatewayError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(message: string, statusCode: number, code: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * Single Mandatory Choke Point for ALL Mirqah AI calls:
 * 1) TX-1 Privacy Gate (`local_only_no_ai` hard override > `allow_cloud_ai`),
 *    `ai_operations` logical_key check, and atomic per-user quota reservation (`withUserMutex`).
 * 2) Gemini network call executed strictly OUTSIDE the DB lock with real `AbortSignal` propagation.
 * 3) TX-2 Atomic settlement handling success (including local output estimation if `usageMetadata` is absent),
 *    HTTP 429 / provider errors (charging estimated input tokens instead of silently releasing),
 *    pre-call failure (`confirmed_zero_unbilled`), and timeout (`uncertain_hold`, `expiresAt = null`).
 */
export async function executeViaAiGateway<TResult>(
  req: AiGatewayRequest<TResult>
): Promise<TResult> {
  const serviceTier = req.serviceTier ?? 'free_tier';
  const estInput = Math.max(1, Math.round(req.estimatedInputTokens));
  const estOutput = Math.max(
    0,
    Math.round(req.estimatedOutputTokens ?? (req.operationType === 'embed' ? 0 : 1024))
  );
  const reservedTokens = Math.max(1, estInput + estOutput);
  const reservedRefCost = calculateReferencePaidCostUsd(req.modelId, {
    inputTokensTotal: estInput,
    outputTokensTotal: estOutput,
  });
  const reservedEstimatedCost = serviceTier === 'free_tier' ? 0 : reservedRefCost;

  // ==================== TX-1: PRIVACY GATE + ATOMIC QUOTA RESERVATION ====================
  const tx1 = await mirqahStore.withUserMutex(req.verifiedUserId, async () => {
    // 1) Privacy Gate (source.privacy_mode = 'local_only_no_ai' ALWAYS overrides allow_cloud_ai)
    if (req.sourceId) {
      const privacyMode = await mirqahStore.getSourcePrivacyMode(req.verifiedUserId, req.sourceId);
      if (privacyMode === 'local_only_no_ai') {
        await mirqahStore.writeAuditLog(
          req.verifiedUserId,
          'system_worker',
          'source',
          req.sourceId,
          'privacy_block',
          {
            reason: 'source_local_only_no_ai',
            operationType: req.operationType,
            logicalKey: req.logicalKey,
          }
        );
        throw new AiGatewayError(
          'تم حظر الاستدعاء السحابي: هذا المصدر مضبوط على وضع «محلي فقط بدون ذكاء اصطناعي».',
          403,
          'PRIVACY_LOCAL_ONLY'
        );
      }
    }

    const providerSettings = await mirqahStore.getUserAiProviderSettings(req.verifiedUserId);
    if (!providerSettings.allowCloudAi) {
      await mirqahStore.writeAuditLog(
        req.verifiedUserId,
        'user_session',
        'user_ai_providers',
        providerSettings.id,
        'privacy_block',
        {
          reason: 'user_cloud_ai_disabled',
          operationType: req.operationType,
          logicalKey: req.logicalKey,
        }
      );
      throw new AiGatewayError(
        'تم إيقاف المعالجة السحابية بالذكاء الاصطناعي من إعدادات خصوصية حسابك.',
        403,
        'PRIVACY_CLOUD_DISABLED'
      );
    }

    // 2) Load or create logical AI operation
    const op = await mirqahStore.getOrCreateAiOperation(req.verifiedUserId, {
      logicalKey: req.logicalKey,
      operationType: req.operationType,
      sourceId: req.sourceId,
      jobId: req.jobId,
    });

    if (op.status === 'needs_reconciliation') {
      throw new AiGatewayError(
        'هذه العملية موقوفة لحين إتمام المصالحة الإدارية لحالة انقطاع سابقة (uncertain_hold).',
        409,
        'NEEDS_RECONCILIATION'
      );
    }

    // 2.4) Global Platform API Key sliding-window RPM rate limiter (across ALL users sharing GEMINI_API_KEY)
    // Set strictly below Gemini's tier ceiling (default 12 RPM vs 15 RPM free-tier limit) and logs every rejection.
    const platformRpmLimit = Math.max(
      1,
      Math.round(req.platformRpmLimitOverride ?? DEFAULT_PLATFORM_RPM_LIMIT)
    );
    const platformWindow = await mirqahStore.countPlatformAiAttemptsLastMinute(req.verifiedUserId);
    if (platformWindow.count >= platformRpmLimit) {
      const platformBlockedAttempt = await mirqahStore.createAiAttempt(req.verifiedUserId, {
        operationId: op.id,
        provider: 'gemini',
        modelId: req.modelId,
        serviceTier,
        status: 'quota_blocked',
        errorCode: 'PLATFORM_RPM_LIMIT_EXCEEDED',
      });
      await mirqahStore.appendAiUsageLog({
        ownerId: req.verifiedUserId,
        operationId: op.id,
        attemptId: platformBlockedAttempt.id,
        provider: 'gemini',
        modelId: req.modelId,
        modelVersion: 'default',
        operationType: req.operationType,
        keySource: 'platform',
        usageCertainty: 'confirmed_zero_unbilled',
        inputTokensTotal: 0,
        outputTokensTotal: 0,
        unconfirmedReservedTokens: null,
        inputTextTokens: 0,
        inputAudioTokens: null,
        inputImageTokens: null,
        inputVideoTokens: null,
        cachedInputTokens: null,
        outputCandidatesTokens: 0,
        thinkingTokens: null,
        serviceTierAtCall: serviceTier,
        estimatedCostUsd: 0,
        referencePaidCostUsd: 0,
        status: 'quota_blocked',
      });
      await mirqahStore.writeAuditLog(
        req.verifiedUserId,
        'system_worker',
        'ai_attempt',
        platformBlockedAttempt.id,
        'update',
        {
          diagnosticEvent: 'platform_rpm_limit_exceeded',
          operationId: op.id,
          logicalKey: req.logicalKey,
          operationType: req.operationType,
          modelId: req.modelId,
          platformAttemptsLast60s: platformWindow.count,
          platformRpmLimit,
          retryAfterSeconds: platformWindow.retryAfterSeconds,
          billedTokens: 0,
        }
      );
      throw new AiGatewayError(
        `تم بلوغ الحد العام لطلبات مفتاح المنصة (${platformWindow.count}/${platformRpmLimit} طلب/دقيقة). يرجى الانتظار ${platformWindow.retryAfterSeconds} ثانية.`,
        429,
        'PLATFORM_RPM_LIMIT_EXCEEDED'
      );
    }

    // 2.5) Per-user sliding-window Requests-Per-Minute (RPM) rate limiter
    // Protects platform against request floods even when HTTP 429 does not deduct token quota.
    const rpmLimit = Math.max(1, Math.round(req.rpmLimitOverride ?? DEFAULT_USER_RPM_LIMIT));
    const rpmWindow = await mirqahStore.countRecentAiAttemptsLastMinute(req.verifiedUserId);
    if (rpmWindow.count >= rpmLimit) {
      const rpmBlockedAttempt = await mirqahStore.createAiAttempt(req.verifiedUserId, {
        operationId: op.id,
        provider: 'gemini',
        modelId: req.modelId,
        serviceTier,
        status: 'quota_blocked',
        errorCode: 'USER_RPM_LIMIT_EXCEEDED',
      });
      await mirqahStore.appendAiUsageLog({
        ownerId: req.verifiedUserId,
        operationId: op.id,
        attemptId: rpmBlockedAttempt.id,
        provider: 'gemini',
        modelId: req.modelId,
        modelVersion: 'default',
        operationType: req.operationType,
        keySource: 'platform',
        usageCertainty: 'confirmed_zero_unbilled',
        inputTokensTotal: 0,
        outputTokensTotal: 0,
        unconfirmedReservedTokens: null,
        inputTextTokens: 0,
        inputAudioTokens: null,
        inputImageTokens: null,
        inputVideoTokens: null,
        cachedInputTokens: null,
        outputCandidatesTokens: 0,
        thinkingTokens: null,
        serviceTierAtCall: serviceTier,
        estimatedCostUsd: 0,
        referencePaidCostUsd: 0,
        status: 'quota_blocked',
      });
      await mirqahStore.writeAuditLog(
        req.verifiedUserId,
        'system_worker',
        'ai_attempt',
        rpmBlockedAttempt.id,
        'update',
        {
          diagnosticEvent: 'user_rpm_limit_exceeded',
          operationId: op.id,
          logicalKey: req.logicalKey,
          operationType: req.operationType,
          modelId: req.modelId,
          recentAttemptsLast60s: rpmWindow.count,
          rpmLimit,
          retryAfterSeconds: rpmWindow.retryAfterSeconds,
          billedTokens: 0,
        }
      );
      throw new AiGatewayError(
        `تم تجاوز حد الطلبات في الدقيقة لحسابك (${rpmWindow.count}/${rpmLimit} طلب/دقيقة). يرجى الانتظار ${rpmWindow.retryAfterSeconds} ثانية.`,
        429,
        'USER_RPM_LIMIT_EXCEEDED'
      );
    }

    // 3) Check per-user independent quota window (daily/monthly requests + tokens + cost cap)
    const quota = await mirqahStore.getUserQuota(req.verifiedUserId);
    const window = await mirqahStore.computeQuotaWindow(req.verifiedUserId);

    const exceededReasons: string[] = [];
    if (quota.isSuspended) exceededReasons.push('الحساب موقوف عن استخدام الذكاء الاصطناعي');
    if (window.dailyRequestsUsed + 1 > quota.dailyRequestLimit) {
      exceededReasons.push(`تجاوز حد الطلبات اليومي (${quota.dailyRequestLimit})`);
    }
    if (window.monthlyRequestsUsed + 1 > quota.monthlyRequestLimit) {
      exceededReasons.push(`تجاوز حد الطلبات الشهري (${quota.monthlyRequestLimit})`);
    }
    if (window.dailyTokensUsed + reservedTokens > quota.dailyTokenLimit) {
      exceededReasons.push(`تجاوز حد التوكنز اليومي (${quota.dailyTokenLimit.toLocaleString()})`);
    }
    if (window.monthlyTokensUsed + reservedTokens > quota.monthlyTokenLimit) {
      exceededReasons.push(`تجاوز حد التوكنز الشهري (${quota.monthlyTokenLimit.toLocaleString()})`);
    }
    if (
      serviceTier !== 'free_tier' &&
      window.monthlyEstimatedCostUsd + reservedEstimatedCost > quota.monthlyEstimatedCostCapUsd
    ) {
      exceededReasons.push(`تجاوز سقف التكلفة الشهرية ($${quota.monthlyEstimatedCostCapUsd})`);
    }

    if (exceededReasons.length > 0 && (quota.enforcementPolicy === 'hard_block' || quota.isSuspended)) {
      const blockedAttempt = await mirqahStore.createAiAttempt(req.verifiedUserId, {
        operationId: op.id,
        provider: 'gemini',
        modelId: req.modelId,
        serviceTier,
        status: 'quota_blocked',
        errorCode: 'QUOTA_EXCEEDED',
      });
      await mirqahStore.updateAiOperationStatus(req.verifiedUserId, op.id, 'aborted_quota');
      await mirqahStore.appendAiUsageLog({
        ownerId: req.verifiedUserId,
        operationId: op.id,
        attemptId: blockedAttempt.id,
        provider: 'gemini',
        modelId: req.modelId,
        modelVersion: 'default',
        operationType: req.operationType,
        keySource: 'platform',
        usageCertainty: 'confirmed_zero_unbilled',
        inputTokensTotal: 0,
        outputTokensTotal: 0,
        unconfirmedReservedTokens: null,
        inputTextTokens: 0,
        inputAudioTokens: null,
        inputImageTokens: null,
        inputVideoTokens: null,
        cachedInputTokens: null,
        outputCandidatesTokens: 0,
        thinkingTokens: null,
        serviceTierAtCall: serviceTier,
        estimatedCostUsd: 0,
        referencePaidCostUsd: 0,
        status: 'quota_blocked',
      });
      throw new AiGatewayError(
        `تم الوصول إلى حد الحصة المسموح به: ${exceededReasons.join('، ')}.`,
        429,
        'QUOTA_EXCEEDED'
      );
    }

    // 4) Reserve atomically and release lock before network dispatch
    const attempt = await mirqahStore.createAiAttempt(req.verifiedUserId, {
      operationId: op.id,
      provider: 'gemini',
      modelId: req.modelId,
      serviceTier,
      status: 'dispatched',
    });
    const reservation = await mirqahStore.createQuotaReservation(req.verifiedUserId, {
      operationId: op.id,
      attemptId: attempt.id,
      reservedTokens,
      reservedEstimatedCostUsd: reservedEstimatedCost,
      ttlSeconds: Math.max(120, Math.ceil((req.timeoutMs ?? AI_OPERATION_TIMEOUT_MS[req.operationType] ?? 60_000) / 1000) + 60),
    });
    await mirqahStore.updateAiOperationStatus(req.verifiedUserId, op.id, 'in_progress');
    return { op, attempt, reservation };
  });

  // ==================== NETWORK CALL OUTSIDE DB LOCK ====================
  const controller = new AbortController();
  const timeoutMs = req.timeoutMs ?? AI_OPERATION_TIMEOUT_MS[req.operationType] ?? 60_000;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const startMs = Date.now();

  const abortPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const abortErr = Object.assign(new Error(`AI operation timed out after ${timeoutMs}ms`), {
        name: 'AbortError',
        code: 'TIMEOUT_UNKNOWN_OUTCOME',
      });
      controller.abort(abortErr);
      reject(abortErr);
    }, timeoutMs);
  });

  try {
    const response = await Promise.race([req.execute(controller.signal), abortPromise]);
    if (timer) clearTimeout(timer);
    const latencyMs = Date.now() - startMs;

    const extracted: ExtractedUsageMetrics = extractGeminiUsageMetadata(response.usageMetadata);
    let certainty: UsageCertainty = 'confirmed_provider';
    let inputTokensTotal = extracted.inputTokensTotal;
    let outputTokensTotal = extracted.outputTokensTotal;

    if (inputTokensTotal === null || outputTokensTotal === null) {
      inputTokensTotal = inputTokensTotal ?? response.fallbackInputTokens ?? estInput;
      outputTokensTotal =
        outputTokensTotal ??
        response.fallbackOutputTokens ??
        (req.operationType === 'embed' ? 0 : estimateOutputTokensFromResult(response.result));
      certainty = response.fallbackCertainty ?? 'estimated_local';
    }

    const refPaidCost = calculateReferencePaidCostUsd(req.modelId, {
      inputTokensTotal,
      outputTokensTotal,
      inputAudioTokens: extracted.inputAudioTokens,
      inputImageTokens: extracted.inputImageTokens,
      inputVideoTokens: extracted.inputVideoTokens,
      cachedInputTokens: extracted.cachedInputTokens,
    });
    const estCost = serviceTier === 'free_tier' ? 0 : refPaidCost;

    // ==================== TX-2: SUCCESS SETTLEMENT ====================
    await mirqahStore.withUserMutex(req.verifiedUserId, async () => {
      await mirqahStore.updateAiAttempt(req.verifiedUserId, tx1.attempt.id, {
        status: 'succeeded',
        providerRequestId: response.providerRequestId ?? null,
        latencyMs,
        completedAt: new Date().toISOString(),
      });
      await mirqahStore.updateAiOperationStatus(req.verifiedUserId, tx1.op.id, 'succeeded');
      await mirqahStore.updateQuotaReservationStatus(req.verifiedUserId, tx1.reservation.id, 'settled');
      await mirqahStore.appendAiUsageLog({
        ownerId: req.verifiedUserId,
        operationId: tx1.op.id,
        attemptId: tx1.attempt.id,
        provider: 'gemini',
        modelId: req.modelId,
        modelVersion: 'default',
        operationType: req.operationType,
        keySource: 'platform',
        usageCertainty: certainty,
        inputTokensTotal,
        outputTokensTotal,
        unconfirmedReservedTokens: null,
        inputTextTokens: extracted.inputTextTokens ?? inputTokensTotal,
        inputAudioTokens: extracted.inputAudioTokens,
        inputImageTokens: extracted.inputImageTokens,
        inputVideoTokens: extracted.inputVideoTokens,
        cachedInputTokens: extracted.cachedInputTokens,
        outputCandidatesTokens: extracted.outputCandidatesTokens ?? outputTokensTotal,
        thinkingTokens: extracted.thinkingTokens,
        serviceTierAtCall: serviceTier,
        estimatedCostUsd: estCost,
        referencePaidCostUsd: refPaidCost,
        status: 'succeeded',
      });
    });

    return response.result;
  } catch (err: unknown) {
    if (timer) clearTimeout(timer);
    const latencyMs = Date.now() - startMs;
    const errorObj = err as {
      name?: string;
      message?: string;
      status?: number;
      statusCode?: number;
      code?: string;
      preCallFailure?: boolean;
      usageMetadata?: unknown;
    };

    const isAbortOrTimeout =
      controller.signal.aborted ||
      errorObj?.name === 'AbortError' ||
      /timeout|timed out|ECONNRESET|socket hang up|aborted/i.test(errorObj?.message ?? '');
    const httpStatus = errorObj?.status ?? errorObj?.statusCode ?? 500;
    const isRateLimited429 = httpStatus === 429 || /429|RESOURCE_EXHAUSTED/i.test(errorObj?.message ?? '');
    const isPreCall = Boolean(errorObj?.preCallFailure);

    await mirqahStore.withUserMutex(req.verifiedUserId, async () => {
      if (isPreCall) {
        await mirqahStore.updateAiAttempt(req.verifiedUserId, tx1.attempt.id, {
          status: 'failed_pre_call',
          errorCode: errorObj?.code ?? 'PRE_CALL_FAILURE',
          latencyMs,
          completedAt: new Date().toISOString(),
        });
        await mirqahStore.updateAiOperationStatus(req.verifiedUserId, tx1.op.id, 'failed_terminal');
        await mirqahStore.updateQuotaReservationStatus(req.verifiedUserId, tx1.reservation.id, 'released');
        await mirqahStore.appendAiUsageLog({
          ownerId: req.verifiedUserId,
          operationId: tx1.op.id,
          attemptId: tx1.attempt.id,
          provider: 'gemini',
          modelId: req.modelId,
          modelVersion: 'default',
          operationType: req.operationType,
          keySource: 'platform',
          usageCertainty: 'confirmed_zero_unbilled',
          inputTokensTotal: 0,
          outputTokensTotal: 0,
          unconfirmedReservedTokens: null,
          inputTextTokens: 0,
          inputAudioTokens: null,
          inputImageTokens: null,
          inputVideoTokens: null,
          cachedInputTokens: null,
          outputCandidatesTokens: 0,
          thinkingTokens: null,
          serviceTierAtCall: serviceTier,
          estimatedCostUsd: 0,
          referencePaidCostUsd: 0,
          status: 'failed_pre_call',
        });
      } else if (isAbortOrTimeout) {
        // Non-expiring uncertain_hold until explicit audited reconciliation
        await mirqahStore.updateAiAttempt(req.verifiedUserId, tx1.attempt.id, {
          status: 'timeout_unknown_outcome',
          errorCode: 'TIMEOUT_UNKNOWN_OUTCOME',
          latencyMs,
          completedAt: new Date().toISOString(),
        });
        await mirqahStore.updateAiOperationStatus(req.verifiedUserId, tx1.op.id, 'needs_reconciliation');
        await mirqahStore.updateQuotaReservationStatus(
          req.verifiedUserId,
          tx1.reservation.id,
          'uncertain_hold'
        );
        await mirqahStore.appendAiUsageLog({
          ownerId: req.verifiedUserId,
          operationId: tx1.op.id,
          attemptId: tx1.attempt.id,
          provider: 'gemini',
          modelId: req.modelId,
          modelVersion: 'default',
          operationType: req.operationType,
          keySource: 'platform',
          usageCertainty: 'unknown_timeout',
          inputTokensTotal: null,
          outputTokensTotal: null,
          unconfirmedReservedTokens: reservedTokens,
          inputTextTokens: null,
          inputAudioTokens: null,
          inputImageTokens: null,
          inputVideoTokens: null,
          cachedInputTokens: null,
          outputCandidatesTokens: null,
          thinkingTokens: null,
          serviceTierAtCall: serviceTier,
          estimatedCostUsd: null,
          referencePaidCostUsd: null,
          status: 'timeout_unknown_outcome',
        });
      } else if (isRateLimited429) {
        const meta429 = extractGeminiUsageMetadata(errorObj?.usageMetadata);
        const hasProviderMeta = meta429.inputTokensTotal !== null;

        if (hasProviderMeta) {
          const billedIn = meta429.inputTokensTotal!;
          const billedOut = meta429.outputTokensTotal ?? 0;
          const refCost = calculateReferencePaidCostUsd(req.modelId, {
            inputTokensTotal: billedIn,
            outputTokensTotal: billedOut,
          });
          await mirqahStore.updateAiAttempt(req.verifiedUserId, tx1.attempt.id, {
            status: 'rate_limited_429',
            errorCode: 'HTTP_429_WITH_USAGE',
            latencyMs,
            completedAt: new Date().toISOString(),
          });
          await mirqahStore.updateAiOperationStatus(req.verifiedUserId, tx1.op.id, 'pending');
          await mirqahStore.updateQuotaReservationStatus(req.verifiedUserId, tx1.reservation.id, 'settled');
          await mirqahStore.appendAiUsageLog({
            ownerId: req.verifiedUserId,
            operationId: tx1.op.id,
            attemptId: tx1.attempt.id,
            provider: 'gemini',
            modelId: req.modelId,
            modelVersion: 'default',
            operationType: req.operationType,
            keySource: 'platform',
            usageCertainty: 'confirmed_provider',
            inputTokensTotal: billedIn,
            outputTokensTotal: billedOut,
            unconfirmedReservedTokens: null,
            inputTextTokens: meta429.inputTextTokens ?? billedIn,
            inputAudioTokens: meta429.inputAudioTokens,
            inputImageTokens: meta429.inputImageTokens,
            inputVideoTokens: meta429.inputVideoTokens,
            cachedInputTokens: meta429.cachedInputTokens,
            outputCandidatesTokens: meta429.outputCandidatesTokens ?? billedOut,
            thinkingTokens: meta429.thinkingTokens,
            serviceTierAtCall: serviceTier,
            estimatedCostUsd: serviceTier === 'free_tier' ? 0 : refCost,
            referencePaidCostUsd: refCost,
            status: 'rate_limited_429',
          });
          await mirqahStore.writeAuditLog(
            req.verifiedUserId,
            'system_worker',
            'ai_attempt',
            tx1.attempt.id,
            'update',
            {
              diagnosticEvent: 'provider_rate_limit_429_with_usage',
              operationId: tx1.op.id,
              logicalKey: req.logicalKey,
              operationType: req.operationType,
              modelId: req.modelId,
              httpStatus,
              latencyMs,
              confirmedInputTokens: billedIn,
              confirmedOutputTokens: billedOut,
              reservationAction: 'settled',
              errorMessage: (errorObj?.message ?? 'RESOURCE_EXHAUSTED').slice(0, 300),
            }
          );
        } else {
          // Approved 429 policy: do NOT charge user quota when provider rejects before inference (no usageMetadata);
          // release reservation, record provider_rejected_unconfirmed_zero, and emit explicit diagnostic audit log.
          await mirqahStore.updateAiAttempt(req.verifiedUserId, tx1.attempt.id, {
            status: 'rate_limited_429',
            errorCode: 'HTTP_429_UNBILLED_DIAGNOSTIC',
            latencyMs,
            completedAt: new Date().toISOString(),
          });
          await mirqahStore.updateAiOperationStatus(req.verifiedUserId, tx1.op.id, 'pending');
          await mirqahStore.updateQuotaReservationStatus(req.verifiedUserId, tx1.reservation.id, 'released');
          await mirqahStore.appendAiUsageLog({
            ownerId: req.verifiedUserId,
            operationId: tx1.op.id,
            attemptId: tx1.attempt.id,
            provider: 'gemini',
            modelId: req.modelId,
            modelVersion: 'default',
            operationType: req.operationType,
            keySource: 'platform',
            usageCertainty: 'provider_rejected_unconfirmed_zero',
            inputTokensTotal: null,
            outputTokensTotal: null,
            unconfirmedReservedTokens: null,
            inputTextTokens: null,
            inputAudioTokens: null,
            inputImageTokens: null,
            inputVideoTokens: null,
            cachedInputTokens: null,
            outputCandidatesTokens: null,
            thinkingTokens: null,
            serviceTierAtCall: serviceTier,
            estimatedCostUsd: null,
            referencePaidCostUsd: null,
            status: 'rate_limited_429',
          });
          await mirqahStore.writeAuditLog(
            req.verifiedUserId,
            'system_worker',
            'ai_attempt',
            tx1.attempt.id,
            'update',
            {
              diagnosticEvent: 'provider_rate_limit_429_unbilled',
              operationId: tx1.op.id,
              logicalKey: req.logicalKey,
              operationType: req.operationType,
              modelId: req.modelId,
              httpStatus,
              latencyMs,
              estimatedInputTokensAttempted: estInput,
              reservedTokensReleased: reservedTokens,
              billedTokens: 0,
              reservationAction: 'released',
              errorMessage: (errorObj?.message ?? 'RESOURCE_EXHAUSTED').slice(0, 300),
            }
          );
        }
      } else {
        // Provider 4xx/5xx error: settle reservation and record estimated input tokens instead of releasing silently
        const metaErr = extractGeminiUsageMetadata(errorObj?.usageMetadata);
        const hasProviderMeta = metaErr.inputTokensTotal !== null;
        const billedIn = hasProviderMeta ? metaErr.inputTokensTotal! : estInput;
        const billedOut = hasProviderMeta ? (metaErr.outputTokensTotal ?? 0) : 0;
        const refCost = calculateReferencePaidCostUsd(req.modelId, {
          inputTokensTotal: billedIn,
          outputTokensTotal: billedOut,
        });
        await mirqahStore.updateAiAttempt(req.verifiedUserId, tx1.attempt.id, {
          status: httpStatus >= 500 ? 'failed_provider_5xx' : 'failed_provider_4xx',
          errorCode: String(httpStatus),
          latencyMs,
          completedAt: new Date().toISOString(),
        });
        await mirqahStore.updateAiOperationStatus(req.verifiedUserId, tx1.op.id, 'failed_terminal');
        await mirqahStore.updateQuotaReservationStatus(req.verifiedUserId, tx1.reservation.id, 'settled');
        await mirqahStore.appendAiUsageLog({
          ownerId: req.verifiedUserId,
          operationId: tx1.op.id,
          attemptId: tx1.attempt.id,
          provider: 'gemini',
          modelId: req.modelId,
          modelVersion: 'default',
          operationType: req.operationType,
          keySource: 'platform',
          usageCertainty: hasProviderMeta ? 'confirmed_provider' : 'estimated_local',
          inputTokensTotal: billedIn,
          outputTokensTotal: billedOut,
          unconfirmedReservedTokens: null,
          inputTextTokens: hasProviderMeta ? (metaErr.inputTextTokens ?? billedIn) : billedIn,
          inputAudioTokens: hasProviderMeta ? metaErr.inputAudioTokens : null,
          inputImageTokens: hasProviderMeta ? metaErr.inputImageTokens : null,
          inputVideoTokens: hasProviderMeta ? metaErr.inputVideoTokens : null,
          cachedInputTokens: hasProviderMeta ? metaErr.cachedInputTokens : null,
          outputCandidatesTokens: hasProviderMeta ? (metaErr.outputCandidatesTokens ?? billedOut) : 0,
          thinkingTokens: hasProviderMeta ? metaErr.thinkingTokens : null,
          serviceTierAtCall: serviceTier,
          estimatedCostUsd: serviceTier === 'free_tier' ? 0 : refCost,
          referencePaidCostUsd: refCost,
          status: 'failed_provider_error',
        });
      }
    });

    if (err instanceof AiGatewayError) throw err;
    throw new AiGatewayError(
      errorObj?.message || 'فشل استدعاء مزود الذكاء الاصطناعي',
      isRateLimited429 ? 429 : isAbortOrTimeout ? 504 : httpStatus >= 400 && httpStatus < 600 ? httpStatus : 502,
      isAbortOrTimeout ? 'TIMEOUT_UNKNOWN_OUTCOME' : isRateLimited429 ? 'PROVIDER_RATE_LIMIT' : 'PROVIDER_ERROR'
    );
  }
}

/**
 * Generates a 768-dim embedding through AI Gateway using gemini-embedding-2,
 * propagating AbortSignal to the SDK and using countTokens fallback if usageMetadata is absent.
 */
export async function embedTextThroughGateway(params: {
  verifiedUserId: string;
  logicalKey: string;
  text: string;
  sourceId?: string | null;
  jobId?: string | null;
}): Promise<number[]> {
  const estTokens = estimateTokenCount(params.text);
  return executeViaAiGateway<number[]>({
    verifiedUserId: params.verifiedUserId,
    logicalKey: params.logicalKey,
    operationType: 'embed',
    modelId: GEMINI_MODELS.EMBEDDING,
    sourceId: params.sourceId,
    jobId: params.jobId,
    estimatedInputTokens: estTokens,
    estimatedOutputTokens: 0,
    timeoutMs: AI_OPERATION_TIMEOUT_MS.embed,
    execute: async (signal) => {
      const ai = getGeminiClient();
      const resp = await ai.models.embedContent({
        model: GEMINI_MODELS.EMBEDDING,
        contents: params.text,
        config: {
          outputDimensionality: 768,
          abortSignal: signal,
        },
      });
      const vector = resp.embeddings?.[0]?.values ?? [];
      if (vector.length !== 768) {
        throw new Error(`Unexpected embedding length: ${vector.length}`);
      }
      // embedContent responses often omit usageMetadata; query countTokens as secondary authoritative basis
      let countedTokens = estTokens;
      let certainty: UsageCertainty = 'estimated_local';
      try {
        const countRes = await ai.models.countTokens({
          model: GEMINI_MODELS.EMBEDDING,
          contents: params.text,
          config: {
            abortSignal: signal,
          },
        });
        if (typeof countRes.totalTokens === 'number' && countRes.totalTokens > 0) {
          countedTokens = countRes.totalTokens;
          certainty = 'confirmed_count_api';
        }
      } catch {
        // Keep estimated_local fallback cleanly
      }

      return {
        result: vector,
        fallbackInputTokens: countedTokens,
        fallbackOutputTokens: 0,
        fallbackCertainty: certainty,
      };
    },
  });
}
