import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import type { PoolClient } from 'pg';
import type {
  AcademicLevelType,
  AcademicNode,
  AiAnalysisReport,
  AiAttemptStatus,
  AiOperationRecord,
  AiOperationStatus,
  AiOperationType,
  AiQuotaReservation,
  AiUsageLog,
  AiUsageQuota,
  AuditAction,
  AuditActorType,
  AuditLogRecord,
  CollectionRecord,
  ConceptGlossaryItem,
  DeletionImpactPreview,
  IngestionJob,
  IngestionJobStatus,
  IngestionStage,
  Locale,
  PrivacyMode,
  ProcessingStatus,
  QuotaReservationStatus,
  RelationType,
  ReviewStatus,
  SearchHit,
  SearchResponsePayload,
  SearchThematicGroup,
  SeriesRecord,
  SourceChunk,
  SourceRecord,
  SourceTocEntry,
  SourceType,
  StanceType,
  TagRecord,
  ThemeMode,
  TopicEdge,
  TopicEdgeEvidence,
  TopicRecord,
  TopicSourceMention,
  UsageDashboardPayload,
  UserAiProviderSettings,
  VerificationStatus,
  ChunkExtractionMethod,
  ChunkQualityFlag,
} from '../../shared/types.js';
import {
  isTocLikeChunkText,
  scoreArabicTextQuality,
} from '../../shared/arabicPdfCleanup.js';
import {
  isPostgresConfigured,
  withRoleTransaction,
  withUserTransaction,
} from '../../db/connection.js';
import {
  buildLocatorDisplay,
  estimateTokenCount,
  normalizeArabicText,
  slugifyArabic,
  type ChunkDraft,
} from '../utils/arabic.js';
import {
  STARTER_ACADEMIC_TEMPLATE,
  STARTER_SAMPLE_KNOWLEDGE,
  STARTER_SAMPLE_SOURCES,
} from './templates.js';
import type {
  EmbeddingProfileRecord,
  PendingJobPayload,
  StoredAiAttempt,
  StoredBatch,
  StoredUserRecord,
} from './repository.js';

function toIso(val: unknown): string {
  if (!val) return new Date().toISOString();
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

function toIsoOrNull(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

function toNumOrNull(val: unknown): number | null {
  if (val === null || val === undefined) return null;
  const n = Number(val);
  return Number.isNaN(n) ? null : n;
}

function toVectorLiteral(vec: number[]): string {
  return `[${vec.map((n) => (Number.isFinite(n) ? n : 0)).join(',')}]`;
}

function utcDayStr(d = new Date()): string {
  return d.toISOString().slice(0, 10);
}

function utcMonthStr(d = new Date()): string {
  return `${d.toISOString().slice(0, 7)}-01`;
}

function makeAppError(message: string, statusCode: number, extra?: Record<string, unknown>): Error {
  return Object.assign(new Error(message), { statusCode, ...extra });
}

function mapPgError(err: unknown): Error {
  const e = err as { code?: string; message?: string; constraint?: string };
  if (e?.code === '23505') {
    return makeAppError(e.message || 'سجل مكرر موجود بالفعل', 409);
  }
  if (e?.code === '23514' || e?.code === '22023') {
    return makeAppError(e.message || 'بيانات غير صالحة أو تخالف قيود قاعدة البيانات', 400);
  }
  if (e?.code === 'P0002') {
    return makeAppError(e.message || 'السجل المطلوب غير موجود', 404);
  }
  if (e?.code === '42501') {
    return makeAppError('عملية غير مصرح بها على مستوى قاعدة البيانات', 403);
  }
  return err instanceof Error ? err : new Error(String(err));
}

function mapSourceRow(row: Record<string, unknown>): SourceRecord {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    seriesId: row.series_id ? String(row.series_id) : null,
    title: String(row.title),
    subtitle: row.subtitle ? String(row.subtitle) : null,
    author: row.author ? String(row.author) : null,
    editorVerifier: row.editor_verifier ? String(row.editor_verifier) : null,
    publisher: row.publisher ? String(row.publisher) : null,
    edition: row.edition ? String(row.edition) : null,
    publicationYear: row.publication_year ? String(row.publication_year) : null,
    language: String(row.language ?? 'ar'),
    sourceType: row.source_type as SourceType,
    volumeNumber: toNumOrNull(row.volume_number),
    volumeLabel: row.volume_label ? String(row.volume_label) : null,
    totalPages: toNumOrNull(row.total_pages),
    durationMs: toNumOrNull(row.duration_ms),
    originalFilename: row.original_filename ? String(row.original_filename) : null,
    mimeType: row.mime_type ? String(row.mime_type) : null,
    fileSizeBytes: toNumOrNull(row.file_size_bytes),
    sha256Hash: row.sha256_hash ? String(row.sha256_hash) : null,
    storageProvider: (row.storage_provider as SourceRecord['storageProvider']) ?? 'none',
    storageKey: row.storage_key ? String(row.storage_key) : null,
    externalUrl: row.external_url ? String(row.external_url) : null,
    privacyMode: (row.privacy_mode as PrivacyMode) ?? 'standard',
    processingStatus: (row.processing_status as ProcessingStatus) ?? 'pending',
    reviewStatus: (row.review_status as ReviewStatus) ?? 'pending',
    aiReportJson: (row.ai_report_json as AiAnalysisReport | null) ?? null,
    summary: row.summary ? String(row.summary) : null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function mapChunkRow(row: Record<string, unknown>): SourceChunk {
  const originalText = String(row.original_text);
  const storedScore = toNumOrNull(row.quality_score);
  const storedFlags = Array.isArray(row.quality_flags)
    ? (row.quality_flags as ChunkQualityFlag[])
    : null;
  const computed = storedScore === null || storedFlags === null ? scoreArabicTextQuality(originalText) : null;
  const rawMethod = String(row.extraction_method ?? 'text_layer');
  const extractionMethod: ChunkExtractionMethod =
    rawMethod === 'ocr_transcribed' || rawMethod === 'page_image_ocr' || rawMethod === 'manual'
      ? rawMethod
      : 'text_layer';

  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    sourceId: String(row.source_id),
    tocEntryId: row.toc_entry_id ? String(row.toc_entry_id) : null,
    chunkIndex: Number(row.chunk_index),
    volumeNumber: toNumOrNull(row.volume_number),
    volumeLabel: row.volume_label ? String(row.volume_label) : null,
    partTitle: row.part_title ? String(row.part_title) : null,
    chapterTitle: row.chapter_title ? String(row.chapter_title) : null,
    sectionTitle: row.section_title ? String(row.section_title) : null,
    pageNumberStart: toNumOrNull(row.page_number_start),
    pageNumberEnd: toNumOrNull(row.page_number_end),
    pdfPageIndex: toNumOrNull(row.pdf_page_index),
    paragraphIndex: toNumOrNull(row.paragraph_index),
    charOffsetStart: toNumOrNull(row.char_offset_start),
    charOffsetEnd: toNumOrNull(row.char_offset_end),
    startTimeMs: toNumOrNull(row.start_time_ms),
    endTimeMs: toNumOrNull(row.end_time_ms),
    locatorDisplay: String(row.locator_display),
    originalText,
    normalizedText: String(row.normalized_text),
    tokenCount: toNumOrNull(row.token_count),
    qualityScore: storedScore ?? computed?.score ?? 100,
    qualityFlags: storedFlags ?? computed?.flags ?? [],
    extractionMethod,
    createdAt: toIso(row.created_at),
  };
}

function mapJobRow(row: Record<string, unknown>): IngestionJob {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    batchId: row.batch_id ? String(row.batch_id) : null,
    sourceId: String(row.source_id),
    status: row.status as IngestionJobStatus,
    currentStage: row.current_stage as IngestionStage,
    progressPct: Number(row.progress_pct ?? 0),
    stageCursorJson: (row.stage_cursor_json as Record<string, unknown>) ?? {},
    claimedByWorkerId: row.claimed_by_worker_id ? String(row.claimed_by_worker_id) : null,
    leaseToken: row.lease_token ? String(row.lease_token) : null,
    leaseExpiresAt: toIsoOrNull(row.lease_expires_at),
    lastHeartbeatAt: toIsoOrNull(row.last_heartbeat_at),
    nextRunAt: toIso(row.next_run_at),
    retryCount: Number(row.retry_count ?? 0),
    recoveryCount: Number(row.recovery_count ?? 0),
    errorMessage: row.error_message ? String(row.error_message) : null,
    startedAt: toIsoOrNull(row.started_at),
    finishedAt: toIsoOrNull(row.finished_at),
    updatedAt: toIso(row.updated_at),
    ...(row.source_title ? { sourceTitle: String(row.source_title) } : {}),
    ...(row.source_type ? { sourceType: row.source_type as SourceType } : {}),
    ...(row.privacy_mode ? { privacyMode: row.privacy_mode as PrivacyMode } : {}),
  };
}

function mapQuotaRow(row: Record<string, unknown>): AiUsageQuota {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    quotaProfile: String(row.quota_profile),
    dailyRequestLimit: Number(row.daily_request_limit),
    monthlyRequestLimit: Number(row.monthly_request_limit),
    dailyTokenLimit: Number(row.daily_token_limit),
    monthlyTokenLimit: Number(row.monthly_token_limit),
    monthlyEstimatedCostCapUsd: Number(row.monthly_estimated_cost_cap_usd),
    warnThresholdPct: Number(row.warn_threshold_pct),
    enforcementPolicy: row.enforcement_policy as 'warn_only' | 'hard_block',
    isSuspended: Boolean(row.is_suspended),
    updatedAt: toIso(row.updated_at),
  };
}

function mapProviderRow(row: Record<string, unknown>): UserAiProviderSettings {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    preferredProvider: 'gemini',
    keySourceMode: 'platform',
    allowCloudAi: Boolean(row.allow_cloud_ai),
    updatedAt: toIso(row.updated_at),
  };
}

function mapUsageLogRow(row: Record<string, unknown>): AiUsageLog {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    operationId: String(row.operation_id),
    attemptId: String(row.attempt_id),
    provider: String(row.provider),
    modelId: String(row.model_id),
    modelVersion: String(row.model_version),
    operationType: row.operation_type as AiOperationType,
    keySource: 'platform',
    usageCertainty: row.usage_certainty as AiUsageLog['usageCertainty'],
    inputTokensTotal: toNumOrNull(row.input_tokens_total),
    outputTokensTotal: toNumOrNull(row.output_tokens_total),
    totalTokensBilledBasis: toNumOrNull(row.total_tokens_billed_basis),
    unconfirmedReservedTokens: toNumOrNull(row.unconfirmed_reserved_tokens),
    inputTextTokens: toNumOrNull(row.input_text_tokens),
    inputAudioTokens: toNumOrNull(row.input_audio_tokens),
    inputImageTokens: toNumOrNull(row.input_image_tokens),
    inputVideoTokens: toNumOrNull(row.input_video_tokens),
    cachedInputTokens: toNumOrNull(row.cached_input_tokens),
    outputCandidatesTokens: toNumOrNull(row.output_candidates_tokens),
    thinkingTokens: toNumOrNull(row.thinking_tokens),
    serviceTierAtCall: row.service_tier_at_call as 'free_tier' | 'standard' | 'batch',
    estimatedCostUsd: toNumOrNull(row.estimated_cost_usd),
    referencePaidCostUsd: toNumOrNull(row.reference_paid_cost_usd),
    status: String(row.status),
    executedAt: toIso(row.executed_at),
  };
}

/**
 * Production Neon PostgreSQL 16/18 + pgvector 0.8+ Repository.
 * Enforces FORCE ROW LEVEL SECURITY and least-privilege role switching
 * (mirqah_app, mirqah_metering, mirqah_worker_claimer, mirqah_migrator) on every transaction.
 */
export class PostgresMirqahStore {
  private pendingJobPayloads = new Map<string, PendingJobPayload>();
  private meteringTxContext = new AsyncLocalStorage<{ ownerId: string; client: PoolClient }>();

  public getEngineInfo() {
    return {
      databaseEngine: isPostgresConfigured()
        ? ('postgresql_16_pgvector' as const)
        : ('local_preview_engine' as const),
      objectStorageProvider: 'none' as const,
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    };
  }

  private async runInMeteringTx<T>(
    ownerId: string,
    fn: (client: PoolClient) => Promise<T>
  ): Promise<T> {
    const active = this.meteringTxContext.getStore();
    if (active && active.ownerId === ownerId) {
      return fn(active.client);
    }
    return withUserTransaction(ownerId, 'metering', ({ client }) => fn(client));
  }

  /**
   * Executes AI Gateway TX-1 / TX-2 inside a SINGLE atomic PostgreSQL `mirqah_metering`
   * transaction holding `SELECT 1 FROM ai_usage_quotas ... FOR UPDATE` for true cross-process
   * concurrency safety. Business rejections carrying `code` + `statusCode` (privacy_block,
   * quota_blocked, needs_reconciliation) commit their durable audit/usage rows before rethrowing.
   */
  public async withUserMutex<T>(ownerId: string, fn: () => Promise<T> | T): Promise<T> {
    let businessError: unknown = null;
    const result = await withUserTransaction(ownerId, 'metering', async ({ client }) => {
      await client.query(
        'SELECT 1 FROM ai_usage_quotas WHERE owner_id = app_current_user_id() FOR UPDATE'
      );
      return this.meteringTxContext.run({ ownerId, client }, async () => {
        try {
          return await fn();
        } catch (err) {
          const e = err as { statusCode?: unknown; code?: unknown };
          if (typeof e?.statusCode === 'number' && typeof e?.code === 'string') {
            businessError = err;
            return undefined as unknown as T;
          }
          throw err;
        }
      });
    });
    if (businessError) {
      throw businessError;
    }
    return result;
  }

  public async getSourcePrivacyMode(ownerId: string, sourceId: string): Promise<PrivacyMode | null> {
    return this.runInMeteringTx(ownerId, async (client) => {
      const res = await client.query<{ privacy_mode: PrivacyMode }>(
        'SELECT privacy_mode FROM sources WHERE owner_id = app_current_user_id() AND id = $1::uuid',
        [sourceId]
      );
      return res.rows[0]?.privacy_mode ?? null;
    });
  }

  public setPendingJobPayload(sourceId: string, payload: PendingJobPayload): void {
    this.pendingJobPayloads.set(sourceId, payload);
  }

  public getPendingJobPayload(sourceId: string): PendingJobPayload | undefined {
    return this.pendingJobPayloads.get(sourceId);
  }

  public clearPendingJobPayload(sourceId: string): void {
    this.pendingJobPayloads.delete(sourceId);
  }

  private async hydrateSources(client: PoolClient, rows: Record<string, unknown>[]): Promise<SourceRecord[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => String(r.id));
    const [acadRes, collRes, tagRes, chunkCountRes] = await Promise.all([
      client.query<{ source_id: string; academic_node_id: string }>(
        'SELECT source_id, academic_node_id FROM source_academic_links WHERE source_id = ANY($1::uuid[])',
        [ids]
      ),
      client.query<{ source_id: string; collection_id: string }>(
        'SELECT source_id, collection_id FROM collection_sources WHERE source_id = ANY($1::uuid[])',
        [ids]
      ),
      client.query<{ source_id: string; tag_id: string }>(
        'SELECT source_id, tag_id FROM source_tags WHERE source_id = ANY($1::uuid[])',
        [ids]
      ),
      client.query<{ source_id: string; cnt: string }>(
        'SELECT source_id, COUNT(*)::text AS cnt FROM source_chunks WHERE source_id = ANY($1::uuid[]) GROUP BY source_id',
        [ids]
      ),
    ]);

    const acadMap = new Map<string, string[]>();
    for (const r of acadRes.rows) {
      const list = acadMap.get(r.source_id) ?? [];
      list.push(r.academic_node_id);
      acadMap.set(r.source_id, list);
    }
    const collMap = new Map<string, string[]>();
    for (const r of collRes.rows) {
      const list = collMap.get(r.source_id) ?? [];
      list.push(r.collection_id);
      collMap.set(r.source_id, list);
    }
    const tagMap = new Map<string, string[]>();
    for (const r of tagRes.rows) {
      const list = tagMap.get(r.source_id) ?? [];
      list.push(r.tag_id);
      tagMap.set(r.source_id, list);
    }
    const chunkMap = new Map<string, number>();
    for (const r of chunkCountRes.rows) {
      chunkMap.set(r.source_id, Number(r.cnt));
    }

    return rows.map((r) => {
      const mapped = mapSourceRow(r);
      return {
        ...mapped,
        academicNodeIds: acadMap.get(mapped.id) ?? [],
        collectionIds: collMap.get(mapped.id) ?? [],
        tagIds: tagMap.get(mapped.id) ?? [],
        chunkCount: chunkMap.get(mapped.id) ?? 0,
      };
    });
  }

  public async getActiveEmbeddingProfile(): Promise<EmbeddingProfileRecord> {
    return withRoleTransaction('app', async ({ client }) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT id, provider, model_id, model_version, dimensions, status, is_default_search, created_at, activated_at
         FROM embedding_profiles
         WHERE status = 'active' AND is_default_search = true
         ORDER BY created_at DESC
         LIMIT 1`
      );
      const row = res.rows[0];
      if (!row) {
        return {
          id: '00000000-0000-4000-8000-000000000001',
          provider: 'gemini',
          modelId: 'gemini-embedding-2',
          modelVersion: 'default',
          dimensions: 768,
          status: 'active',
          isDefaultSearch: true,
          createdAt: new Date().toISOString(),
          activatedAt: new Date().toISOString(),
        };
      }
      return {
        id: String(row.id),
        provider: String(row.provider) as EmbeddingProfileRecord['provider'],
        modelId: String(row.model_id),
        modelVersion: String(row.model_version),
        dimensions: Number(row.dimensions) as EmbeddingProfileRecord['dimensions'],
        status: row.status as EmbeddingProfileRecord['status'],
        isDefaultSearch: Boolean(row.is_default_search),
        createdAt: toIso(row.created_at),
        activatedAt: toIsoOrNull(row.activated_at),
      };
    });
  }

  // ==================== AUDIT LOGS ====================

  public async writeAuditLog(
    ownerId: string,
    actorType: AuditActorType,
    entityType: string,
    entityId: string,
    action: AuditAction,
    diffJson: Record<string, unknown> = {}
  ): Promise<AuditLogRecord> {
    if (actorType === 'admin_reconciliation') {
      return withRoleTransaction('migrator', async ({ client }) => {
        const res = await client.query<{ id: string }>(
          'SELECT write_admin_audit_log($1::uuid, $2, $3::uuid, $4, $5::jsonb) AS id',
          [ownerId, entityType, entityId, action, JSON.stringify(diffJson)]
        );
        return {
          id: res.rows[0].id,
          ownerId,
          actorType,
          entityType,
          entityId,
          action,
          diffJson,
          createdAt: new Date().toISOString(),
        };
      });
    }
    const active = this.meteringTxContext.getStore();
    if (active && active.ownerId === ownerId) {
      const res = await active.client.query<{ id: string }>(
        'SELECT write_audit_log($1, $2, $3::uuid, $4, $5::jsonb) AS id',
        [actorType, entityType, entityId, action, JSON.stringify(diffJson)]
      );
      return {
        id: res.rows[0].id,
        ownerId,
        actorType,
        entityType,
        entityId,
        action,
        diffJson,
        createdAt: new Date().toISOString(),
      };
    }
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query<{ id: string }>(
        'SELECT write_audit_log($1, $2, $3::uuid, $4, $5::jsonb) AS id',
        [actorType, entityType, entityId, action, JSON.stringify(diffJson)]
      );
      return {
        id: res.rows[0].id,
        ownerId,
        actorType,
        entityType,
        entityId,
        action,
        diffJson,
        createdAt: new Date().toISOString(),
      };
    });
  }

  public async listAuditLogs(ownerId: string, limit = 100): Promise<AuditLogRecord[]> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT id, owner_id, actor_type, entity_type, entity_id, action, diff_json, created_at
         FROM audit_logs
         WHERE owner_id = app_current_user_id()
         ORDER BY created_at DESC
         LIMIT $1`,
        [Math.min(Math.max(1, limit), 500)]
      );
      return res.rows.map((r) => ({
        id: String(r.id),
        ownerId: String(r.owner_id),
        actorType: r.actor_type as AuditActorType,
        entityType: String(r.entity_type),
        entityId: String(r.entity_id),
        action: r.action as AuditAction,
        diffJson: (r.diff_json as Record<string, unknown>) ?? {},
        createdAt: toIso(r.created_at),
      }));
    });
  }

  // ==================== AUTH & USERS ====================

  public async findUserByEmail(email: string): Promise<StoredUserRecord | undefined> {
    return withRoleTransaction('app', async ({ client }) => {
      const res = await client.query<Record<string, unknown>>(
        'SELECT * FROM auth_find_user_by_email($1)',
        [email.trim().toLowerCase()]
      );
      const r = res.rows[0];
      if (!r) return undefined;
      return {
        id: String(r.out_id),
        authProvider: r.out_auth_provider as StoredUserRecord['authProvider'],
        authSubject: String(r.out_auth_subject),
        email: String(r.out_email),
        passwordHash: r.out_password_hash ? String(r.out_password_hash) : null,
        displayName: String(r.out_display_name ?? ''),
        preferredLocale: (r.out_preferred_locale as Locale) ?? 'ar',
        preferredTheme: (r.out_preferred_theme as ThemeMode) ?? 'light',
        createdAt: toIso(r.out_created_at),
        updatedAt: toIso(r.out_updated_at),
      };
    });
  }

  public async findUserById(userId: string): Promise<StoredUserRecord | undefined> {
    return withUserTransaction(userId, 'app', async ({ client }) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT id, auth_provider, auth_subject, email, password_hash, display_name,
                preferred_locale, preferred_theme, created_at, updated_at
         FROM users
         WHERE id = app_current_user_id()`
      );
      const r = res.rows[0];
      if (!r) return undefined;
      return {
        id: String(r.id),
        authProvider: r.auth_provider as StoredUserRecord['authProvider'],
        authSubject: String(r.auth_subject),
        email: String(r.email),
        passwordHash: r.password_hash ? String(r.password_hash) : null,
        displayName: String(r.display_name ?? ''),
        preferredLocale: (r.preferred_locale as Locale) ?? 'ar',
        preferredTheme: (r.preferred_theme as ThemeMode) ?? 'light',
        createdAt: toIso(r.created_at),
        updatedAt: toIso(r.updated_at),
      };
    });
  }

  public async createUser(input: {
    email: string;
    passwordHash: string;
    displayName: string;
    preferredLocale?: Locale;
    preferredTheme?: ThemeMode;
    seedTemplate?: boolean;
  }): Promise<StoredUserRecord> {
    const normalizedEmail = input.email.trim().toLowerCase();
    const existing = await this.findUserByEmail(normalizedEmail);
    if (existing) {
      throw makeAppError('هذا البريد الإلكتروني مسجل مسبقًا', 409);
    }

    const userId = crypto.randomUUID();
    const user = await withUserTransaction(userId, 'app', async ({ client }) => {
      // Inserting into users triggers trg_users_provision_defaults automatically
      // (creates default ai_usage_quotas and user_ai_providers in PostgreSQL!).
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO users (id, auth_provider, auth_subject, email, password_hash, display_name, preferred_locale, preferred_theme)
         VALUES ($1::uuid, 'local', $2, $3, $4, $5, $6, $7)
         RETURNING id, auth_provider, auth_subject, email, password_hash, display_name,
                   preferred_locale, preferred_theme, created_at, updated_at`,
        [
          userId,
          normalizedEmail,
          normalizedEmail,
          input.passwordHash,
          input.displayName.trim() || normalizedEmail.split('@')[0],
          input.preferredLocale ?? 'ar',
          input.preferredTheme ?? 'light',
        ]
      );
      await client.query(
        'SELECT write_audit_log($1, $2, $3::uuid, $4, $5::jsonb)',
        ['user_session', 'user', userId, 'create', JSON.stringify({ email: normalizedEmail })]
      );
      const r = res.rows[0];
      return {
        id: String(r.id),
        authProvider: r.auth_provider as StoredUserRecord['authProvider'],
        authSubject: String(r.auth_subject),
        email: String(r.email),
        passwordHash: r.password_hash ? String(r.password_hash) : null,
        displayName: String(r.display_name ?? ''),
        preferredLocale: (r.preferred_locale as Locale) ?? 'ar',
        preferredTheme: (r.preferred_theme as ThemeMode) ?? 'light',
        createdAt: toIso(r.created_at),
        updatedAt: toIso(r.updated_at),
      };
    });

    if (input.seedTemplate !== false) {
      await this.seedAcademicTemplate(user.id);
    }
    return user;
  }

  public async updateUserPreferences(
    ownerId: string,
    patch: { preferredLocale?: Locale; preferredTheme?: ThemeMode; displayName?: string }
  ): Promise<StoredUserRecord> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query<Record<string, unknown>>(
        `UPDATE users
         SET preferred_locale = COALESCE($1, preferred_locale),
             preferred_theme  = COALESCE($2, preferred_theme),
             display_name     = COALESCE($3, display_name),
             updated_at       = now()
         WHERE id = app_current_user_id()
         RETURNING id, auth_provider, auth_subject, email, password_hash, display_name,
                   preferred_locale, preferred_theme, created_at, updated_at`,
        [
          patch.preferredLocale ?? null,
          patch.preferredTheme ?? null,
          patch.displayName?.trim() || null,
        ]
      );
      const r = res.rows[0];
      if (!r) throw makeAppError('المستخدم غير موجود', 404);
      return {
        id: String(r.id),
        authProvider: r.auth_provider as StoredUserRecord['authProvider'],
        authSubject: String(r.auth_subject),
        email: String(r.email),
        passwordHash: r.password_hash ? String(r.password_hash) : null,
        displayName: String(r.display_name ?? ''),
        preferredLocale: (r.preferred_locale as Locale) ?? 'ar',
        preferredTheme: (r.preferred_theme as ThemeMode) ?? 'light',
        createdAt: toIso(r.created_at),
        updatedAt: toIso(r.updated_at),
      };
    });
  }

  public async seedAcademicTemplate(ownerId: string): Promise<Map<string, string>> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const keyToId = new Map<string, string>();
      const keyToRootId = new Map<string, string>();

      for (const tpl of STARTER_ACADEMIC_TEMPLATE) {
        const id = crypto.randomUUID();
        const parentId = tpl.parentKey ? keyToId.get(tpl.parentKey) ?? null : null;
        const programRootId = tpl.parentKey ? keyToRootId.get(tpl.parentKey) ?? id : id;

        await client.query(
          `INSERT INTO academic_nodes (
             id, owner_id, parent_id, program_root_id, level_type, title, title_en, description, sort_order, is_template_origin
           ) VALUES ($1::uuid, app_current_user_id(), $2::uuid, $3::uuid, $4, $5, $6, $7, $8, true)`,
          [id, parentId, programRootId, tpl.levelType, tpl.title, tpl.titleEn, tpl.description, tpl.sortOrder]
        );
        keyToId.set(tpl.key, id);
        keyToRootId.set(tpl.key, programRootId);
      }
      return keyToId;
    });
  }

  public async seedStarterScholarlyCorpus(ownerId: string): Promise<{ seededSources: number; seededTopics: number }> {
    const existingNodes = await this.listAcademicNodes(ownerId);
    const keyToNodeId = new Map<string, string>();
    if (existingNodes.length === 0) {
      const created = await this.seedAcademicTemplate(ownerId);
      created.forEach((v, k) => keyToNodeId.set(k, v));
    } else {
      for (const tpl of STARTER_ACADEMIC_TEMPLATE) {
        const found = existingNodes.find((n) => n.title === tpl.title);
        if (found) keyToNodeId.set(tpl.key, found.id);
      }
    }

    const sourceKeyToId = new Map<string, string>();
    const chunkLookup = new Map<string, SourceChunk>();
    let seededSources = 0;

    for (const sample of STARTER_SAMPLE_SOURCES) {
      const existingList = await this.listSources(ownerId, { search: sample.title });
      const already = existingList.find((s) => s.title === sample.title);
      if (already) {
        sourceKeyToId.set(sample.key, already.id);
        const chs = await this.listSourceChunks(ownerId, already.id);
        for (const ch of chs) {
          if (ch.pageNumberStart !== null) {
            chunkLookup.set(`${sample.key}:${ch.pageNumberStart}`, ch);
          }
        }
        continue;
      }

      const academicNodeIds = sample.academicKeys
        .map((k) => keyToNodeId.get(k))
        .filter((v): v is string => Boolean(v));

      const source = await this.createSource(ownerId, {
        title: sample.title,
        author: sample.author,
        publisher: sample.publisher,
        publicationYear: sample.publicationYear,
        sourceType: sample.sourceType,
        volumeNumber: sample.volumeNumber,
        volumeLabel: sample.volumeLabel,
        totalPages: sample.pages[sample.pages.length - 1]?.pageNumber ?? sample.pages.length,
        privacyMode: 'standard',
        processingStatus: 'completed',
        reviewStatus: 'approved',
        summary: sample.summary,
        academicNodeIds,
      });
      sourceKeyToId.set(sample.key, source.id);
      seededSources += 1;

      await this.replaceSourceToc(
        ownerId,
        source.id,
        sample.pages.map((p) => ({
          headingLevel: 1,
          title: p.chapterTitle,
          volumeNumber: sample.volumeNumber,
          pageNumberStart: p.pageNumber,
          pageNumberEnd: p.pageNumber,
        }))
      );

      const drafts: ChunkDraft[] = sample.pages.map((p, idx) => {
        const quality = scoreArabicTextQuality(p.text);
        return {
          chunkIndex: idx,
          volumeNumber: sample.volumeNumber,
          volumeLabel: sample.volumeLabel,
          partTitle: null,
          chapterTitle: p.chapterTitle,
          sectionTitle: null,
          pageNumberStart: p.pageNumber,
          pageNumberEnd: p.pageNumber,
          pdfPageIndex: p.pageNumber >= 1 ? p.pageNumber : null,
          paragraphIndex: 1,
          charOffsetStart: 0,
          charOffsetEnd: p.text.length,
          startTimeMs: null,
          endTimeMs: null,
          locatorDisplay: buildLocatorDisplay({
            volumeNumber: sample.volumeNumber,
            volumeLabel: sample.volumeLabel,
            pageNumberStart: p.pageNumber,
            pageNumberEnd: p.pageNumber,
          }),
          originalText: p.text,
          normalizedText: normalizeArabicText(p.text),
          tokenCount: estimateTokenCount(p.text),
          qualityScore: quality.score,
          qualityFlags: quality.flags,
          extractionMethod: 'text_layer',
        };
      });

      const createdChunks = await this.upsertSourceChunks(ownerId, source.id, drafts);
      createdChunks.forEach((ch, idx) => {
        const pageNum = sample.pages[idx]?.pageNumber;
        if (pageNum !== undefined) {
          chunkLookup.set(`${sample.key}:${pageNum}`, ch);
        }
      });
    }

    const topicKeyToId = new Map<string, string>();
    let seededTopics = 0;

    for (const t of STARTER_SAMPLE_KNOWLEDGE.topics) {
      const topic = await this.upsertTopic(ownerId, {
        canonicalName: t.canonicalName,
        definition: t.definition,
        groundedSummary: t.groundedSummary,
        agreementsSummary: t.agreementsSummary,
        differencesSummary: t.differencesSummary,
      });
      topicKeyToId.set(t.key, topic.id);
      seededTopics += 1;
    }

    for (const m of STARTER_SAMPLE_KNOWLEDGE.mentions) {
      const topicId = topicKeyToId.get(m.topicKey);
      const sourceId = sourceKeyToId.get(m.sourceKey);
      const ch = chunkLookup.get(`${m.sourceKey}:${m.pageNumber}`);
      if (!topicId || !sourceId || !ch) continue;
      await this.createTopicMention(ownerId, {
        topicId,
        sourceId,
        chunkId: ch.id,
        subAxis: m.subAxis,
        verbatimQuote: m.verbatimQuote,
        aiExplanation: m.aiExplanation,
        stanceType: m.stanceType,
        verificationStatus: 'user_verified',
      });
    }

    for (const e of STARTER_SAMPLE_KNOWLEDGE.edges) {
      const fromTopicId = topicKeyToId.get(e.fromTopicKey);
      const toTopicId = topicKeyToId.get(e.toTopicKey);
      if (!fromTopicId || !toTopicId) continue;
      const evidence = e.evidenceRefs
        .map((ref) => {
          const sid = sourceKeyToId.get(ref.sourceKey);
          const ch = chunkLookup.get(`${ref.sourceKey}:${ref.pageNumber}`);
          return sid && ch ? { sourceId: sid, chunkId: ch.id } : null;
        })
        .filter((x): x is { sourceId: string; chunkId: string } => Boolean(x));
      if (evidence.length === 0) continue;
      await this.createTopicEdgeWithEvidence(ownerId, {
        fromTopicId,
        toTopicId,
        relationType: e.relationType,
        confidenceScore: e.confidenceScore,
        rationale: e.rationale,
        isUserVerified: true,
        evidence,
      });
    }

    for (const g of STARTER_SAMPLE_KNOWLEDGE.glossary) {
      const sourceId = sourceKeyToId.get(g.sourceKey);
      const ch = chunkLookup.get(`${g.sourceKey}:${g.pageNumber}`);
      const topicId = topicKeyToId.get(g.topicKey) ?? null;
      if (!sourceId) continue;
      await this.createGlossaryItem(ownerId, {
        term: g.term,
        definitionText: g.definitionText,
        sourceId,
        chunkId: ch?.id ?? null,
        topicId,
        locatorDisplay: ch?.locatorDisplay ?? null,
      });
    }

    return { seededSources, seededTopics };
  }

  // ==================== ACADEMIC HIERARCHY ====================

  public async listAcademicNodes(ownerId: string): Promise<AcademicNode[]> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT an.id, an.owner_id, an.parent_id, an.program_root_id, an.level_type,
                an.title, an.title_en, an.description, an.sort_order, an.is_template_origin,
                an.created_at, an.updated_at,
                COUNT(sal.source_id)::int AS source_count
         FROM academic_nodes an
         LEFT JOIN source_academic_links sal
           ON sal.owner_id = an.owner_id AND sal.academic_node_id = an.id
         WHERE an.owner_id = app_current_user_id()
         GROUP BY an.id
         ORDER BY an.sort_order ASC, an.title ASC`
      );
      return res.rows.map((r) => ({
        id: String(r.id),
        ownerId: String(r.owner_id),
        parentId: r.parent_id ? String(r.parent_id) : null,
        programRootId: String(r.program_root_id),
        levelType: r.level_type as AcademicLevelType,
        title: String(r.title),
        titleEn: r.title_en ? String(r.title_en) : null,
        description: r.description ? String(r.description) : null,
        sortOrder: Number(r.sort_order ?? 0),
        isTemplateOrigin: Boolean(r.is_template_origin),
        createdAt: toIso(r.created_at),
        updatedAt: toIso(r.updated_at),
        sourceCount: Number(r.source_count ?? 0),
      }));
    });
  }

  public async createAcademicNode(
    ownerId: string,
    input: {
      parentId?: string | null;
      levelType: AcademicLevelType;
      title: string;
      titleEn?: string | null;
      description?: string | null;
      sortOrder?: number;
    }
  ): Promise<AcademicNode> {
    try {
      return await withUserTransaction(ownerId, 'app', async ({ client }) => {
        const id: string = crypto.randomUUID();
        let programRootId: string = id;
        const parentId = input.parentId || null;

        if (parentId) {
          const pRes = await client.query<{ program_root_id: string }>(
            'SELECT program_root_id FROM academic_nodes WHERE owner_id = app_current_user_id() AND id = $1::uuid',
            [parentId]
          );
          if (!pRes.rows[0]) {
            throw makeAppError('العقدة الأب غير موجودة', 404);
          }
          programRootId = pRes.rows[0].program_root_id;
        }

        const res = await client.query<Record<string, unknown>>(
          `INSERT INTO academic_nodes (
             id, owner_id, parent_id, program_root_id, level_type, title, title_en, description, sort_order, is_template_origin
           ) VALUES ($1::uuid, app_current_user_id(), $2::uuid, $3::uuid, $4, $5, $6, $7, $8, false)
           RETURNING *`,
          [
            id,
            parentId,
            programRootId,
            input.levelType,
            input.title.trim(),
            input.titleEn?.trim() || null,
            input.description?.trim() || null,
            input.sortOrder ?? 0,
          ]
        );
        await client.query(
          'SELECT write_audit_log($1, $2, $3::uuid, $4, $5::jsonb)',
          ['user_session', 'academic_node', id, 'create', JSON.stringify({ title: input.title.trim(), parentId })]
        );
        const r = res.rows[0];
        return {
          id: String(r.id),
          ownerId: String(r.owner_id),
          parentId: r.parent_id ? String(r.parent_id) : null,
          programRootId: String(r.program_root_id),
          levelType: r.level_type as AcademicLevelType,
          title: String(r.title),
          titleEn: r.title_en ? String(r.title_en) : null,
          description: r.description ? String(r.description) : null,
          sortOrder: Number(r.sort_order ?? 0),
          isTemplateOrigin: Boolean(r.is_template_origin),
          createdAt: toIso(r.created_at),
          updatedAt: toIso(r.updated_at),
          sourceCount: 0,
        };
      });
    } catch (err) {
      throw mapPgError(err);
    }
  }

  public async updateAcademicNode(
    ownerId: string,
    nodeId: string,
    patch: {
      parentId?: string | null;
      levelType?: AcademicLevelType;
      title?: string;
      titleEn?: string | null;
      description?: string | null;
      sortOrder?: number;
    }
  ): Promise<AcademicNode> {
    try {
      return await withUserTransaction(ownerId, 'app', async ({ client }) => {
        const curRes = await client.query<Record<string, unknown>>(
          'SELECT * FROM academic_nodes WHERE owner_id = app_current_user_id() AND id = $1::uuid',
          [nodeId]
        );
        const current = curRes.rows[0];
        if (!current) throw makeAppError('العقدة غير موجودة', 404);

        const nextParentId =
          patch.parentId !== undefined ? (patch.parentId || null) : (current.parent_id ? String(current.parent_id) : null);

        // PostgreSQL BEFORE/AFTER triggers enforce cycle detection, depth limit, and recursive
        // program_root_id propagation across all descendants automatically!
        const res = await client.query<Record<string, unknown>>(
          `UPDATE academic_nodes
           SET parent_id   = $2::uuid,
               level_type  = COALESCE($3, level_type),
               title       = COALESCE($4, title),
               title_en    = CASE WHEN $5::boolean THEN $6 ELSE title_en END,
               description = CASE WHEN $7::boolean THEN $8 ELSE description END,
               sort_order  = COALESCE($9, sort_order),
               updated_at  = now()
           WHERE owner_id = app_current_user_id() AND id = $1::uuid
           RETURNING *`,
          [
            nodeId,
            nextParentId,
            patch.levelType ?? null,
            patch.title?.trim() || null,
            patch.titleEn !== undefined,
            patch.titleEn?.trim() || null,
            patch.description !== undefined,
            patch.description?.trim() || null,
            patch.sortOrder ?? null,
          ]
        );
        const r = res.rows[0];
        await client.query(
          'SELECT write_audit_log($1, $2, $3::uuid, $4, $5::jsonb)',
          ['user_session', 'academic_node', nodeId, 'update', JSON.stringify({ parentId: nextParentId, programRootId: r.program_root_id })]
        );
        return {
          id: String(r.id),
          ownerId: String(r.owner_id),
          parentId: r.parent_id ? String(r.parent_id) : null,
          programRootId: String(r.program_root_id),
          levelType: r.level_type as AcademicLevelType,
          title: String(r.title),
          titleEn: r.title_en ? String(r.title_en) : null,
          description: r.description ? String(r.description) : null,
          sortOrder: Number(r.sort_order ?? 0),
          isTemplateOrigin: Boolean(r.is_template_origin),
          createdAt: toIso(r.created_at),
          updatedAt: toIso(r.updated_at),
        };
      });
    } catch (err) {
      throw mapPgError(err);
    }
  }

  public async deleteAcademicNode(ownerId: string, nodeId: string): Promise<{ deletedCount: number }> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const subRes = await client.query<{ id: string }>(
        `WITH RECURSIVE sub AS (
           SELECT id FROM academic_nodes WHERE owner_id = app_current_user_id() AND id = $1::uuid
           UNION ALL
           SELECT a.id FROM academic_nodes a
           JOIN sub s ON a.parent_id = s.id
           WHERE a.owner_id = app_current_user_id()
         )
         SELECT id FROM sub`,
        [nodeId]
      );
      if (subRes.rows.length === 0) throw makeAppError('العقدة غير موجودة', 404);
      const count = subRes.rows.length;
      await client.query(
        'DELETE FROM academic_nodes WHERE owner_id = app_current_user_id() AND id = $1::uuid',
        [nodeId]
      );
      await client.query(
        'SELECT write_audit_log($1, $2, $3::uuid, $4, $5::jsonb)',
        ['user_session', 'academic_node', nodeId, 'delete', JSON.stringify({ deletedCount: count })]
      );
      return { deletedCount: count };
    });
  }

  // ==================== SERIES, COLLECTIONS, TAGS ====================

  public async listSeries(ownerId: string): Promise<SeriesRecord[]> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query<Record<string, unknown>>(
        'SELECT * FROM series WHERE owner_id = app_current_user_id() ORDER BY created_at DESC'
      );
      return res.rows.map((r) => ({
        id: String(r.id),
        ownerId: String(r.owner_id),
        title: String(r.title),
        author: r.author ? String(r.author) : null,
        publisher: r.publisher ? String(r.publisher) : null,
        totalVolumes: toNumOrNull(r.total_volumes),
        notes: r.notes ? String(r.notes) : null,
        createdAt: toIso(r.created_at),
        updatedAt: toIso(r.updated_at),
      }));
    });
  }

  public async createSeries(
    ownerId: string,
    input: { title: string; author?: string | null; publisher?: string | null; totalVolumes?: number | null; notes?: string | null }
  ): Promise<SeriesRecord> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO series (owner_id, title, author, publisher, total_volumes, notes)
         VALUES (app_current_user_id(), $1, $2, $3, $4, $5)
         RETURNING *`,
        [
          input.title.trim(),
          input.author?.trim() || null,
          input.publisher?.trim() || null,
          input.totalVolumes ?? null,
          input.notes?.trim() || null,
        ]
      );
      const r = res.rows[0];
      await client.query(
        'SELECT write_audit_log($1, $2, $3::uuid, $4, $5::jsonb)',
        ['user_session', 'series', r.id, 'create', JSON.stringify({ title: r.title })]
      );
      return {
        id: String(r.id),
        ownerId: String(r.owner_id),
        title: String(r.title),
        author: r.author ? String(r.author) : null,
        publisher: r.publisher ? String(r.publisher) : null,
        totalVolumes: toNumOrNull(r.total_volumes),
        notes: r.notes ? String(r.notes) : null,
        createdAt: toIso(r.created_at),
        updatedAt: toIso(r.updated_at),
      };
    });
  }

  public async deleteSeries(ownerId: string, seriesId: string): Promise<void> {
    await withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query(
        'DELETE FROM series WHERE owner_id = app_current_user_id() AND id = $1::uuid',
        [seriesId]
      );
      if (res.rowCount === 0) throw makeAppError('السلسلة غير موجودة', 404);
    });
  }

  public async listCollections(ownerId: string): Promise<CollectionRecord[]> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query<Record<string, unknown>>(
        'SELECT * FROM collections WHERE owner_id = app_current_user_id() ORDER BY created_at DESC'
      );
      return res.rows.map((r) => ({
        id: String(r.id),
        ownerId: String(r.owner_id),
        parentCollectionId: r.parent_collection_id ? String(r.parent_collection_id) : null,
        name: String(r.name),
        description: r.description ? String(r.description) : null,
        createdAt: toIso(r.created_at),
      }));
    });
  }

  public async createCollection(
    ownerId: string,
    input: { name: string; description?: string | null; parentCollectionId?: string | null }
  ): Promise<CollectionRecord> {
    try {
      return await withUserTransaction(ownerId, 'app', async ({ client }) => {
        const res = await client.query<Record<string, unknown>>(
          `INSERT INTO collections (owner_id, parent_collection_id, name, description)
           VALUES (app_current_user_id(), $1::uuid, $2, $3)
           RETURNING *`,
          [input.parentCollectionId || null, input.name.trim(), input.description?.trim() || null]
        );
        const r = res.rows[0];
        return {
          id: String(r.id),
          ownerId: String(r.owner_id),
          parentCollectionId: r.parent_collection_id ? String(r.parent_collection_id) : null,
          name: String(r.name),
          description: r.description ? String(r.description) : null,
          createdAt: toIso(r.created_at),
        };
      });
    } catch (err) {
      throw mapPgError(err);
    }
  }

  public async deleteCollection(ownerId: string, collectionId: string): Promise<void> {
    await withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query(
        'DELETE FROM collections WHERE owner_id = app_current_user_id() AND id = $1::uuid',
        [collectionId]
      );
      if (res.rowCount === 0) throw makeAppError('المجموعة غير موجودة', 404);
    });
  }

  public async listTags(ownerId: string): Promise<TagRecord[]> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query<Record<string, unknown>>(
        'SELECT * FROM tags WHERE owner_id = app_current_user_id() ORDER BY name ASC'
      );
      return res.rows.map((r) => ({
        id: String(r.id),
        ownerId: String(r.owner_id),
        name: String(r.name),
        createdAt: toIso(r.created_at),
      }));
    });
  }

  // ==================== SOURCES, TOC, CHUNKS, EMBEDDINGS ====================

  public async listSources(
    ownerId: string,
    filters?: {
      sourceType?: string;
      academicNodeId?: string;
      collectionId?: string;
      seriesId?: string;
      tagId?: string;
      reviewStatus?: string;
      privacyMode?: string;
      processingStatus?: string;
      search?: string;
      query?: string;
    }
  ): Promise<SourceRecord[]> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const clauses = ['s.owner_id = app_current_user_id()'];
      const params: unknown[] = [];

      if (filters?.sourceType) {
        params.push(filters.sourceType);
        clauses.push(`s.source_type = $${params.length}`);
      }
      if (filters?.seriesId) {
        params.push(filters.seriesId);
        clauses.push(`s.series_id = $${params.length}::uuid`);
      }
      if (filters?.privacyMode) {
        params.push(filters.privacyMode);
        clauses.push(`s.privacy_mode = $${params.length}`);
      }
      if (filters?.processingStatus) {
        params.push(filters.processingStatus);
        clauses.push(`s.processing_status = $${params.length}`);
      }
      if (filters?.reviewStatus) {
        params.push(filters.reviewStatus);
        clauses.push(`s.review_status = $${params.length}`);
      }
      if (filters?.collectionId) {
        params.push(filters.collectionId);
        clauses.push(
          `EXISTS (SELECT 1 FROM collection_sources cs WHERE cs.owner_id = s.owner_id AND cs.source_id = s.id AND cs.collection_id = $${params.length}::uuid)`
        );
      }
      if (filters?.tagId) {
        params.push(filters.tagId);
        clauses.push(
          `EXISTS (SELECT 1 FROM source_tags st WHERE st.owner_id = s.owner_id AND st.source_id = s.id AND st.tag_id = $${params.length}::uuid)`
        );
      }
      if (filters?.academicNodeId) {
        params.push(filters.academicNodeId);
        clauses.push(
          `EXISTS (
             WITH RECURSIVE sub AS (
               SELECT id FROM academic_nodes WHERE owner_id = app_current_user_id() AND id = $${params.length}::uuid
               UNION ALL
               SELECT a.id FROM academic_nodes a JOIN sub ON a.parent_id = sub.id WHERE a.owner_id = app_current_user_id()
             )
             SELECT 1 FROM source_academic_links sal
             WHERE sal.owner_id = s.owner_id AND sal.source_id = s.id AND sal.academic_node_id IN (SELECT id FROM sub)
           )`
        );
      }

      const res = await client.query<Record<string, unknown>>(
        `SELECT s.* FROM sources s WHERE ${clauses.join(' AND ')} ORDER BY s.created_at DESC`,
        params
      );
      let hydrated = await this.hydrateSources(client, res.rows);
      const searchStr = filters?.search?.trim() || filters?.query?.trim();
      if (searchStr) {
        const normQ = normalizeArabicText(searchStr);
        hydrated = hydrated.filter((s) =>
          normalizeArabicText(`${s.title} ${s.author ?? ''} ${s.publisher ?? ''} ${s.summary ?? ''}`).includes(normQ)
        );
      }
      return hydrated;
    });
  }

  public async getSourceById(ownerId: string, sourceId: string): Promise<SourceRecord | null> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query<Record<string, unknown>>(
        'SELECT * FROM sources WHERE owner_id = app_current_user_id() AND id = $1::uuid',
        [sourceId]
      );
      if (!res.rows[0]) return null;
      const [hydrated] = await this.hydrateSources(client, res.rows);
      return hydrated ?? null;
    });
  }

  public async findSourceBySha256(ownerId: string, sha256Hash: string): Promise<SourceRecord | null> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query<Record<string, unknown>>(
        'SELECT * FROM sources WHERE owner_id = app_current_user_id() AND sha256_hash = $1 LIMIT 1',
        [sha256Hash]
      );
      if (!res.rows[0]) return null;
      const [hydrated] = await this.hydrateSources(client, res.rows);
      return hydrated ?? null;
    });
  }

  public async createSource(
    ownerId: string,
    input: {
      title: string;
      subtitle?: string | null;
      author?: string | null;
      editorVerifier?: string | null;
      publisher?: string | null;
      edition?: string | null;
      publicationYear?: string | null;
      language?: string;
      sourceType: SourceType;
      seriesId?: string | null;
      volumeNumber?: number | null;
      volumeLabel?: string | null;
      totalPages?: number | null;
      durationMs?: number | null;
      originalFilename?: string | null;
      mimeType?: string | null;
      fileSizeBytes?: number | null;
      sha256Hash?: string | null;
      storageProvider?: 'none' | 'r2' | 's3' | 'b2' | 'gcs';
      storageKey?: string | null;
      externalUrl?: string | null;
      privacyMode?: PrivacyMode;
      processingStatus?: ProcessingStatus;
      reviewStatus?: ReviewStatus;
      summary?: string | null;
      academicNodeIds?: string[];
      collectionIds?: string[];
      tagNames?: string[];
    }
  ): Promise<SourceRecord> {
    if (input.sha256Hash) {
      const dup = await this.findSourceBySha256(ownerId, input.sha256Hash);
      if (dup) {
        throw makeAppError(`هذا الملف مرفوع مسبقًا بعنوان: «${dup.title}»`, 409, {
          duplicateSourceId: dup.id,
        });
      }
    }

    try {
      return await withUserTransaction(ownerId, 'app', async ({ client }) => {
        const res = await client.query<Record<string, unknown>>(
          `INSERT INTO sources (
             owner_id, series_id, title, subtitle, author, editor_verifier, publisher, edition,
             publication_year, language, source_type, volume_number, volume_label, total_pages,
             duration_ms, original_filename, mime_type, file_size_bytes, sha256_hash,
             storage_provider, storage_key, external_url, privacy_mode, processing_status,
             review_status, summary
           ) VALUES (
             app_current_user_id(), $1::uuid, $2, $3, $4, $5, $6, $7,
             $8, $9, $10, $11, $12, $13,
             $14, $15, $16, $17, $18,
             $19, $20, $21, $22, $23,
             $24, $25
           ) RETURNING *`,
          [
            input.seriesId || null,
            input.title.trim(),
            input.subtitle?.trim() || null,
            input.author?.trim() || null,
            input.editorVerifier?.trim() || null,
            input.publisher?.trim() || null,
            input.edition?.trim() || null,
            input.publicationYear?.trim() || null,
            input.language ?? 'ar',
            input.sourceType,
            input.volumeNumber ?? null,
            input.volumeLabel?.trim() || null,
            input.totalPages ?? null,
            input.durationMs ?? null,
            input.originalFilename ?? null,
            input.mimeType ?? null,
            input.fileSizeBytes ?? null,
            input.sha256Hash ?? null,
            input.storageProvider ?? 'none',
            input.storageKey ?? null,
            input.externalUrl?.trim() || null,
            input.privacyMode ?? 'standard',
            input.processingStatus ?? 'pending',
            input.reviewStatus ?? 'pending',
            input.summary?.trim() || null,
          ]
        );
        const sourceId = String(res.rows[0].id);

        if (input.academicNodeIds?.length) {
          for (const nid of new Set(input.academicNodeIds)) {
            await client.query(
              `INSERT INTO source_academic_links (owner_id, source_id, academic_node_id, link_origin)
               VALUES (app_current_user_id(), $1::uuid, $2::uuid, 'user_confirmed')
               ON CONFLICT (owner_id, source_id, academic_node_id) DO NOTHING`,
              [sourceId, nid]
            );
          }
        }
        if (input.collectionIds?.length) {
          for (const cid of new Set(input.collectionIds)) {
            await client.query(
              `INSERT INTO collection_sources (owner_id, collection_id, source_id)
               VALUES (app_current_user_id(), $1::uuid, $2::uuid)
               ON CONFLICT DO NOTHING`,
              [cid, sourceId]
            );
          }
        }
        if (input.tagNames?.length) {
          for (const rawName of input.tagNames) {
            const clean = rawName.trim();
            if (!clean) continue;
            const tRes = await client.query<{ id: string }>(
              `INSERT INTO tags (owner_id, name)
               VALUES (app_current_user_id(), $1)
               ON CONFLICT (owner_id, lower(name)) DO UPDATE SET name = EXCLUDED.name
               RETURNING id`,
              [clean]
            );
            await client.query(
              `INSERT INTO source_tags (owner_id, source_id, tag_id)
               VALUES (app_current_user_id(), $1::uuid, $2::uuid)
               ON CONFLICT DO NOTHING`,
              [sourceId, tRes.rows[0].id]
            );
          }
        }

        await client.query(
          'SELECT write_audit_log($1, $2, $3::uuid, $4, $5::jsonb)',
          [
            'user_session',
            'source',
            sourceId,
            'create',
            JSON.stringify({
              title: input.title.trim(),
              sourceType: input.sourceType,
              privacyMode: input.privacyMode ?? 'standard',
            }),
          ]
        );

        const [hydrated] = await this.hydrateSources(client, res.rows);
        return hydrated;
      });
    } catch (err) {
      throw mapPgError(err);
    }
  }

  public async updateSource(
    ownerId: string,
    sourceId: string,
    patch: {
      title?: string;
      subtitle?: string | null;
      author?: string | null;
      editorVerifier?: string | null;
      publisher?: string | null;
      edition?: string | null;
      publicationYear?: string | null;
      seriesId?: string | null;
      volumeNumber?: number | null;
      volumeLabel?: string | null;
      totalPages?: number | null;
      privacyMode?: PrivacyMode;
      processingStatus?: ProcessingStatus;
      reviewStatus?: ReviewStatus;
      aiReportJson?: AiAnalysisReport | null;
      summary?: string | null;
      academicNodeIds?: string[];
      collectionIds?: string[];
      tagNames?: string[];
    },
    actorType: AuditActorType = 'user_session'
  ): Promise<SourceRecord> {
    try {
      return await withUserTransaction(ownerId, 'app', async ({ client }) => {
        const cur = await client.query<Record<string, unknown>>(
          'SELECT * FROM sources WHERE owner_id = app_current_user_id() AND id = $1::uuid',
          [sourceId]
        );
        if (!cur.rows[0]) throw makeAppError('المصدر غير موجود', 404);

        const sets: string[] = ['updated_at = now()'];
        const params: unknown[] = [sourceId];
        const addSet = (col: string, val: unknown, cast = '') => {
          params.push(val);
          sets.push(`${col} = $${params.length}${cast}`);
        };

        if (patch.title !== undefined && patch.title.trim()) addSet('title', patch.title.trim());
        if (patch.subtitle !== undefined) addSet('subtitle', patch.subtitle?.trim() || null);
        if (patch.author !== undefined) addSet('author', patch.author?.trim() || null);
        if (patch.editorVerifier !== undefined) addSet('editor_verifier', patch.editorVerifier?.trim() || null);
        if (patch.publisher !== undefined) addSet('publisher', patch.publisher?.trim() || null);
        if (patch.edition !== undefined) addSet('edition', patch.edition?.trim() || null);
        if (patch.publicationYear !== undefined) addSet('publication_year', patch.publicationYear?.trim() || null);
        if (patch.seriesId !== undefined) addSet('series_id', patch.seriesId || null, '::uuid');
        if (patch.volumeNumber !== undefined) addSet('volume_number', patch.volumeNumber);
        if (patch.volumeLabel !== undefined) addSet('volume_label', patch.volumeLabel?.trim() || null);
        if (patch.totalPages !== undefined) addSet('total_pages', patch.totalPages);
        if (patch.privacyMode !== undefined) addSet('privacy_mode', patch.privacyMode);
        if (patch.processingStatus !== undefined) addSet('processing_status', patch.processingStatus);
        if (patch.reviewStatus !== undefined) addSet('review_status', patch.reviewStatus);
        if (patch.aiReportJson !== undefined) {
          addSet('ai_report_json', patch.aiReportJson ? JSON.stringify(patch.aiReportJson) : null, '::jsonb');
        }
        if (patch.summary !== undefined) addSet('summary', patch.summary?.trim() || null);

        const res = await client.query<Record<string, unknown>>(
          `UPDATE sources SET ${sets.join(', ')} WHERE owner_id = app_current_user_id() AND id = $1::uuid RETURNING *`,
          params
        );

        if (patch.academicNodeIds !== undefined) {
          await client.query(
            'DELETE FROM source_academic_links WHERE owner_id = app_current_user_id() AND source_id = $1::uuid',
            [sourceId]
          );
          for (const nid of new Set(patch.academicNodeIds)) {
            await client.query(
              `INSERT INTO source_academic_links (owner_id, source_id, academic_node_id, link_origin)
               VALUES (app_current_user_id(), $1::uuid, $2::uuid, 'user_confirmed')
               ON CONFLICT DO NOTHING`,
              [sourceId, nid]
            );
          }
        }
        if (patch.collectionIds !== undefined) {
          await client.query(
            'DELETE FROM collection_sources WHERE owner_id = app_current_user_id() AND source_id = $1::uuid',
            [sourceId]
          );
          for (const cid of new Set(patch.collectionIds)) {
            await client.query(
              `INSERT INTO collection_sources (owner_id, collection_id, source_id)
               VALUES (app_current_user_id(), $1::uuid, $2::uuid)
               ON CONFLICT DO NOTHING`,
              [cid, sourceId]
            );
          }
        }
        if (patch.tagNames !== undefined) {
          await client.query(
            'DELETE FROM source_tags WHERE owner_id = app_current_user_id() AND source_id = $1::uuid',
            [sourceId]
          );
          for (const rawName of patch.tagNames) {
            const clean = rawName.trim();
            if (!clean) continue;
            const tRes = await client.query<{ id: string }>(
              `INSERT INTO tags (owner_id, name)
               VALUES (app_current_user_id(), $1)
               ON CONFLICT (owner_id, lower(name)) DO UPDATE SET name = EXCLUDED.name
               RETURNING id`,
              [clean]
            );
            await client.query(
              `INSERT INTO source_tags (owner_id, source_id, tag_id)
               VALUES (app_current_user_id(), $1::uuid, $2::uuid)
               ON CONFLICT DO NOTHING`,
              [sourceId, tRes.rows[0].id]
            );
          }
        }

        const auditAction: AuditAction = patch.reviewStatus === 'approved' ? 'approve_ai' : 'update';
        await client.query(
          'SELECT write_audit_log($1, $2, $3::uuid, $4, $5::jsonb)',
          [
            actorType === 'admin_reconciliation' ? 'system_worker' : actorType,
            'source',
            sourceId,
            auditAction,
            JSON.stringify({
              privacyMode: patch.privacyMode,
              reviewStatus: patch.reviewStatus,
              processingStatus: patch.processingStatus,
            }),
          ]
        );

        const [hydrated] = await this.hydrateSources(client, res.rows);
        return hydrated;
      });
    } catch (err) {
      throw mapPgError(err);
    }
  }

  public async setSourceAcademicLinks(
    ownerId: string,
    sourceId: string,
    academicNodeIds: string[],
    origin: 'user_manual' | 'ai_suggested' | 'ai_approved' = 'user_manual',
    appendOnly = false
  ): Promise<void> {
    await withUserTransaction(ownerId, 'app', async ({ client }) => {
      if (!appendOnly) {
        await client.query(
          'DELETE FROM source_academic_links WHERE owner_id = app_current_user_id() AND source_id = $1::uuid',
          [sourceId]
        );
      }
      const pgOrigin = origin === 'ai_suggested' ? 'ai_suggested' : 'user_confirmed';
      for (const nid of new Set(academicNodeIds)) {
        await client.query(
          `INSERT INTO source_academic_links (owner_id, source_id, academic_node_id, link_origin)
           VALUES (app_current_user_id(), $1::uuid, $2::uuid, $3)
           ON CONFLICT (owner_id, source_id, academic_node_id) DO NOTHING`,
          [sourceId, nid, pgOrigin]
        );
      }
    });
  }

  public async listSourceChunks(ownerId: string, sourceId: string): Promise<SourceChunk[]> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM source_chunks
         WHERE owner_id = app_current_user_id() AND source_id = $1::uuid
         ORDER BY chunk_index ASC`,
        [sourceId]
      );
      return res.rows.map(mapChunkRow);
    });
  }

  public async listSourceToc(ownerId: string, sourceId: string): Promise<SourceTocEntry[]> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM source_toc_entries
         WHERE owner_id = app_current_user_id() AND source_id = $1::uuid
         ORDER BY sort_order ASC`,
        [sourceId]
      );
      return res.rows.map((r) => ({
        id: String(r.id),
        ownerId: String(r.owner_id),
        sourceId: String(r.source_id),
        parentTocId: r.parent_toc_id ? String(r.parent_toc_id) : null,
        headingLevel: Number(r.heading_level),
        title: String(r.title),
        volumeNumber: toNumOrNull(r.volume_number),
        pageNumberStart: toNumOrNull(r.page_number_start),
        pageNumberEnd: toNumOrNull(r.page_number_end),
        pdfPageIndex: toNumOrNull(r.pdf_page_index),
        startTimeMs: toNumOrNull(r.start_time_ms),
        endTimeMs: toNumOrNull(r.end_time_ms),
        sortOrder: Number(r.sort_order),
      }));
    });
  }

  public async replaceSourceToc(
    ownerId: string,
    sourceId: string,
    entries: Array<{
      headingLevel: number;
      title: string;
      volumeNumber?: number | null;
      pageNumberStart?: number | null;
      pageNumberEnd?: number | null;
      pdfPageIndex?: number | null;
      startTimeMs?: number | null;
      endTimeMs?: number | null;
    }>
  ): Promise<SourceTocEntry[]> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      await client.query(
        'DELETE FROM source_toc_entries WHERE owner_id = app_current_user_id() AND source_id = $1::uuid',
        [sourceId]
      );
      if (entries.length === 0) return [];
      const inserted: SourceTocEntry[] = [];
      const BATCH_SIZE = 50;
      for (let start = 0; start < entries.length; start += BATCH_SIZE) {
        const slice = entries.slice(start, start + BATCH_SIZE);
        const valuesSql: string[] = [];
        const params: unknown[] = [sourceId];
        for (let j = 0; j < slice.length; j++) {
          const e = slice[j];
          const base = params.length;
          params.push(
            Math.min(6, Math.max(1, e.headingLevel)),
            e.title.trim(),
            e.volumeNumber ?? null,
            e.pageNumberStart ?? null,
            e.pageNumberEnd ?? null,
            e.pdfPageIndex != null && e.pdfPageIndex >= 1 ? e.pdfPageIndex : null,
            e.startTimeMs ?? null,
            e.endTimeMs ?? null,
            start + j
          );
          valuesSql.push(
            `(app_current_user_id(), $1::uuid, $${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9})`
          );
        }
        const res = await client.query<Record<string, unknown>>(
          `INSERT INTO source_toc_entries (
             owner_id, source_id, heading_level, title, volume_number,
             page_number_start, page_number_end, pdf_page_index, start_time_ms, end_time_ms, sort_order
           ) VALUES ${valuesSql.join(', ')}
           RETURNING *`,
          params
        );
        for (const r of res.rows) {
          inserted.push({
            id: String(r.id),
            ownerId: String(r.owner_id),
            sourceId: String(r.source_id),
            parentTocId: null,
            headingLevel: Number(r.heading_level),
            title: String(r.title),
            volumeNumber: toNumOrNull(r.volume_number),
            pageNumberStart: toNumOrNull(r.page_number_start),
            pageNumberEnd: toNumOrNull(r.page_number_end),
            pdfPageIndex: toNumOrNull(r.pdf_page_index),
            startTimeMs: toNumOrNull(r.start_time_ms),
            endTimeMs: toNumOrNull(r.end_time_ms),
            sortOrder: Number(r.sort_order),
          });
        }
      }
      return inserted;
    });
  }

  public async upsertSourceChunks(
    ownerId: string,
    sourceId: string,
    drafts: ChunkDraft[]
  ): Promise<SourceChunk[]> {
    if (drafts.length === 0) return [];
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const results: SourceChunk[] = [];
      const BATCH_SIZE = 50;
      for (let start = 0; start < drafts.length; start += BATCH_SIZE) {
        const slice = drafts.slice(start, start + BATCH_SIZE);
        const valuesSql: string[] = [];
        const params: unknown[] = [sourceId];
        for (const d of slice) {
          const base = params.length;
          params.push(
            d.chunkIndex,
            d.volumeNumber ?? null,
            d.volumeLabel ?? null,
            d.partTitle ?? null,
            d.chapterTitle ?? null,
            d.sectionTitle ?? null,
            d.pageNumberStart ?? null,
            d.pageNumberEnd ?? null,
            d.pdfPageIndex != null && d.pdfPageIndex >= 1 ? d.pdfPageIndex : null,
            d.paragraphIndex ?? null,
            d.charOffsetStart ?? null,
            d.charOffsetEnd ?? null,
            d.startTimeMs ?? null,
            d.endTimeMs ?? null,
            d.locatorDisplay,
            d.originalText,
            d.normalizedText,
            d.tokenCount,
            d.qualityScore,
            JSON.stringify(d.qualityFlags ?? []),
            d.extractionMethod ?? 'text_layer'
          );
          valuesSql.push(
            `(app_current_user_id(), $1::uuid, $${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11}, $${base + 12}, $${base + 13}, $${base + 14}, $${base + 15}, $${base + 16}, $${base + 17}, $${base + 18}, $${base + 19}, $${base + 20}::jsonb, $${base + 21})`
          );
        }
        const res = await client.query<Record<string, unknown>>(
          `INSERT INTO source_chunks (
             owner_id, source_id, chunk_index, volume_number, volume_label,
             part_title, chapter_title, section_title, page_number_start, page_number_end,
             pdf_page_index, paragraph_index, char_offset_start, char_offset_end,
             start_time_ms, end_time_ms, locator_display, original_text, normalized_text, token_count,
             quality_score, quality_flags, extraction_method
           ) VALUES ${valuesSql.join(', ')}
           ON CONFLICT (owner_id, source_id, chunk_index) DO UPDATE SET
             page_number_start = EXCLUDED.page_number_start,
             page_number_end   = EXCLUDED.page_number_end,
             pdf_page_index    = EXCLUDED.pdf_page_index,
             locator_display   = EXCLUDED.locator_display,
             original_text     = EXCLUDED.original_text,
             normalized_text   = EXCLUDED.normalized_text,
             token_count       = EXCLUDED.token_count,
             quality_score     = EXCLUDED.quality_score,
             quality_flags     = EXCLUDED.quality_flags,
             extraction_method = EXCLUDED.extraction_method
           RETURNING *`,
          params
        );
        for (const row of res.rows) {
          results.push(mapChunkRow(row));
        }
      }
      return results;
    });
  }

  public async upsertChunkEmbedding(
    ownerId: string,
    sourceId: string,
    chunkId: string,
    vector: number[],
    profileId?: string
  ): Promise<void> {
    const activeProfile = await this.getActiveEmbeddingProfile();
    const pid = profileId ?? activeProfile.id;
    const dims = vector.length;
    if (dims !== 768 && dims !== 1536 && dims !== 3072) {
      throw makeAppError(`أبعاد المتجه غير مدعومة: ${dims}`, 400);
    }

    await withUserTransaction(ownerId, 'app', async ({ client }) => {
      await client.query(
        `INSERT INTO chunk_embeddings (owner_id, source_id, chunk_id, profile_id, dimensions, is_indexed, embedding)
         VALUES (app_current_user_id(), $1::uuid, $2::uuid, $3::uuid, $4, true, $5::vector)
         ON CONFLICT (owner_id, chunk_id, profile_id) DO UPDATE SET
           dimensions = EXCLUDED.dimensions,
           is_indexed = true,
           embedding  = EXCLUDED.embedding`,
        [sourceId, chunkId, pid, dims, toVectorLiteral(vector)]
      );
    });
  }

  public async getUnembeddedChunks(ownerId: string, sourceId: string): Promise<SourceChunk[]> {
    const activeProfile = await this.getActiveEmbeddingProfile();
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT sc.*
         FROM source_chunks sc
         WHERE sc.owner_id = app_current_user_id()
           AND sc.source_id = $1::uuid
           AND NOT EXISTS (
             SELECT 1 FROM chunk_embeddings ce
             WHERE ce.owner_id = sc.owner_id
               AND ce.chunk_id = sc.id
               AND ce.profile_id = $2::uuid
           )
         ORDER BY sc.chunk_index ASC`,
        [sourceId, activeProfile.id]
      );
      return res.rows.map(mapChunkRow);
    });
  }

  // ==================== SAFE SOURCE DELETION (PG FUNCTIONS) ====================

  public async previewSourceDeletionImpact(ownerId: string, sourceId: string): Promise<DeletionImpactPreview> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const sRes = await client.query<{ title: string }>(
        'SELECT title FROM sources WHERE owner_id = app_current_user_id() AND id = $1::uuid',
        [sourceId]
      );
      if (!sRes.rows[0]) throw makeAppError('المصدر غير موجود', 404);

      const impactRes = await client.query<{
        edge_id: string;
        from_topic_id: string;
        to_topic_id: string;
        relation_type: RelationType;
        rationale: string;
        from_topic_name: string;
        to_topic_name: string;
      }>(
        `SELECT p.edge_id, p.from_topic_id, p.to_topic_id, p.relation_type, p.rationale,
                ft.canonical_name AS from_topic_name,
                tt.canonical_name AS to_topic_name
         FROM preview_source_deletion_impact($1::uuid) p
         LEFT JOIN topics ft ON ft.owner_id = app_current_user_id() AND ft.id = p.from_topic_id
         LEFT JOIN topics tt ON tt.owner_id = app_current_user_id() AND tt.id = p.to_topic_id`,
        [sourceId]
      );

      return {
        sourceId,
        sourceTitle: sRes.rows[0].title,
        orphanedEdges: impactRes.rows.map((r) => ({
          edgeId: r.edge_id,
          fromTopicId: r.from_topic_id,
          fromTopicName: r.from_topic_name ?? 'موضوع',
          toTopicId: r.to_topic_id,
          toTopicName: r.to_topic_name ?? 'موضوع',
          relationType: r.relation_type,
          rationale: r.rationale,
        })),
      };
    });
  }

  public async deleteSourceWithEdgeCleanup(
    ownerId: string,
    sourceId: string
  ): Promise<{
    deletedSourceId: string;
    deletedOrphanedEdgeCount: number;
    deletedOrphanedEdgeIds: string[];
    auditLogId: string;
  }> {
    this.pendingJobPayloads.delete(sourceId);
    try {
      return await withUserTransaction(ownerId, 'app', async ({ client }) => {
        // Clear ingestion_jobs first so ai_operations' ON DELETE SET NULL (job_id) runs
        // before sources' ON DELETE SET NULL (source_id), preserving CHECK (job_id IS NULL OR source_id IS NOT NULL).
        await client.query(
          'DELETE FROM ingestion_jobs WHERE owner_id = app_current_user_id() AND source_id = $1::uuid',
          [sourceId]
        );
        const res = await client.query<{
          deleted_source_id: string;
          deleted_orphaned_edge_count: number;
          deleted_orphaned_edge_ids: string[];
          source_audit_log_id: string;
        }>('SELECT * FROM delete_source_with_edge_cleanup($1::uuid)', [sourceId]);
        const r = res.rows[0];
        return {
          deletedSourceId: r.deleted_source_id,
          deletedOrphanedEdgeCount: Number(r.deleted_orphaned_edge_count ?? 0),
          deletedOrphanedEdgeIds: r.deleted_orphaned_edge_ids ?? [],
          auditLogId: r.source_audit_log_id,
        };
      });
    } catch (err) {
      throw mapPgError(err);
    }
  }

  // ==================== TOPICS, MENTIONS, EDGES, GLOSSARY ====================

  public async listTopics(ownerId: string): Promise<TopicRecord[]> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT t.id, t.owner_id, t.parent_topic_id, t.canonical_name, t.slug, t.definition,
                t.grounded_summary, t.agreements_summary, t.differences_summary,
                t.created_at, t.updated_at,
                COUNT(m.id)::int AS mention_count,
                COUNT(DISTINCT m.source_id)::int AS source_count
         FROM topics t
         LEFT JOIN topic_source_mentions m
           ON m.owner_id = t.owner_id AND m.topic_id = t.id AND m.verification_status <> 'rejected'
         WHERE t.owner_id = app_current_user_id()
         GROUP BY t.id
         ORDER BY mention_count DESC, t.canonical_name ASC`
      );
      return res.rows.map((r) => ({
        id: String(r.id),
        ownerId: String(r.owner_id),
        parentTopicId: r.parent_topic_id ? String(r.parent_topic_id) : null,
        canonicalName: String(r.canonical_name),
        slug: String(r.slug),
        definition: r.definition ? String(r.definition) : null,
        groundedSummary: r.grounded_summary ? String(r.grounded_summary) : null,
        agreementsSummary: r.agreements_summary ? String(r.agreements_summary) : null,
        differencesSummary: r.differences_summary ? String(r.differences_summary) : null,
        createdAt: toIso(r.created_at),
        updatedAt: toIso(r.updated_at),
        mentionCount: Number(r.mention_count ?? 0),
        sourceCount: Number(r.source_count ?? 0),
      }));
    });
  }

  public async getTopicDetail(ownerId: string, topicId: string): Promise<{
    topic: TopicRecord;
    subtopics: TopicRecord[];
    mentions: TopicSourceMention[];
    edges: TopicEdge[];
    glossary: ConceptGlossaryItem[];
  } | null> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const tRes = await client.query<Record<string, unknown>>(
        'SELECT * FROM topics WHERE owner_id = app_current_user_id() AND id = $1::uuid',
        [topicId]
      );
      const tr = tRes.rows[0];
      if (!tr) return null;

      const subRes = await client.query<Record<string, unknown>>(
        'SELECT * FROM topics WHERE owner_id = app_current_user_id() AND parent_topic_id = $1::uuid ORDER BY canonical_name ASC',
        [topicId]
      );
      const subtopics: TopicRecord[] = subRes.rows.map((r) => ({
        id: String(r.id),
        ownerId: String(r.owner_id),
        parentTopicId: r.parent_topic_id ? String(r.parent_topic_id) : null,
        canonicalName: String(r.canonical_name),
        slug: String(r.slug),
        definition: r.definition ? String(r.definition) : null,
        groundedSummary: r.grounded_summary ? String(r.grounded_summary) : null,
        agreementsSummary: r.agreements_summary ? String(r.agreements_summary) : null,
        differencesSummary: r.differences_summary ? String(r.differences_summary) : null,
        createdAt: toIso(r.created_at),
        updatedAt: toIso(r.updated_at),
      }));

      const mRes = await client.query<Record<string, unknown>>(
        `SELECT m.*, s.title AS source_title, s.author AS source_author, s.source_type
         FROM topic_source_mentions m
         JOIN sources s ON s.owner_id = m.owner_id AND s.id = m.source_id
         WHERE m.owner_id = app_current_user_id() AND m.topic_id = $1::uuid
         ORDER BY m.created_at DESC`,
        [topicId]
      );

      const eRes = await client.query<Record<string, unknown>>(
        `SELECT e.*, ft.canonical_name AS from_topic_name, tt.canonical_name AS to_topic_name
         FROM topic_edges e
         JOIN topics ft ON ft.owner_id = e.owner_id AND ft.id = e.from_topic_id
         JOIN topics tt ON tt.owner_id = e.owner_id AND tt.id = e.to_topic_id
         WHERE e.owner_id = app_current_user_id()
           AND (e.from_topic_id = $1::uuid OR e.to_topic_id = $1::uuid)
         ORDER BY e.created_at DESC`,
        [topicId]
      );

      const edgeIds = eRes.rows.map((r) => String(r.id));
      const evMap = new Map<string, TopicEdgeEvidence[]>();
      if (edgeIds.length > 0) {
        const evRes = await client.query<Record<string, unknown>>(
          `SELECT ev.*, s.title AS source_title, sc.locator_display, sc.original_text
           FROM topic_edge_evidence ev
           JOIN sources s ON s.owner_id = ev.owner_id AND s.id = ev.source_id
           JOIN source_chunks sc ON sc.owner_id = ev.owner_id AND sc.id = ev.chunk_id
           WHERE ev.owner_id = app_current_user_id() AND ev.edge_id = ANY($1::uuid[])`,
          [edgeIds]
        );
        for (const r of evRes.rows) {
          const eid = String(r.edge_id);
          const list = evMap.get(eid) ?? [];
          list.push({
            ownerId: String(r.owner_id),
            edgeId: eid,
            sourceId: String(r.source_id),
            chunkId: String(r.chunk_id),
            createdAt: toIso(r.created_at),
            sourceTitle: String(r.source_title),
            locatorDisplay: String(r.locator_display),
            originalText: String(r.original_text),
          });
          evMap.set(eid, list);
        }
      }

      const gRes = await client.query<Record<string, unknown>>(
        `SELECT g.*, s.title AS source_title
         FROM concepts_glossary g
         JOIN sources s ON s.owner_id = g.owner_id AND s.id = g.source_id
         WHERE g.owner_id = app_current_user_id() AND g.topic_id = $1::uuid
         ORDER BY g.term ASC`,
        [topicId]
      );

      const mentions: TopicSourceMention[] = mRes.rows.map((r) => ({
        id: String(r.id),
        ownerId: String(r.owner_id),
        topicId: String(r.topic_id),
        sourceId: String(r.source_id),
        chunkId: String(r.chunk_id),
        subAxis: r.sub_axis ? String(r.sub_axis) : null,
        verbatimQuote: String(r.verbatim_quote),
        aiExplanation: r.ai_explanation ? String(r.ai_explanation) : null,
        stanceType: r.stance_type as StanceType,
        volumeNumber: toNumOrNull(r.volume_number),
        pageNumberStart: toNumOrNull(r.page_number_start),
        pageNumberEnd: toNumOrNull(r.page_number_end),
        pdfPageIndex: toNumOrNull(r.pdf_page_index),
        startTimeMs: toNumOrNull(r.start_time_ms),
        endTimeMs: toNumOrNull(r.end_time_ms),
        locatorDisplay: String(r.locator_display),
        verificationStatus: r.verification_status as VerificationStatus,
        createdAt: toIso(r.created_at),
        sourceTitle: String(r.source_title),
        sourceAuthor: r.source_author ? String(r.source_author) : null,
        sourceType: r.source_type as SourceType,
      }));

      const edges: TopicEdge[] = eRes.rows.map((r) => ({
        id: String(r.id),
        ownerId: String(r.owner_id),
        fromTopicId: String(r.from_topic_id),
        toTopicId: String(r.to_topic_id),
        relationType: r.relation_type as RelationType,
        directionality: r.directionality as 'undirected' | 'directed',
        confidenceScore: toNumOrNull(r.confidence_score),
        rationale: String(r.rationale),
        isUserVerified: Boolean(r.is_user_verified),
        createdAt: toIso(r.created_at),
        fromTopicName: String(r.from_topic_name),
        toTopicName: String(r.to_topic_name),
        evidence: evMap.get(String(r.id)) ?? [],
      }));

      const glossary: ConceptGlossaryItem[] = gRes.rows.map((r) => ({
        id: String(r.id),
        ownerId: String(r.owner_id),
        term: String(r.term),
        definitionText: String(r.definition_text),
        sourceId: String(r.source_id),
        chunkId: r.chunk_id ? String(r.chunk_id) : null,
        topicId: r.topic_id ? String(r.topic_id) : null,
        locatorDisplay: r.locator_display ? String(r.locator_display) : null,
        createdAt: toIso(r.created_at),
        sourceTitle: String(r.source_title),
        topicName: String(tr.canonical_name),
      }));

      const activeMentions = mentions.filter((m) => m.verificationStatus !== 'rejected');
      return {
        topic: {
          id: String(tr.id),
          ownerId: String(tr.owner_id),
          parentTopicId: tr.parent_topic_id ? String(tr.parent_topic_id) : null,
          canonicalName: String(tr.canonical_name),
          slug: String(tr.slug),
          definition: tr.definition ? String(tr.definition) : null,
          groundedSummary: tr.grounded_summary ? String(tr.grounded_summary) : null,
          agreementsSummary: tr.agreements_summary ? String(tr.agreements_summary) : null,
          differencesSummary: tr.differences_summary ? String(tr.differences_summary) : null,
          createdAt: toIso(tr.created_at),
          updatedAt: toIso(tr.updated_at),
          mentionCount: activeMentions.length,
          sourceCount: new Set(activeMentions.map((m) => m.sourceId)).size,
        },
        subtopics,
        mentions,
        edges,
        glossary,
      };
    });
  }

  public async upsertTopic(
    ownerId: string,
    input: {
      canonicalName: string;
      parentTopicId?: string | null;
      definition?: string | null;
      groundedSummary?: string | null;
      agreementsSummary?: string | null;
      differencesSummary?: string | null;
    }
  ): Promise<TopicRecord> {
    const slug = slugifyArabic(input.canonicalName);
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO topics (
           owner_id, parent_topic_id, canonical_name, slug, definition,
           grounded_summary, agreements_summary, differences_summary
         ) VALUES (app_current_user_id(), $1::uuid, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (owner_id, slug) DO UPDATE SET
           definition          = COALESCE(EXCLUDED.definition, topics.definition),
           grounded_summary    = COALESCE(EXCLUDED.grounded_summary, topics.grounded_summary),
           agreements_summary  = COALESCE(EXCLUDED.agreements_summary, topics.agreements_summary),
           differences_summary = COALESCE(EXCLUDED.differences_summary, topics.differences_summary),
           updated_at          = now()
         RETURNING *`,
        [
          input.parentTopicId || null,
          input.canonicalName.trim(),
          slug,
          input.definition?.trim() || null,
          input.groundedSummary?.trim() || null,
          input.agreementsSummary?.trim() || null,
          input.differencesSummary?.trim() || null,
        ]
      );
      const r = res.rows[0];
      return {
        id: String(r.id),
        ownerId: String(r.owner_id),
        parentTopicId: r.parent_topic_id ? String(r.parent_topic_id) : null,
        canonicalName: String(r.canonical_name),
        slug: String(r.slug),
        definition: r.definition ? String(r.definition) : null,
        groundedSummary: r.grounded_summary ? String(r.grounded_summary) : null,
        agreementsSummary: r.agreements_summary ? String(r.agreements_summary) : null,
        differencesSummary: r.differences_summary ? String(r.differences_summary) : null,
        createdAt: toIso(r.created_at),
        updatedAt: toIso(r.updated_at),
      };
    });
  }

  public async createTopicMention(
    ownerId: string,
    input: {
      topicId: string;
      sourceId: string;
      chunkId: string;
      subAxis?: string | null;
      verbatimQuote: string;
      aiExplanation?: string | null;
      stanceType: StanceType;
      verificationStatus?: VerificationStatus;
    }
  ): Promise<TopicSourceMention> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const chRes = await client.query<Record<string, unknown>>(
        'SELECT * FROM source_chunks WHERE owner_id = app_current_user_id() AND id = $1::uuid AND source_id = $2::uuid',
        [input.chunkId, input.sourceId]
      );
      const ch = chRes.rows[0];
      if (!ch) throw makeAppError('المقطع المرجعي غير موجود أو لا ينتمي للمصدر', 404);

      // Avoid duplicating identical (topic_id, chunk_id, stance_type)
      const dupRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM topic_source_mentions
         WHERE owner_id = app_current_user_id()
           AND topic_id = $1::uuid AND chunk_id = $2::uuid AND stance_type = $3
         LIMIT 1`,
        [input.topicId, input.chunkId, input.stanceType]
      );
      const r =
        dupRes.rows[0] ??
        (
          await client.query<Record<string, unknown>>(
            `INSERT INTO topic_source_mentions (
               owner_id, topic_id, source_id, chunk_id, sub_axis, verbatim_quote, ai_explanation,
               stance_type, volume_number, page_number_start, page_number_end, pdf_page_index,
               start_time_ms, end_time_ms, locator_display, verification_status
             ) VALUES (
               app_current_user_id(), $1::uuid, $2::uuid, $3::uuid, $4, $5, $6,
               $7, $8, $9, $10, $11, $12, $13, $14, $15
             ) RETURNING *`,
            [
              input.topicId,
              input.sourceId,
              input.chunkId,
              input.subAxis?.trim() || null,
              input.verbatimQuote.trim(),
              input.aiExplanation?.trim() || null,
              input.stanceType,
              ch.volume_number ?? null,
              ch.page_number_start ?? null,
              ch.page_number_end ?? null,
              ch.pdf_page_index ?? null,
              ch.start_time_ms ?? null,
              ch.end_time_ms ?? null,
              ch.locator_display,
              input.verificationStatus ?? 'ai_extracted',
            ]
          )
        ).rows[0];

      return {
        id: String(r.id),
        ownerId: String(r.owner_id),
        topicId: String(r.topic_id),
        sourceId: String(r.source_id),
        chunkId: String(r.chunk_id),
        subAxis: r.sub_axis ? String(r.sub_axis) : null,
        verbatimQuote: String(r.verbatim_quote),
        aiExplanation: r.ai_explanation ? String(r.ai_explanation) : null,
        stanceType: r.stance_type as StanceType,
        volumeNumber: toNumOrNull(r.volume_number),
        pageNumberStart: toNumOrNull(r.page_number_start),
        pageNumberEnd: toNumOrNull(r.page_number_end),
        pdfPageIndex: toNumOrNull(r.pdf_page_index),
        startTimeMs: toNumOrNull(r.start_time_ms),
        endTimeMs: toNumOrNull(r.end_time_ms),
        locatorDisplay: String(r.locator_display),
        verificationStatus: r.verification_status as VerificationStatus,
        createdAt: toIso(r.created_at),
      };
    });
  }

  public async updateTopicMentionStatus(
    ownerId: string,
    mentionId: string,
    verificationStatus: VerificationStatus
  ): Promise<TopicSourceMention> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query<Record<string, unknown>>(
        `UPDATE topic_source_mentions
         SET verification_status = $2
         WHERE owner_id = app_current_user_id() AND id = $1::uuid
         RETURNING *`,
        [mentionId, verificationStatus]
      );
      const r = res.rows[0];
      if (!r) throw makeAppError('الشاهد غير موجود', 404);
      const action: AuditAction =
        verificationStatus === 'user_verified'
          ? 'approve_ai'
          : verificationStatus === 'rejected'
          ? 'reject_ai'
          : 'update';
      await client.query(
        'SELECT write_audit_log($1, $2, $3::uuid, $4, $5::jsonb)',
        ['user_session', 'topic_source_mention', mentionId, action, JSON.stringify({ verificationStatus })]
      );
      return {
        id: String(r.id),
        ownerId: String(r.owner_id),
        topicId: String(r.topic_id),
        sourceId: String(r.source_id),
        chunkId: String(r.chunk_id),
        subAxis: r.sub_axis ? String(r.sub_axis) : null,
        verbatimQuote: String(r.verbatim_quote),
        aiExplanation: r.ai_explanation ? String(r.ai_explanation) : null,
        stanceType: r.stance_type as StanceType,
        volumeNumber: toNumOrNull(r.volume_number),
        pageNumberStart: toNumOrNull(r.page_number_start),
        pageNumberEnd: toNumOrNull(r.page_number_end),
        pdfPageIndex: toNumOrNull(r.pdf_page_index),
        startTimeMs: toNumOrNull(r.start_time_ms),
        endTimeMs: toNumOrNull(r.end_time_ms),
        locatorDisplay: String(r.locator_display),
        verificationStatus: r.verification_status as VerificationStatus,
        createdAt: toIso(r.created_at),
      };
    });
  }

  public async createTopicEdgeWithEvidence(
    ownerId: string,
    input: {
      fromTopicId: string;
      toTopicId: string;
      relationType: RelationType;
      directionality?: 'undirected' | 'directed';
      confidenceScore?: number | null;
      rationale: string;
      isUserVerified?: boolean;
      evidence: Array<{ sourceId: string; chunkId: string }>;
    }
  ): Promise<TopicEdge> {
    if (input.fromTopicId === input.toTopicId) {
      throw makeAppError('لا يمكن ربط الموضوع بنفسه', 400);
    }
    if (!input.evidence || input.evidence.length === 0) {
      throw makeAppError('لا يمكن إنشاء علاقة معرفية دون دليل نصي واحد على الأقل من المقاطع', 400);
    }
    const directionality = input.directionality ?? 'undirected';
    let fromId = input.fromTopicId;
    let toId = input.toTopicId;
    if (directionality === 'undirected' && fromId > toId) {
      [fromId, toId] = [toId, fromId];
    }

    try {
      return await withUserTransaction(ownerId, 'app', async ({ client }) => {
        // Check if edge already exists
        const existingRes = await client.query<Record<string, unknown>>(
          `SELECT * FROM topic_edges
           WHERE owner_id = app_current_user_id()
             AND from_topic_id = $1::uuid AND to_topic_id = $2::uuid
             AND relation_type = $3 AND directionality = $4
           LIMIT 1`,
          [fromId, toId, input.relationType, directionality]
        );
        let edgeRow = existingRes.rows[0];
        if (!edgeRow) {
          const ins = await client.query<Record<string, unknown>>(
            `INSERT INTO topic_edges (
               owner_id, from_topic_id, to_topic_id, relation_type, directionality,
               confidence_score, rationale, is_user_verified
             ) VALUES (app_current_user_id(), $1::uuid, $2::uuid, $3, $4, $5, $6, $7)
             RETURNING *`,
            [
              fromId,
              toId,
              input.relationType,
              directionality,
              input.confidenceScore ?? null,
              input.rationale.trim(),
              Boolean(input.isUserVerified),
            ]
          );
          edgeRow = ins.rows[0];
        }

        const edgeId = String(edgeRow.id);
        for (const ev of input.evidence) {
          await client.query(
            `INSERT INTO topic_edge_evidence (owner_id, edge_id, source_id, chunk_id)
             VALUES (app_current_user_id(), $1::uuid, $2::uuid, $3::uuid)
             ON CONFLICT DO NOTHING`,
            [edgeId, ev.sourceId, ev.chunkId]
          );
        }

        await client.query(
          'SELECT write_audit_log($1, $2, $3::uuid, $4, $5::jsonb)',
          [
            input.isUserVerified ? 'user_session' : 'system_worker',
            'topic_edge',
            edgeId,
            'create',
            JSON.stringify({ relationType: input.relationType, evidenceCount: input.evidence.length }),
          ]
        );

        return {
          id: edgeId,
          ownerId: String(edgeRow.owner_id),
          fromTopicId: String(edgeRow.from_topic_id),
          toTopicId: String(edgeRow.to_topic_id),
          relationType: edgeRow.relation_type as RelationType,
          directionality: edgeRow.directionality as 'undirected' | 'directed',
          confidenceScore: toNumOrNull(edgeRow.confidence_score),
          rationale: String(edgeRow.rationale),
          isUserVerified: Boolean(edgeRow.is_user_verified),
          createdAt: toIso(edgeRow.created_at),
        };
      });
    } catch (err) {
      throw mapPgError(err);
    }
  }

  public async deleteTopicEdge(ownerId: string, edgeId: string): Promise<void> {
    await withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query(
        'DELETE FROM topic_edges WHERE owner_id = app_current_user_id() AND id = $1::uuid',
        [edgeId]
      );
      if (res.rowCount === 0) throw makeAppError('العلاقة غير موجودة', 404);
      await client.query(
        'SELECT write_audit_log($1, $2, $3::uuid, $4, $5::jsonb)',
        ['user_session', 'topic_edge', edgeId, 'delete', '{}']
      );
    });
  }

  public async deleteTopicEdgeEvidence(
    ownerId: string,
    edgeId: string,
    chunkId: string
  ): Promise<{ edgeDeleted: boolean; remainingEvidenceCount: number }> {
    try {
      return await withUserTransaction(ownerId, 'app', async ({ client }) => {
        const evRows = await client.query<{ chunk_id: string }>(
          'SELECT chunk_id FROM topic_edge_evidence WHERE owner_id = app_current_user_id() AND edge_id = $1::uuid FOR UPDATE',
          [edgeId]
        );
        if (!evRows.rows.some((r) => String(r.chunk_id) === chunkId)) {
          throw makeAppError('الدليل غير موجود في هذه العلاقة', 404);
        }

        if (evRows.rows.length <= 1) {
          // Removing the sole evidence deletes the edge atomically so trg_edge_ev_require_on_upd_del stays satisfied.
          await client.query(
            'DELETE FROM topic_edges WHERE owner_id = app_current_user_id() AND id = $1::uuid',
            [edgeId]
          );
          await client.query(
            'SELECT write_audit_log($1, $2, $3::uuid, $4, $5::jsonb)',
            ['user_session', 'topic_edge', edgeId, 'delete', JSON.stringify({ reason: 'last_evidence_removed', chunkId })]
          );
          return { edgeDeleted: true, remainingEvidenceCount: 0 };
        }

        await client.query(
          'DELETE FROM topic_edge_evidence WHERE owner_id = app_current_user_id() AND edge_id = $1::uuid AND chunk_id = $2::uuid',
          [edgeId, chunkId]
        );
        await client.query(
          'SELECT write_audit_log($1, $2, $3::uuid, $4, $5::jsonb)',
          ['user_session', 'topic_edge', edgeId, 'update', JSON.stringify({ action: 'evidence_removed', chunkId })]
        );
        return { edgeDeleted: false, remainingEvidenceCount: evRows.rows.length - 1 };
      });
    } catch (err) {
      throw mapPgError(err);
    }
  }

  public async getKnowledgeGraph(ownerId: string): Promise<{ nodes: TopicRecord[]; edges: TopicEdge[] }> {
    const nodes = await this.listTopics(ownerId);
    const edges = await withUserTransaction(ownerId, 'app', async ({ client }) => {
      const eRes = await client.query<Record<string, unknown>>(
        `SELECT e.*, ft.canonical_name AS from_topic_name, tt.canonical_name AS to_topic_name
         FROM topic_edges e
         JOIN topics ft ON ft.owner_id = e.owner_id AND ft.id = e.from_topic_id
         JOIN topics tt ON tt.owner_id = e.owner_id AND tt.id = e.to_topic_id
         WHERE e.owner_id = app_current_user_id()
         ORDER BY e.created_at DESC`
      );
      const edgeIds = eRes.rows.map((r) => String(r.id));
      const evMap = new Map<string, TopicEdgeEvidence[]>();
      if (edgeIds.length > 0) {
        const evRes = await client.query<Record<string, unknown>>(
          `SELECT ev.*, s.title AS source_title, sc.locator_display, sc.original_text
           FROM topic_edge_evidence ev
           JOIN sources s ON s.owner_id = ev.owner_id AND s.id = ev.source_id
           JOIN source_chunks sc ON sc.owner_id = ev.owner_id AND sc.id = ev.chunk_id
           WHERE ev.owner_id = app_current_user_id() AND ev.edge_id = ANY($1::uuid[])`,
          [edgeIds]
        );
        for (const r of evRes.rows) {
          const eid = String(r.edge_id);
          const list = evMap.get(eid) ?? [];
          list.push({
            ownerId: String(r.owner_id),
            edgeId: eid,
            sourceId: String(r.source_id),
            chunkId: String(r.chunk_id),
            createdAt: toIso(r.created_at),
            sourceTitle: String(r.source_title),
            locatorDisplay: String(r.locator_display),
            originalText: String(r.original_text),
          });
          evMap.set(eid, list);
        }
      }
      return eRes.rows.map((r) => ({
        id: String(r.id),
        ownerId: String(r.owner_id),
        fromTopicId: String(r.from_topic_id),
        toTopicId: String(r.to_topic_id),
        relationType: r.relation_type as RelationType,
        directionality: r.directionality as 'undirected' | 'directed',
        confidenceScore: toNumOrNull(r.confidence_score),
        rationale: String(r.rationale),
        isUserVerified: Boolean(r.is_user_verified),
        createdAt: toIso(r.created_at),
        fromTopicName: String(r.from_topic_name),
        toTopicName: String(r.to_topic_name),
        evidence: evMap.get(String(r.id)) ?? [],
      }));
    });
    return { nodes, edges };
  }

  public async listGlossary(ownerId: string): Promise<ConceptGlossaryItem[]> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT g.*, s.title AS source_title, t.canonical_name AS topic_name
         FROM concepts_glossary g
         JOIN sources s ON s.owner_id = g.owner_id AND s.id = g.source_id
         LEFT JOIN topics t ON t.owner_id = g.owner_id AND t.id = g.topic_id
         WHERE g.owner_id = app_current_user_id()
         ORDER BY g.term ASC`
      );
      return res.rows.map((r) => ({
        id: String(r.id),
        ownerId: String(r.owner_id),
        term: String(r.term),
        definitionText: String(r.definition_text),
        sourceId: String(r.source_id),
        chunkId: r.chunk_id ? String(r.chunk_id) : null,
        topicId: r.topic_id ? String(r.topic_id) : null,
        locatorDisplay: r.locator_display ? String(r.locator_display) : null,
        createdAt: toIso(r.created_at),
        sourceTitle: String(r.source_title),
        topicName: r.topic_name ? String(r.topic_name) : null,
      }));
    });
  }

  public async createGlossaryItem(
    ownerId: string,
    input: {
      term: string;
      definitionText: string;
      sourceId: string;
      chunkId?: string | null;
      topicId?: string | null;
      locatorDisplay?: string | null;
    }
  ): Promise<ConceptGlossaryItem> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const dupRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM concepts_glossary
         WHERE owner_id = app_current_user_id()
           AND source_id = $1::uuid
           AND lower(term) = lower($2)
         LIMIT 1`,
        [input.sourceId, input.term.trim()]
      );
      const r =
        dupRes.rows[0] ??
        (
          await client.query<Record<string, unknown>>(
            `INSERT INTO concepts_glossary (owner_id, term, definition_text, source_id, chunk_id, topic_id, locator_display)
             VALUES (app_current_user_id(), $1, $2, $3::uuid, $4::uuid, $5::uuid, $6)
             RETURNING *`,
            [
              input.term.trim(),
              input.definitionText.trim(),
              input.sourceId,
              input.chunkId || null,
              input.topicId || null,
              input.locatorDisplay ?? null,
            ]
          )
        ).rows[0];
      return {
        id: String(r.id),
        ownerId: String(r.owner_id),
        term: String(r.term),
        definitionText: String(r.definition_text),
        sourceId: String(r.source_id),
        chunkId: r.chunk_id ? String(r.chunk_id) : null,
        topicId: r.topic_id ? String(r.topic_id) : null,
        locatorDisplay: r.locator_display ? String(r.locator_display) : null,
        createdAt: toIso(r.created_at),
      };
    });
  }

  // ==================== INGESTION QUEUE (PG SKIP LOCKED & FENCING) ====================

  public async createIngestionBatch(ownerId: string, label: string, totalFiles: number): Promise<StoredBatch> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO ingestion_batches (owner_id, label, total_files)
         VALUES (app_current_user_id(), $1, $2)
         RETURNING *`,
        [label, totalFiles]
      );
      const r = res.rows[0];
      return {
        id: String(r.id),
        ownerId: String(r.owner_id),
        label: String(r.label ?? label),
        totalFiles: Number(r.total_files),
        createdAt: toIso(r.created_at),
      };
    });
  }

  public async enqueueIngestionJob(
    ownerId: string,
    sourceId: string,
    batchId: string | null = null,
    initialStage: IngestionStage = 'extract',
    initialCursorJson: Record<string, unknown> = {}
  ): Promise<IngestionJob> {
    try {
      return await withUserTransaction(ownerId, 'app', async ({ client }) => {
        const res = await client.query<Record<string, unknown>>(
          `INSERT INTO ingestion_jobs (owner_id, batch_id, source_id, status, current_stage, progress_pct, stage_cursor_json)
           VALUES (app_current_user_id(), $1::uuid, $2::uuid, 'queued', $3, 0, $4::jsonb)
           RETURNING *`,
          [batchId, sourceId, initialStage, JSON.stringify(initialCursorJson)]
        );
        return mapJobRow(res.rows[0]);
      });
    } catch (err) {
      throw mapPgError(err);
    }
  }

  public async listIngestionJobs(ownerId: string): Promise<IngestionJob[]> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT j.*, s.title AS source_title, s.source_type, s.privacy_mode
         FROM ingestion_jobs j
         JOIN sources s ON s.owner_id = j.owner_id AND s.id = j.source_id
         WHERE j.owner_id = app_current_user_id()
         ORDER BY j.updated_at DESC`
      );
      return res.rows.map(mapJobRow);
    });
  }

  public async claimNextIngestionJob(workerId: string, leaseSeconds = 180): Promise<IngestionJob | null> {
    const claimed = await withRoleTransaction('worker', async ({ client }) => {
      const res = await client.query<{
        job_id: string;
        owner_id: string;
        source_id: string;
        lease_token: string;
        current_stage: IngestionStage;
        stage_cursor_json: Record<string, unknown>;
        was_recovered: boolean;
      }>('SELECT * FROM claim_next_ingestion_job($1, $2)', [workerId, leaseSeconds]);
      return res.rows[0] ?? null;
    });
    if (!claimed) return null;

    return withUserTransaction(claimed.owner_id, 'app', async ({ client }) => {
      const res = await client.query<Record<string, unknown>>(
        'SELECT * FROM ingestion_jobs WHERE owner_id = app_current_user_id() AND id = $1::uuid',
        [claimed.job_id]
      );
      return res.rows[0] ? mapJobRow(res.rows[0]) : null;
    });
  }

  public async renewIngestionJobLease(
    ownerId: string,
    jobId: string,
    leaseToken: string,
    leaseSeconds = 180
  ): Promise<boolean> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query<{ ok: boolean }>(
        'SELECT renew_ingestion_job_lease($1::uuid, $2::uuid, $3) AS ok',
        [jobId, leaseToken, leaseSeconds]
      );
      return Boolean(res.rows[0]?.ok);
    });
  }

  public async advanceIngestionCheckpoint(
    ownerId: string,
    jobId: string,
    leaseToken: string,
    nextStage: IngestionStage,
    progressPct: number,
    cursorJson: Record<string, unknown> = {}
  ): Promise<boolean> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query<{ ok: boolean }>(
        'SELECT advance_ingestion_job_checkpoint($1::uuid, $2::uuid, $3, $4::smallint, $5::jsonb) AS ok',
        [jobId, leaseToken, nextStage, Math.min(100, Math.max(0, Math.round(progressPct))), JSON.stringify(cursorJson)]
      );
      return Boolean(res.rows[0]?.ok);
    });
  }

  public async finalizeIngestionTurn(
    ownerId: string,
    jobId: string,
    leaseToken: string,
    targetStatus: IngestionJobStatus,
    errorMessage: string | null = null,
    retryDelaySeconds = 0
  ): Promise<boolean> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query<{ ok: boolean }>(
        'SELECT finalize_ingestion_job_turn($1::uuid, $2::uuid, $3, $4, $5) AS ok',
        [jobId, leaseToken, targetStatus, errorMessage, retryDelaySeconds]
      );
      return Boolean(res.rows[0]?.ok);
    });
  }

  public async controlIngestionJob(
    ownerId: string,
    jobId: string,
    action: 'pause' | 'resume' | 'retry'
  ): Promise<IngestionJob> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const cur = await client.query<Record<string, unknown>>(
        'SELECT * FROM ingestion_jobs WHERE owner_id = app_current_user_id() AND id = $1::uuid',
        [jobId]
      );
      if (!cur.rows[0]) throw makeAppError('المهمة غير موجودة', 404);

      if (action === 'pause') {
        const res = await client.query<Record<string, unknown>>(
          `UPDATE ingestion_jobs
           SET status = 'paused_user', claimed_by_worker_id = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = now()
           WHERE owner_id = app_current_user_id() AND id = $1::uuid
           RETURNING *`,
          [jobId]
        );
        return mapJobRow(res.rows[0]);
      }

      if (action === 'resume') {
        const res = await client.query<Record<string, unknown>>(
          `UPDATE ingestion_jobs
           SET status = 'queued', next_run_at = now(), error_message = NULL,
               claimed_by_worker_id = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = now()
           WHERE owner_id = app_current_user_id() AND id = $1::uuid
           RETURNING *`,
          [jobId]
        );
        return mapJobRow(res.rows[0]);
      }

      // retry (if previously completed, restart from extract so missing embeddings/analysis re-run cleanly)
      const restartFromExtract = String(cur.rows[0].current_stage) === 'done';
      const res = await client.query<Record<string, unknown>>(
        `UPDATE ingestion_jobs
         SET status = 'queued',
             current_stage = CASE WHEN $2::boolean THEN 'extract' ELSE current_stage END,
             progress_pct  = CASE WHEN $2::boolean THEN 0 ELSE progress_pct END,
             next_run_at = now(), error_message = NULL,
             claimed_by_worker_id = NULL, lease_token = NULL, lease_expires_at = NULL,
             finished_at = NULL, updated_at = now()
         WHERE owner_id = app_current_user_id() AND id = $1::uuid
         RETURNING *`,
        [jobId, restartFromExtract]
      );
      return mapJobRow(res.rows[0]);
    });
  }

  // ==================== AI METERING, QUOTAS, RESERVATIONS, RECONCILIATION ====================

  public async getUserQuota(ownerId: string): Promise<AiUsageQuota> {
    return this.runInMeteringTx(ownerId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        'SELECT * FROM ai_usage_quotas WHERE owner_id = app_current_user_id() FOR UPDATE'
      );
      if (!res.rows[0]) {
        throw makeAppError('صف الحصة الافتراضي غير موجود للمستخدم', 500);
      }
      return mapQuotaRow(res.rows[0]);
    });
  }

  public async getUserAiProviderSettings(ownerId: string): Promise<UserAiProviderSettings> {
    const active = this.meteringTxContext.getStore();
    if (active && active.ownerId === ownerId) {
      const res = await active.client.query<Record<string, unknown>>(
        'SELECT * FROM user_ai_providers WHERE owner_id = app_current_user_id()'
      );
      if (res.rows[0]) return mapProviderRow(res.rows[0]);
    }
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query<Record<string, unknown>>(
        'SELECT * FROM user_ai_providers WHERE owner_id = app_current_user_id()'
      );
      if (res.rows[0]) return mapProviderRow(res.rows[0]);
      const ins = await client.query<Record<string, unknown>>(
        `INSERT INTO user_ai_providers (owner_id, preferred_provider, key_source_mode, allow_cloud_ai)
         VALUES (app_current_user_id(), 'gemini', 'platform', true)
         RETURNING *`
      );
      return mapProviderRow(ins.rows[0]);
    });
  }

  public async updateAllowCloudAi(ownerId: string, allowCloudAi: boolean): Promise<UserAiProviderSettings> {
    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const res = await client.query<Record<string, unknown>>(
        `UPDATE user_ai_providers
         SET allow_cloud_ai = $1, updated_at = now()
         WHERE owner_id = app_current_user_id()
         RETURNING *`,
        [allowCloudAi]
      );
      const r = res.rows[0];
      if (!r) throw makeAppError('إعدادات الذكاء الاصطناعي غير موجودة', 404);
      await client.query(
        'SELECT write_audit_log($1, $2, $3::uuid, $4, $5::jsonb)',
        ['user_session', 'user_ai_providers', r.id, 'update', JSON.stringify({ allowCloudAi })]
      );
      return mapProviderRow(r);
    });
  }

  public async computeQuotaWindow(ownerId: string, now = new Date()) {
    const day = utcDayStr(now);
    const month = utcMonthStr(now);

    return this.runInMeteringTx(ownerId, async (client) => {
      // If the server terminated mid-request before TX-2 settled a 'reserved' row,
      // NEVER release it silently: promote it to non-expiring 'uncertain_hold' and log an unconfirmed usage row.
      const orphanedRes = await client.query<{
        id: string;
        operation_id: string;
        attempt_id: string;
        reserved_tokens: string;
      }>(
        `UPDATE ai_quota_reservations
         SET status = 'uncertain_hold', expires_at = NULL
         WHERE owner_id = app_current_user_id()
           AND status = 'reserved'
           AND expires_at IS NOT NULL
           AND expires_at <= now()
         RETURNING id, operation_id, attempt_id, reserved_tokens::text`
      );

      for (const orph of orphanedRes.rows) {
        await client.query(
          `UPDATE ai_operation_attempts
           SET status = 'timeout_unknown_outcome',
               error_code = COALESCE(error_code, 'SERVER_TERMINATED_BEFORE_SETTLEMENT'),
               completed_at = COALESCE(completed_at, now())
           WHERE owner_id = app_current_user_id() AND id = $1::uuid`,
          [orph.attempt_id]
        );
        await client.query(
          `UPDATE ai_operations
           SET status = 'needs_reconciliation', updated_at = now()
           WHERE owner_id = app_current_user_id() AND id = $1::uuid`,
          [orph.operation_id]
        );
        await client.query(
          `INSERT INTO ai_usage_logs (
             owner_id, operation_id, attempt_id, provider, model_id, model_version,
             operation_type, key_source, usage_certainty,
             input_tokens_total, output_tokens_total, unconfirmed_reserved_tokens,
             service_tier_at_call, estimated_cost_usd, reference_paid_cost_usd, status
           )
           SELECT
             app_current_user_id(), op.id, att.id, att.provider, att.model_id, 'default',
             op.operation_type, 'platform', 'unknown_timeout',
             NULL, NULL, $3::int,
             att.service_tier, NULL, NULL, 'timeout_unknown_outcome'
           FROM ai_operations op
           JOIN ai_operation_attempts att
             ON att.owner_id = op.owner_id AND att.operation_id = op.id AND att.id = $2::uuid
           WHERE op.owner_id = app_current_user_id() AND op.id = $1::uuid
           ON CONFLICT (owner_id, attempt_id) DO NOTHING`,
          [orph.operation_id, orph.attempt_id, Math.max(0, Number(orph.reserved_tokens ?? 0))]
        );
      }

      const logAgg = await client.query<{
        daily_reqs: string;
        monthly_reqs: string;
        daily_tokens: string;
        monthly_tokens: string;
        monthly_est_cost: string;
        monthly_ref_cost: string;
      }>(
        `SELECT
           COUNT(*) FILTER (WHERE (executed_at AT TIME ZONE 'UTC')::date = $1::date)::text AS daily_reqs,
           COUNT(*)::text AS monthly_reqs,
           COALESCE(SUM(total_tokens_billed_basis) FILTER (WHERE (executed_at AT TIME ZONE 'UTC')::date = $1::date), 0)::text AS daily_tokens,
           COALESCE(SUM(total_tokens_billed_basis), 0)::text AS monthly_tokens,
           COALESCE(SUM(estimated_cost_usd), 0)::text AS monthly_est_cost,
           COALESCE(SUM(reference_paid_cost_usd), 0)::text AS monthly_ref_cost
         FROM ai_usage_logs
         WHERE owner_id = app_current_user_id()
           AND date_trunc('month', executed_at AT TIME ZONE 'UTC')::date = $2::date
           AND usage_certainty IN ('confirmed_provider','confirmed_count_api','estimated_local')`,
        [day, month]
      );

      const resAgg = await client.query<{
        daily_reqs: string;
        monthly_reqs: string;
        daily_tokens: string;
        monthly_tokens: string;
        monthly_est_cost: string;
        active_reserved_tokens: string;
        uncertain_hold_count: string;
      }>(
        `SELECT
           COALESCE(SUM(reserved_requests) FILTER (WHERE quota_day_utc = $1::date), 0)::text AS daily_reqs,
           COALESCE(SUM(reserved_requests), 0)::text AS monthly_reqs,
           COALESCE(SUM(reserved_tokens) FILTER (WHERE quota_day_utc = $1::date), 0)::text AS daily_tokens,
           COALESCE(SUM(reserved_tokens), 0)::text AS monthly_tokens,
           COALESCE(SUM(reserved_estimated_cost_usd), 0)::text AS monthly_est_cost,
           COALESCE(SUM(reserved_tokens) FILTER (WHERE status IN ('reserved','uncertain_hold')), 0)::text AS active_reserved_tokens,
           COUNT(*) FILTER (WHERE status = 'uncertain_hold')::text AS uncertain_hold_count
         FROM ai_quota_reservations
         WHERE owner_id = app_current_user_id()
           AND quota_month_utc = $2::date
           AND (
             (status = 'reserved' AND expires_at > now())
             OR status IN ('uncertain_hold','reconciled_consumed')
           )`,
        [day, month]
      );

      const l = logAgg.rows[0];
      const r = resAgg.rows[0];
      return {
        day,
        month,
        dailyRequestsUsed: Number(l?.daily_reqs ?? 0) + Number(r?.daily_reqs ?? 0),
        monthlyRequestsUsed: Number(l?.monthly_reqs ?? 0) + Number(r?.monthly_reqs ?? 0),
        dailyTokensUsed: Number(l?.daily_tokens ?? 0) + Number(r?.daily_tokens ?? 0),
        monthlyTokensUsed: Number(l?.monthly_tokens ?? 0) + Number(r?.monthly_tokens ?? 0),
        monthlyEstimatedCostUsd: Number(
          (Number(l?.monthly_est_cost ?? 0) + Number(r?.monthly_est_cost ?? 0)).toFixed(6)
        ),
        monthlyReferencePaidCostUsd: Number(Number(l?.monthly_ref_cost ?? 0).toFixed(6)),
        activeReservedTokens: Number(r?.active_reserved_tokens ?? 0),
        uncertainHoldCount: Number(r?.uncertain_hold_count ?? 0),
      };
    });
  }

  public async countRecentAiAttemptsLastMinute(
    ownerId: string,
    now = new Date()
  ): Promise<{ count: number; retryAfterSeconds: number }> {
    return this.runInMeteringTx(ownerId, async (client) => {
      const res = await client.query<{ cnt: string; oldest_dispatched_at: string | null }>(
        `SELECT
           COUNT(*)::text AS cnt,
           MIN(dispatched_at)::text AS oldest_dispatched_at
         FROM ai_operation_attempts
         WHERE owner_id = app_current_user_id()
           AND dispatched_at >= ($1::timestamptz - interval '60 seconds')
           AND status NOT IN ('quota_blocked', 'failed_pre_call')`,
        [now.toISOString()]
      );
      const count = Number(res.rows[0]?.cnt ?? 0);
      const oldestRaw = res.rows[0]?.oldest_dispatched_at;
      let retryAfterSeconds = 60;
      if (oldestRaw) {
        const oldestMs = new Date(oldestRaw).getTime();
        if (Number.isFinite(oldestMs)) {
          retryAfterSeconds = Math.max(1, Math.min(60, Math.ceil((oldestMs + 60_000 - now.getTime()) / 1000)));
        }
      }
      return { count, retryAfterSeconds };
    });
  }

  public async countPlatformAiAttemptsLastMinute(
    ownerId: string,
    now = new Date()
  ): Promise<{ count: number; retryAfterSeconds: number }> {
    return this.runInMeteringTx(ownerId, async (client) => {
      const res = await client.query<{ attempt_count: string; oldest_dispatched_at: string | null }>(
        `SELECT
           attempt_count::text AS attempt_count,
           oldest_dispatched_at::text AS oldest_dispatched_at
         FROM count_platform_ai_attempts_last_minute($1::timestamptz)`,
        [now.toISOString()]
      );
      const count = Number(res.rows[0]?.attempt_count ?? 0);
      const oldestRaw = res.rows[0]?.oldest_dispatched_at;
      let retryAfterSeconds = 60;
      if (oldestRaw) {
        const oldestMs = new Date(oldestRaw).getTime();
        if (Number.isFinite(oldestMs)) {
          retryAfterSeconds = Math.max(
            1,
            Math.min(60, Math.ceil((oldestMs + 60_000 - now.getTime()) / 1000))
          );
        }
      }
      return { count, retryAfterSeconds };
    });
  }

  public async getOrCreateAiOperation(
    ownerId: string,
    input: { logicalKey: string; operationType: AiOperationType; sourceId?: string | null; jobId?: string | null }
  ): Promise<AiOperationRecord> {
    return this.runInMeteringTx(ownerId, async (client) => {
      const existing = await client.query<Record<string, unknown>>(
        `SELECT * FROM ai_operations
         WHERE owner_id = app_current_user_id() AND logical_key = $1
         LIMIT 1`,
        [input.logicalKey]
      );
      const r =
        existing.rows[0] ??
        (
          await client.query<Record<string, unknown>>(
            `INSERT INTO ai_operations (owner_id, logical_key, operation_type, source_id, job_id, status, max_attempts)
             VALUES (app_current_user_id(), $1, $2, $3::uuid, $4::uuid, 'pending', 3)
             RETURNING *`,
            [input.logicalKey, input.operationType, input.sourceId ?? null, input.jobId ?? null]
          )
        ).rows[0];

      return {
        id: String(r.id),
        ownerId: String(r.owner_id),
        logicalKey: String(r.logical_key),
        operationType: r.operation_type as AiOperationType,
        sourceId: r.source_id ? String(r.source_id) : null,
        jobId: r.job_id ? String(r.job_id) : null,
        status: r.status as AiOperationStatus,
        maxAttempts: Number(r.max_attempts),
        createdAt: toIso(r.created_at),
        updatedAt: toIso(r.updated_at),
      };
    });
  }

  public async updateAiOperationStatus(
    ownerId: string,
    operationId: string,
    status: AiOperationStatus
  ): Promise<void> {
    await this.runInMeteringTx(ownerId, async (client) => {
      await client.query(
        `UPDATE ai_operations SET status = $2, updated_at = now()
         WHERE owner_id = app_current_user_id() AND id = $1::uuid`,
        [operationId, status]
      );
    });
  }

  public async createAiAttempt(
    ownerId: string,
    input: {
      operationId: string;
      provider: string;
      modelId: string;
      serviceTier: 'free_tier' | 'standard' | 'batch';
      status?: AiAttemptStatus;
      errorCode?: string | null;
    }
  ): Promise<StoredAiAttempt> {
    return this.runInMeteringTx(ownerId, async (client) => {
      const cntRes = await client.query<{ next_no: number }>(
        `SELECT (COALESCE(MAX(attempt_no), 0) + 1)::int AS next_no
         FROM ai_operation_attempts
         WHERE owner_id = app_current_user_id() AND operation_id = $1::uuid`,
        [input.operationId]
      );
      const attemptNo = Math.min(5, cntRes.rows[0]?.next_no ?? 1);
      const effectiveStatus = input.status ?? 'dispatched';
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO ai_operation_attempts (
           owner_id, operation_id, attempt_no, provider, model_id, service_tier, status, error_code, completed_at
         ) VALUES (
           app_current_user_id(), $1::uuid, $2, $3, $4, $5, $6, $7,
           CASE WHEN $6 = 'dispatched' THEN NULL ELSE now() END
         ) RETURNING *`,
        [
          input.operationId,
          attemptNo,
          input.provider,
          input.modelId,
          input.serviceTier,
          effectiveStatus,
          input.errorCode ?? null,
        ]
      );
      if (effectiveStatus !== 'quota_blocked' && effectiveStatus !== 'failed_pre_call') {
        await client.query(
          `INSERT INTO public.platform_ai_rate_window (model_id) VALUES ($1)`,
          [input.modelId]
        );
        await client.query(
          `DELETE FROM public.platform_ai_rate_window WHERE dispatched_at < (now() - interval '5 minutes')`
        );
      }
      const r = res.rows[0];
      return {
        id: String(r.id),
        ownerId: String(r.owner_id),
        operationId: String(r.operation_id),
        attemptNo: Number(r.attempt_no),
        provider: String(r.provider),
        modelId: String(r.model_id),
        serviceTier: r.service_tier as 'free_tier' | 'standard' | 'batch',
        status: r.status as AiAttemptStatus,
        providerRequestId: r.provider_request_id ? String(r.provider_request_id) : null,
        errorCode: r.error_code ? String(r.error_code) : null,
        latencyMs: toNumOrNull(r.latency_ms),
        dispatchedAt: toIso(r.dispatched_at),
        completedAt: toIsoOrNull(r.completed_at),
      };
    });
  }

  public async updateAiAttempt(
    ownerId: string,
    attemptId: string,
    patch: Partial<Pick<StoredAiAttempt, 'status' | 'providerRequestId' | 'errorCode' | 'latencyMs' | 'completedAt'>>
  ): Promise<void> {
    await this.runInMeteringTx(ownerId, async (client) => {
      await client.query(
        `UPDATE ai_operation_attempts
         SET status              = COALESCE($2, status),
             provider_request_id = COALESCE($3, provider_request_id),
             error_code          = COALESCE($4, error_code),
             latency_ms          = COALESCE($5, latency_ms),
             completed_at        = COALESCE($6::timestamptz, completed_at)
         WHERE owner_id = app_current_user_id() AND id = $1::uuid`,
        [
          attemptId,
          patch.status ?? null,
          patch.providerRequestId ?? null,
          patch.errorCode ?? null,
          patch.latencyMs ?? null,
          patch.completedAt ?? null,
        ]
      );
    });
  }

  public async createQuotaReservation(
    ownerId: string,
    input: {
      operationId: string;
      attemptId: string;
      reservedTokens: number;
      reservedEstimatedCostUsd: number;
      ttlSeconds?: number;
    }
  ): Promise<AiQuotaReservation> {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + (input.ttlSeconds ?? 300) * 1000).toISOString();
    return this.runInMeteringTx(ownerId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO ai_quota_reservations (
           owner_id, operation_id, attempt_id, quota_day_utc, quota_month_utc,
           reserved_requests, reserved_tokens, reserved_estimated_cost_usd, status, expires_at
         ) VALUES (
           app_current_user_id(), $1::uuid, $2::uuid, $3::date, $4::date,
           1, $5, $6, 'reserved', $7::timestamptz
         ) RETURNING *`,
        [
          input.operationId,
          input.attemptId,
          utcDayStr(now),
          utcMonthStr(now),
          Math.max(0, Math.round(input.reservedTokens)),
          Math.max(0, input.reservedEstimatedCostUsd),
          expiresAt,
        ]
      );
      const r = res.rows[0];
      return {
        id: String(r.id),
        ownerId: String(r.owner_id),
        operationId: String(r.operation_id),
        attemptId: String(r.attempt_id),
        quotaDayUtc: String(r.quota_day_utc).slice(0, 10),
        quotaMonthUtc: String(r.quota_month_utc).slice(0, 10),
        reservedRequests: Number(r.reserved_requests),
        reservedTokens: Number(r.reserved_tokens),
        reservedEstimatedCostUsd: Number(r.reserved_estimated_cost_usd),
        status: r.status as QuotaReservationStatus,
        expiresAt: toIsoOrNull(r.expires_at),
        createdAt: toIso(r.created_at),
        settledAt: toIsoOrNull(r.settled_at),
        reconciledBy: r.reconciled_by ? String(r.reconciled_by) : null,
        reconciliationNote: r.reconciliation_note ? String(r.reconciliation_note) : null,
      };
    });
  }

  public async updateQuotaReservationStatus(
    ownerId: string,
    reservationId: string,
    status: QuotaReservationStatus
  ): Promise<void> {
    await this.runInMeteringTx(ownerId, async (client) => {
      if (status === 'uncertain_hold') {
        // Non-expiring uncertain_hold (CHECK requires expires_at IS NULL)
        await client.query(
          `UPDATE ai_quota_reservations
           SET status = 'uncertain_hold', expires_at = NULL
           WHERE owner_id = app_current_user_id() AND id = $1::uuid`,
          [reservationId]
        );
      } else {
        await client.query(
          `UPDATE ai_quota_reservations
           SET status = $2, settled_at = now()
           WHERE owner_id = app_current_user_id() AND id = $1::uuid`,
          [reservationId, status]
        );
      }
    });
  }

  public async appendAiUsageLog(
    input: Omit<AiUsageLog, 'id' | 'executedAt' | 'totalTokensBilledBasis'>
  ): Promise<AiUsageLog> {
    // Enforce PG CHECK invariants cleanly so breakdowns never exceed totals
    let inText = input.inputTextTokens;
    let inAudio = input.inputAudioTokens;
    let inImage = input.inputImageTokens;
    let inVideo = input.inputVideoTokens;
    let cachedIn = input.cachedInputTokens;
    if (input.inputTokensTotal !== null) {
      if (cachedIn !== null && cachedIn > input.inputTokensTotal) cachedIn = input.inputTokensTotal;
      const sumIn = (inText ?? 0) + (inAudio ?? 0) + (inImage ?? 0) + (inVideo ?? 0);
      if (sumIn > input.inputTokensTotal) {
        inText = input.inputTokensTotal;
        inAudio = null;
        inImage = null;
        inVideo = null;
      }
    }
    let outCand = input.outputCandidatesTokens;
    let outThink = input.thinkingTokens;
    if (input.outputTokensTotal !== null) {
      const sumOut = (outCand ?? 0) + (outThink ?? 0);
      if (sumOut > input.outputTokensTotal) {
        outCand = Math.max(0, input.outputTokensTotal - (outThink ?? 0));
        if ((outCand ?? 0) + (outThink ?? 0) > input.outputTokensTotal) {
          outCand = input.outputTokensTotal;
          outThink = null;
        }
      }
    }

    return this.runInMeteringTx(input.ownerId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO ai_usage_logs (
           owner_id, operation_id, attempt_id, provider, model_id, model_version,
           operation_type, key_source, usage_certainty,
           input_tokens_total, output_tokens_total, unconfirmed_reserved_tokens,
           input_text_tokens, input_audio_tokens, input_image_tokens, input_video_tokens,
           cached_input_tokens, output_candidates_tokens, thinking_tokens,
           service_tier_at_call, estimated_cost_usd, reference_paid_cost_usd, status
         ) VALUES (
           app_current_user_id(), $1::uuid, $2::uuid, $3, $4, $5,
           $6, 'platform', $7,
           $8, $9, $10,
           $11, $12, $13, $14,
           $15, $16, $17,
           $18, $19, $20, $21
         ) RETURNING *`,
        [
          input.operationId,
          input.attemptId,
          input.provider,
          input.modelId,
          input.modelVersion,
          input.operationType,
          input.usageCertainty,
          input.inputTokensTotal,
          input.outputTokensTotal,
          input.unconfirmedReservedTokens,
          inText,
          inAudio,
          inImage,
          inVideo,
          cachedIn,
          outCand,
          outThink,
          input.serviceTierAtCall,
          input.estimatedCostUsd,
          input.referencePaidCostUsd,
          input.status,
        ]
      );
      return mapUsageLogRow(res.rows[0]);
    });
  }

  public async reconcileUncertainOperation(
    ownerId: string,
    input: {
      operationId: string;
      resolution: 'reconciled_consumed' | 'reconciled_released';
      reconciledBy: string;
      reconciliationNote: string;
      resumeOperation?: boolean;
    }
  ): Promise<{
    outOperationId: string;
    outReservationId: string;
    outNewReservationStatus: string;
    outNewOperationStatus: string;
    outAuditLogId: string;
  }> {
    try {
      return await withRoleTransaction('migrator', async ({ client }) => {
        const res = await client.query<{
          out_operation_id: string;
          out_reservation_id: string;
          out_new_reservation_status: string;
          out_new_operation_status: string;
          out_audit_log_id: string;
        }>(
          'SELECT * FROM reconcile_uncertain_ai_operation($1::uuid, $2::uuid, $3, $4, $5, $6)',
          [
            ownerId,
            input.operationId,
            input.resolution,
            input.reconciledBy.trim(),
            input.reconciliationNote.trim(),
            Boolean(input.resumeOperation),
          ]
        );
        const r = res.rows[0];
        return {
          outOperationId: r.out_operation_id,
          outReservationId: r.out_reservation_id,
          outNewReservationStatus: r.out_new_reservation_status,
          outNewOperationStatus: r.out_new_operation_status,
          outAuditLogId: r.out_audit_log_id,
        };
      });
    } catch (err) {
      throw mapPgError(err);
    }
  }

  public async getUsageDashboard(ownerId: string): Promise<UsageDashboardPayload> {
    const [quota, providerSettings, windowUtc] = await Promise.all([
      this.getUserQuota(ownerId),
      this.getUserAiProviderSettings(ownerId),
      this.computeQuotaWindow(ownerId),
    ]);

    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      const [logsRes, uncRes] = await Promise.all([
        client.query<Record<string, unknown>>(
          `SELECT * FROM ai_usage_logs
           WHERE owner_id = app_current_user_id()
           ORDER BY executed_at DESC
           LIMIT 200`
        ),
        client.query<Record<string, unknown>>(
          `SELECT
             op.id AS op_id, op.owner_id AS op_owner_id, op.logical_key, op.operation_type,
             op.source_id, op.job_id, op.status AS op_status, op.max_attempts,
             op.created_at AS op_created_at, op.updated_at AS op_updated_at,
             res.id AS res_id, res.attempt_id, res.quota_day_utc, res.quota_month_utc,
             res.reserved_requests, res.reserved_tokens, res.reserved_estimated_cost_usd,
             res.status AS res_status, res.expires_at, res.created_at AS res_created_at,
             res.settled_at, res.reconciled_by, res.reconciliation_note
           FROM ai_quota_reservations res
           JOIN ai_operations op ON op.owner_id = res.owner_id AND op.id = res.operation_id
           WHERE res.owner_id = app_current_user_id() AND res.status = 'uncertain_hold'
           ORDER BY res.created_at DESC`
        ),
      ]);

      const allLogs = logsRes.rows.map(mapUsageLogRow);
      const byOp = new Map<string, { operationType: string; requests: number; totalTokens: number; referencePaidCostUsd: number }>();
      const byModel = new Map<string, { modelId: string; requests: number; totalTokens: number; referencePaidCostUsd: number }>();

      for (const l of allLogs) {
        const tokens = l.totalTokensBilledBasis ?? 0;
        const cost = l.referencePaidCostUsd ?? 0;
        const opAcc = byOp.get(l.operationType) ?? {
          operationType: l.operationType,
          requests: 0,
          totalTokens: 0,
          referencePaidCostUsd: 0,
        };
        opAcc.requests += 1;
        opAcc.totalTokens += tokens;
        opAcc.referencePaidCostUsd = Number((opAcc.referencePaidCostUsd + cost).toFixed(6));
        byOp.set(l.operationType, opAcc);

        const modAcc = byModel.get(l.modelId) ?? {
          modelId: l.modelId,
          requests: 0,
          totalTokens: 0,
          referencePaidCostUsd: 0,
        };
        modAcc.requests += 1;
        modAcc.totalTokens += tokens;
        modAcc.referencePaidCostUsd = Number((modAcc.referencePaidCostUsd + cost).toFixed(6));
        byModel.set(l.modelId, modAcc);
      }

      const uncertainOperations = uncRes.rows.map((r) => ({
        operation: {
          id: String(r.op_id),
          ownerId: String(r.op_owner_id),
          logicalKey: String(r.logical_key),
          operationType: r.operation_type as AiOperationType,
          sourceId: r.source_id ? String(r.source_id) : null,
          jobId: r.job_id ? String(r.job_id) : null,
          status: r.op_status as AiOperationStatus,
          maxAttempts: Number(r.max_attempts),
          createdAt: toIso(r.op_created_at),
          updatedAt: toIso(r.op_updated_at),
        },
        reservation: {
          id: String(r.res_id),
          ownerId: String(r.op_owner_id),
          operationId: String(r.op_id),
          attemptId: String(r.attempt_id),
          quotaDayUtc: String(r.quota_day_utc).slice(0, 10),
          quotaMonthUtc: String(r.quota_month_utc).slice(0, 10),
          reservedRequests: Number(r.reserved_requests),
          reservedTokens: Number(r.reserved_tokens),
          reservedEstimatedCostUsd: Number(r.reserved_estimated_cost_usd),
          status: r.res_status as QuotaReservationStatus,
          expiresAt: toIsoOrNull(r.expires_at),
          createdAt: toIso(r.res_created_at),
          settledAt: toIsoOrNull(r.settled_at),
          reconciledBy: r.reconciled_by ? String(r.reconciled_by) : null,
          reconciliationNote: r.reconciliation_note ? String(r.reconciliation_note) : null,
        },
      }));

      return {
        quota,
        providerSettings,
        windowUtc,
        uncertainOperations,
        breakdownByOperation: Array.from(byOp.values()).sort((a, b) => b.totalTokens - a.totalTokens),
        breakdownByModel: Array.from(byModel.values()).sort((a, b) => b.totalTokens - a.totalTokens),
        recentLogs: allLogs.slice(0, 50),
        engineInfo: this.getEngineInfo(),
      };
    });
  }

  // ==================== HYBRID ARABIC FTS + PGVECTOR COSINE SEARCH (RRF) ====================

  public async hybridSearch(
    ownerId: string,
    input: {
      query: string;
      queryEmbedding?: number[] | null;
      academicNodeId?: string;
      sourceType?: string;
      collectionId?: string;
      seriesId?: string;
      tagId?: string;
      author?: string;
      limit?: number;
    }
  ): Promise<SearchResponsePayload> {
    const activeProfile = await this.getActiveEmbeddingProfile();
    const normalizedQuery = normalizeArabicText(input.query);
    const terms = normalizedQuery.split(' ').filter((t) => t.length >= 2);
    const limit = input.limit ?? 30;

    return withUserTransaction(ownerId, 'app', async ({ client }) => {
      // Build common source filter clause
      const srcClauses = ['s.owner_id = app_current_user_id()'];
      const baseParams: unknown[] = [];
      if (input.sourceType) {
        baseParams.push(input.sourceType);
        srcClauses.push(`s.source_type = $${baseParams.length}`);
      }
      if (input.seriesId) {
        baseParams.push(input.seriesId);
        srcClauses.push(`s.series_id = $${baseParams.length}::uuid`);
      }
      if (input.collectionId) {
        baseParams.push(input.collectionId);
        srcClauses.push(
          `EXISTS (SELECT 1 FROM collection_sources cs WHERE cs.owner_id = s.owner_id AND cs.source_id = s.id AND cs.collection_id = $${baseParams.length}::uuid)`
        );
      }
      if (input.tagId) {
        baseParams.push(input.tagId);
        srcClauses.push(
          `EXISTS (SELECT 1 FROM source_tags st WHERE st.owner_id = s.owner_id AND st.source_id = s.id AND st.tag_id = $${baseParams.length}::uuid)`
        );
      }
      if (input.academicNodeId) {
        baseParams.push(input.academicNodeId);
        srcClauses.push(
          `EXISTS (
             WITH RECURSIVE sub AS (
               SELECT id FROM academic_nodes WHERE owner_id = app_current_user_id() AND id = $${baseParams.length}::uuid
               UNION ALL
               SELECT a.id FROM academic_nodes a JOIN sub ON a.parent_id = sub.id WHERE a.owner_id = app_current_user_id()
             )
             SELECT 1 FROM source_academic_links sal
             WHERE sal.owner_id = s.owner_id AND sal.source_id = s.id AND sal.academic_node_id IN (SELECT id FROM sub)
           )`
        );
      }

      // 1) Lexical search over normalized Arabic chunks
      const lexParams = [...baseParams];
      const termConditions: string[] = [];
      if (normalizedQuery) {
        lexParams.push(`%${normalizedQuery}%`);
        termConditions.push(`sc.normalized_text ILIKE $${lexParams.length}`);
      }
      for (const term of terms.slice(0, 6)) {
        lexParams.push(`%${term}%`);
        termConditions.push(`sc.normalized_text ILIKE $${lexParams.length}`);
      }
      const lexWhere = termConditions.length > 0 ? `(${termConditions.join(' OR ')})` : 'true';
      const lexRes = await client.query<Record<string, unknown>>(
        `SELECT sc.*, s.title AS source_title, s.author AS source_author, s.source_type
         FROM source_chunks sc
         JOIN sources s ON s.owner_id = sc.owner_id AND s.id = sc.source_id
         WHERE sc.owner_id = app_current_user_id()
           AND ${srcClauses.join(' AND ')}
           AND ${lexWhere}
         LIMIT 120`,
        lexParams
      );

      const authorNorm = input.author?.trim() ? normalizeArabicText(input.author) : null;
      const lexicalScores = new Map<string, { score: number; row: Record<string, unknown> }>();

      for (const r of lexRes.rows) {
        if (authorNorm && !normalizeArabicText(String(r.source_author ?? '')).includes(authorNorm)) {
          continue;
        }
        const hay = String(r.normalized_text ?? '');
        let score = 0;
        if (normalizedQuery && hay.includes(normalizedQuery)) score += 3.0;
        for (const t of terms) {
          if (hay.includes(t)) score += 1.0;
        }
        if (score > 0 || !normalizedQuery) {
          lexicalScores.set(String(r.id), { score: score || 0.1, row: r });
        }
      }

      // 2) Semantic search via pgvector cosine distance (<=>) when queryEmbedding is supplied
      const semanticScores = new Map<string, { score: number; row: Record<string, unknown> }>();
      if (input.queryEmbedding && input.queryEmbedding.length === activeProfile.dimensions) {
        const semParams = [...baseParams, activeProfile.id, toVectorLiteral(input.queryEmbedding)];
        const pidIdx = baseParams.length + 1;
        const vecIdx = baseParams.length + 2;
        const semRes = await client.query<Record<string, unknown>>(
          `SELECT sc.*, s.title AS source_title, s.author AS source_author, s.source_type,
                  (1 - (ce.embedding <=> $${vecIdx}::vector)) AS cosine_sim
           FROM chunk_embeddings ce
           JOIN source_chunks sc ON sc.owner_id = ce.owner_id AND sc.id = ce.chunk_id
           JOIN sources s ON s.owner_id = sc.owner_id AND s.id = sc.source_id
           WHERE ce.owner_id = app_current_user_id()
             AND ce.profile_id = $${pidIdx}::uuid
             AND ce.is_indexed = true
             AND ${srcClauses.join(' AND ')}
           ORDER BY ce.embedding <=> $${vecIdx}::vector ASC
           LIMIT 40`,
          semParams
        );
        for (const r of semRes.rows) {
          if (authorNorm && !normalizeArabicText(String(r.source_author ?? '')).includes(authorNorm)) {
            continue;
          }
          const sim = Number(r.cosine_sim ?? 0);
          if (sim > 0.2) {
            semanticScores.set(String(r.id), { score: sim, row: r });
          }
        }
      }

      // 3) Reciprocal Rank Fusion (RRF, k = 60)
      const lexRanked = Array.from(lexicalScores.entries()).sort((a, b) => b[1].score - a[1].score);
      const semRanked = Array.from(semanticScores.entries()).sort((a, b) => b[1].score - a[1].score);
      const lexRankMap = new Map(lexRanked.map(([id], idx) => [id, idx + 1]));
      const semRankMap = new Map(semRanked.map(([id], idx) => [id, idx + 1]));

      const allChunkIds = Array.from(new Set([...lexRankMap.keys(), ...semRankMap.keys()]));
      const topicMap = new Map<string, Array<{ id: string; canonicalName: string }>>();
      if (allChunkIds.length > 0) {
        const tmRes = await client.query<{ chunk_id: string; topic_id: string; canonical_name: string }>(
          `SELECT DISTINCT m.chunk_id, t.id AS topic_id, t.canonical_name
           FROM topic_source_mentions m
           JOIN topics t ON t.owner_id = m.owner_id AND t.id = m.topic_id
           WHERE m.owner_id = app_current_user_id()
             AND m.verification_status <> 'rejected'
             AND m.chunk_id = ANY($1::uuid[])`,
          [allChunkIds]
        );
        for (const r of tmRes.rows) {
          const list = topicMap.get(r.chunk_id) ?? [];
          list.push({ id: r.topic_id, canonicalName: r.canonical_name });
          topicMap.set(r.chunk_id, list);
        }
      }

      const K = 60;
      const hits: SearchHit[] = allChunkIds
        .map((cid) => {
          const lex = lexicalScores.get(cid);
          const sem = semanticScores.get(cid);
          const row = (lex?.row ?? sem?.row)!;
          const lr = lexRankMap.get(cid);
          const sr = semRankMap.get(cid);
          const rrfScore = (lr ? 1 / (K + lr) : 0) + (sr ? 1 / (K + sr) : 0);
          const matchedBy: SearchHit['matchedBy'] = lr && sr ? 'hybrid' : sr ? 'semantic' : 'lexical';
          return {
            chunkId: cid,
            sourceId: String(row.source_id),
            sourceTitle: String(row.source_title),
            sourceAuthor: row.source_author ? String(row.source_author) : null,
            sourceType: row.source_type as SourceType,
            locatorDisplay: String(row.locator_display),
            volumeNumber: toNumOrNull(row.volume_number),
            pageNumberStart: toNumOrNull(row.page_number_start),
            pageNumberEnd: toNumOrNull(row.page_number_end),
            pdfPageIndex: toNumOrNull(row.pdf_page_index),
            startTimeMs: toNumOrNull(row.start_time_ms),
            endTimeMs: toNumOrNull(row.end_time_ms),
            originalText: String(row.original_text),
            matchedBy,
            rrfScore: Number(rrfScore.toFixed(6)),
            lexicalScore: Number((lex?.score ?? 0).toFixed(4)),
            semanticScore: Number((sem?.score ?? 0).toFixed(4)),
            relatedTopics: topicMap.get(cid) ?? [],
          };
        })
        .filter((h) => !isTocLikeChunkText(h.originalText))
        .sort((a, b) => b.rrfScore - a.rrfScore)
        .slice(0, limit);

      const groupMap = new Map<string, SearchThematicGroup>();
      for (const hit of hits) {
        const primaryTopic = hit.relatedTopics[0];
        const key = primaryTopic ? `topic:${primaryTopic.id}` : `source:${hit.sourceId}`;
        const title = primaryTopic ? primaryTopic.canonicalName : hit.sourceTitle;
        const group = groupMap.get(key) ?? {
          themeKey: key,
          themeTitle: title,
          topicId: primaryTopic?.id ?? null,
          hits: [],
        };
        group.hits.push(hit);
        groupMap.set(key, group);
      }

      return {
        query: input.query,
        normalizedQuery,
        searchMode: semanticScores.size > 0 ? 'hybrid' : 'lexical_only',
        activeEmbeddingProfile: {
          modelId: activeProfile.modelId,
          dimensions: activeProfile.dimensions,
          status: activeProfile.status,
        },
        totalHits: hits.length,
        hits,
        thematicGroups: Array.from(groupMap.values()).sort((a, b) => b.hits.length - a.hits.length),
      };
    });
  }

  // ==================== DASHBOARD & BACKUP EXPORT ====================

  public async getDashboardSummary(ownerId: string) {
    const [sources, topics, jobs, usage, graph] = await Promise.all([
      this.listSources(ownerId),
      this.listTopics(ownerId),
      this.listIngestionJobs(ownerId),
      this.getUsageDashboard(ownerId),
      this.getKnowledgeGraph(ownerId),
    ]);

    const chunkCount = await withUserTransaction(ownerId, 'app', async ({ client }) => {
      const r = await client.query<{ cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM source_chunks WHERE owner_id = app_current_user_id()'
      );
      return Number(r.rows[0]?.cnt ?? 0);
    });

    const activeJobs = jobs.filter((j) =>
      ['queued', 'running', 'paused_quota', 'paused_user', 'paused_privacy', 'needs_reconciliation'].includes(j.status)
    );
    const awaitingReviewCount = sources.filter(
      (s) => s.processingStatus === 'needs_review' || s.reviewStatus === 'pending'
    ).length;

    return {
      stats: {
        totalSources: sources.length,
        totalChunks: chunkCount,
        totalTopics: topics.length,
        totalEdges: graph.edges.length,
        activeJobsCount: activeJobs.length,
        awaitingReviewCount,
      },
      recentSources: sources.slice(0, 6),
      topTopics: topics.slice(0, 6),
      activeJobs: activeJobs.slice(0, 5),
      quotaSnapshot: {
        dailyRequestsUsed: usage.windowUtc.dailyRequestsUsed,
        dailyRequestLimit: usage.quota.dailyRequestLimit,
        dailyTokensUsed: usage.windowUtc.dailyTokensUsed,
        dailyTokenLimit: usage.quota.dailyTokenLimit,
        uncertainHoldCount: usage.windowUtc.uncertainHoldCount,
      },
      engineInfo: this.getEngineInfo(),
    };
  }

  public async exportOwnerBackup(ownerId: string) {
    const [
      academicNodes,
      series,
      collections,
      tags,
      sources,
      topics,
      graph,
      glossary,
      usageDashboard,
    ] = await Promise.all([
      this.listAcademicNodes(ownerId),
      this.listSeries(ownerId),
      this.listCollections(ownerId),
      this.listTags(ownerId),
      this.listSources(ownerId),
      this.listTopics(ownerId),
      this.getKnowledgeGraph(ownerId),
      this.listGlossary(ownerId),
      this.getUsageDashboard(ownerId),
    ]);

    const { chunks, mentions } = await withUserTransaction(ownerId, 'app', async ({ client }) => {
      const [cRes, mRes] = await Promise.all([
        client.query<Record<string, unknown>>(
          'SELECT * FROM source_chunks WHERE owner_id = app_current_user_id() ORDER BY source_id, chunk_index'
        ),
        client.query<Record<string, unknown>>(
          'SELECT * FROM topic_source_mentions WHERE owner_id = app_current_user_id() ORDER BY created_at DESC'
        ),
      ]);
      await client.query(
        'SELECT write_audit_log($1, $2, $3::uuid, $4, $5::jsonb)',
        ['user_session', 'backup', ownerId, 'export', JSON.stringify({ sourcesCount: sources.length })]
      );
      return {
        chunks: cRes.rows.map(mapChunkRow),
        mentions: mRes.rows,
      };
    });

    return {
      schemaVersion: 'mirqah-phase1-pg16-v1',
      exportedAt: new Date().toISOString(),
      ownerId,
      academicNodes,
      series,
      collections,
      tags,
      sources,
      sourceChunks: chunks,
      topics,
      topicMentions: mentions,
      topicEdges: graph.edges,
      conceptsGlossary: glossary,
      usageSummary: usageDashboard.windowUtc,
    };
  }
}

export const postgresMirqahStore = new PostgresMirqahStore();
