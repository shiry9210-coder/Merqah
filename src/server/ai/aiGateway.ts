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
 * 2) Gemini network call executed strictly OUTSIDE the DB lock.
 * 3) TX-2 Atomic settlement handling success, HTTP 429 (with/without usageMetadata),
 *    pre-call failure (`confirmed_zero_unbilled`), and timeout (`uncertain_hold`, `expiresAt = null`).
 */
export async function executeViaAiGateway<TResult>(
  req: AiGatewayRequest<TResult>
): Promise<TResult> {
  const serviceTier = req.serviceTier ?? 'free_tier';
  const reservedTokens = Math.max(
    1,
    Math.round(req.estimatedInputTokens + (req.estimatedOutputTokens ?? 1024))
  );
  const reservedRefCost = calculateReferencePaidCostUsd(req.modelId, {
    inputTokensTotal: req.estimatedInputTokens,
    outputTokensTotal: req.estimatedOutputTokens ?? 1024,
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
      ttlSeconds: 300,
    });
    await mirqahStore.updateAiOperationStatus(req.verifiedUserId, op.id, 'in_progress');
    return { op, attempt, reservation };
  });

  // ==================== NETWORK CALL OUTSIDE DB LOCK ====================
  const controller = new AbortController();
  const timeoutMs = req.timeoutMs ?? 60_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startMs = Date.now();

  try {
    const response = await req.execute(controller.signal);
    clearTimeout(timer);
    const latencyMs = Date.now() - startMs;

    const extracted: ExtractedUsageMetrics = extractGeminiUsageMetadata(response.usageMetadata);
    let certainty: UsageCertainty = 'confirmed_provider';
    let inputTokensTotal = extracted.inputTokensTotal;
    let outputTokensTotal = extracted.outputTokensTotal;

    if (inputTokensTotal === null || outputTokensTotal === null) {
      inputTokensTotal = response.fallbackInputTokens ?? req.estimatedInputTokens;
      outputTokensTotal = response.fallbackOutputTokens ?? 0;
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
    clearTimeout(timer);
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
      /timeout|timed out|ECONNRESET|socket hang up/i.test(errorObj?.message ?? '');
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
        if (meta429.inputTokensTotal !== null) {
          const outT = meta429.outputTokensTotal ?? 0;
          const refCost = calculateReferencePaidCostUsd(req.modelId, {
            inputTokensTotal: meta429.inputTokensTotal,
            outputTokensTotal: outT,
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
            inputTokensTotal: meta429.inputTokensTotal,
            outputTokensTotal: outT,
            unconfirmedReservedTokens: null,
            inputTextTokens: meta429.inputTextTokens ?? meta429.inputTokensTotal,
            inputAudioTokens: meta429.inputAudioTokens,
            inputImageTokens: meta429.inputImageTokens,
            inputVideoTokens: meta429.inputVideoTokens,
            cachedInputTokens: meta429.cachedInputTokens,
            outputCandidatesTokens: meta429.outputCandidatesTokens ?? outT,
            thinkingTokens: meta429.thinkingTokens,
            serviceTierAtCall: serviceTier,
            estimatedCostUsd: serviceTier === 'free_tier' ? 0 : refCost,
            referencePaidCostUsd: refCost,
            status: 'rate_limited_429',
          });
        } else {
          // HTTP 429 without usageMetadata -> NULL totals, provider_rejected_unconfirmed_zero
          await mirqahStore.updateAiAttempt(req.verifiedUserId, tx1.attempt.id, {
            status: 'rate_limited_429',
            errorCode: 'HTTP_429_UNCONFIRMED_ZERO',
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
        }
      } else {
        await mirqahStore.updateAiAttempt(req.verifiedUserId, tx1.attempt.id, {
          status: httpStatus >= 500 ? 'failed_provider_5xx' : 'failed_provider_4xx',
          errorCode: String(httpStatus),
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
 * using countTokens fallback if usageMetadata is absent from embedContent response.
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
    execute: async () => {
      const ai = getGeminiClient();
      const resp = await ai.models.embedContent({
        model: GEMINI_MODELS.EMBEDDING,
        contents: params.text,
        config: {
          outputDimensionality: 768,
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
