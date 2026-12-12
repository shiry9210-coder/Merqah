import {
  pgTable,
  uuid,
  text,
  integer,
  bigint,
  smallint,
  boolean,
  real,
  numeric,
  jsonb,
  timestamp,
  date,
  primaryKey,
  customType,
} from 'drizzle-orm/pg-core';

const pgVector = customType<{ data: number[]; driverData: string }>({
  dataType() {
    return 'vector';
  },
  toDriver(value: number[]): string {
    return `[${value.join(',')}]`;
  },
  fromDriver(value: string): number[] {
    if (!value) return [];
    return value
      .replace(/^\[|\]$/g, '')
      .split(',')
      .map((n) => Number(n))
      .filter((n) => !Number.isNaN(n));
  },
});

export const systemConfig = pgTable('system_config', {
  key: text('key').primaryKey(),
  valueInt: integer('value_int'),
  valueText: text('value_text'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  authProvider: text('auth_provider').notNull(),
  authSubject: text('auth_subject').notNull(),
  email: text('email').notNull(),
  passwordHash: text('password_hash'),
  displayName: text('display_name'),
  preferredLocale: text('preferred_locale').notNull().default('ar'),
  preferredTheme: text('preferred_theme').notNull().default('light'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const auditLogs = pgTable('audit_logs', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull(),
  actorType: text('actor_type').notNull().default('user_session'),
  entityType: text('entity_type').notNull(),
  entityId: uuid('entity_id').notNull(),
  action: text('action').notNull(),
  diffJson: jsonb('diff_json').notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const academicNodes = pgTable('academic_nodes', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull(),
  parentId: uuid('parent_id'),
  programRootId: uuid('program_root_id').notNull(),
  levelType: text('level_type').notNull(),
  title: text('title').notNull(),
  titleEn: text('title_en'),
  description: text('description'),
  sortOrder: integer('sort_order').notNull().default(0),
  isTemplateOrigin: boolean('is_template_origin').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const series = pgTable('series', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull(),
  title: text('title').notNull(),
  author: text('author'),
  publisher: text('publisher'),
  totalVolumes: integer('total_volumes'),
  notes: text('notes'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const sources = pgTable('sources', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull(),
  seriesId: uuid('series_id'),
  title: text('title').notNull(),
  subtitle: text('subtitle'),
  author: text('author'),
  editorVerifier: text('editor_verifier'),
  publisher: text('publisher'),
  edition: text('edition'),
  publicationYear: text('publication_year'),
  language: text('language').notNull().default('ar'),
  sourceType: text('source_type').notNull(),
  volumeNumber: integer('volume_number'),
  volumeLabel: text('volume_label'),
  totalPages: integer('total_pages'),
  durationMs: bigint('duration_ms', { mode: 'number' }),
  originalFilename: text('original_filename'),
  mimeType: text('mime_type'),
  fileSizeBytes: bigint('file_size_bytes', { mode: 'number' }),
  sha256Hash: text('sha256_hash'),
  storageProvider: text('storage_provider').notNull().default('none'),
  storageKey: text('storage_key'),
  externalUrl: text('external_url'),
  privacyMode: text('privacy_mode').notNull().default('standard'),
  processingStatus: text('processing_status').notNull().default('pending'),
  reviewStatus: text('review_status').notNull().default('pending'),
  aiReportJson: jsonb('ai_report_json'),
  summary: text('summary'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const sourceAcademicLinks = pgTable('source_academic_links', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull(),
  sourceId: uuid('source_id').notNull(),
  academicNodeId: uuid('academic_node_id').notNull(),
  linkOrigin: text('link_origin').notNull(),
  confidenceScore: real('confidence_score'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const collections = pgTable('collections', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull(),
  parentCollectionId: uuid('parent_collection_id'),
  name: text('name').notNull(),
  description: text('description'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const collectionSources = pgTable(
  'collection_sources',
  {
    ownerId: uuid('owner_id').notNull(),
    collectionId: uuid('collection_id').notNull(),
    sourceId: uuid('source_id').notNull(),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.ownerId, table.collectionId, table.sourceId] })]
);

export const tags = pgTable('tags', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull(),
  name: text('name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const sourceTags = pgTable(
  'source_tags',
  {
    ownerId: uuid('owner_id').notNull(),
    sourceId: uuid('source_id').notNull(),
    tagId: uuid('tag_id').notNull(),
  },
  (table) => [primaryKey({ columns: [table.ownerId, table.sourceId, table.tagId] })]
);

export const sourceTocEntries = pgTable('source_toc_entries', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull(),
  sourceId: uuid('source_id').notNull(),
  parentTocId: uuid('parent_toc_id'),
  headingLevel: smallint('heading_level').notNull(),
  title: text('title').notNull(),
  volumeNumber: integer('volume_number'),
  pageNumberStart: integer('page_number_start'),
  pageNumberEnd: integer('page_number_end'),
  pdfPageIndex: integer('pdf_page_index'),
  startTimeMs: bigint('start_time_ms', { mode: 'number' }),
  endTimeMs: bigint('end_time_ms', { mode: 'number' }),
  sortOrder: integer('sort_order').notNull().default(0),
});

export const sourceChunks = pgTable('source_chunks', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull(),
  sourceId: uuid('source_id').notNull(),
  tocEntryId: uuid('toc_entry_id'),
  chunkIndex: integer('chunk_index').notNull(),
  volumeNumber: integer('volume_number'),
  volumeLabel: text('volume_label'),
  partTitle: text('part_title'),
  chapterTitle: text('chapter_title'),
  sectionTitle: text('section_title'),
  pageNumberStart: integer('page_number_start'),
  pageNumberEnd: integer('page_number_end'),
  pdfPageIndex: integer('pdf_page_index'),
  paragraphIndex: integer('paragraph_index'),
  charOffsetStart: integer('char_offset_start'),
  charOffsetEnd: integer('char_offset_end'),
  startTimeMs: bigint('start_time_ms', { mode: 'number' }),
  endTimeMs: bigint('end_time_ms', { mode: 'number' }),
  locatorDisplay: text('locator_display').notNull(),
  originalText: text('original_text').notNull(),
  normalizedText: text('normalized_text').notNull(),
  tokenCount: integer('token_count'),
  qualityScore: smallint('quality_score'),
  qualityFlags: jsonb('quality_flags').notNull().default([]),
  extractionMethod: text('extraction_method').notNull().default('text_layer'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const embeddingProfiles = pgTable('embedding_profiles', {
  id: uuid('id').primaryKey().defaultRandom(),
  provider: text('provider').notNull(),
  modelId: text('model_id').notNull(),
  modelVersion: text('model_version').notNull(),
  dimensions: smallint('dimensions').notNull(),
  status: text('status').notNull(),
  isDefaultSearch: boolean('is_default_search').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  activatedAt: timestamp('activated_at', { withTimezone: true }),
  deprecatedAt: timestamp('deprecated_at', { withTimezone: true }),
});

export const chunkEmbeddings = pgTable('chunk_embeddings', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull(),
  sourceId: uuid('source_id').notNull(),
  chunkId: uuid('chunk_id').notNull(),
  profileId: uuid('profile_id').notNull(),
  dimensions: smallint('dimensions').notNull(),
  isIndexed: boolean('is_indexed').notNull().default(true),
  embedding: pgVector('embedding').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const topics = pgTable('topics', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull(),
  parentTopicId: uuid('parent_topic_id'),
  canonicalName: text('canonical_name').notNull(),
  slug: text('slug').notNull(),
  definition: text('definition'),
  groundedSummary: text('grounded_summary'),
  agreementsSummary: text('agreements_summary'),
  differencesSummary: text('differences_summary'),
  embeddingProfileId: uuid('embedding_profile_id'),
  embeddingDims: smallint('embedding_dims'),
  embedding: pgVector('embedding'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const topicSourceMentions = pgTable('topic_source_mentions', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull(),
  topicId: uuid('topic_id').notNull(),
  sourceId: uuid('source_id').notNull(),
  chunkId: uuid('chunk_id').notNull(),
  subAxis: text('sub_axis'),
  verbatimQuote: text('verbatim_quote').notNull(),
  aiExplanation: text('ai_explanation'),
  stanceType: text('stance_type').notNull(),
  volumeNumber: integer('volume_number'),
  pageNumberStart: integer('page_number_start'),
  pageNumberEnd: integer('page_number_end'),
  pdfPageIndex: integer('pdf_page_index'),
  startTimeMs: bigint('start_time_ms', { mode: 'number' }),
  endTimeMs: bigint('end_time_ms', { mode: 'number' }),
  locatorDisplay: text('locator_display').notNull(),
  verificationStatus: text('verification_status').notNull().default('ai_extracted'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const topicEdges = pgTable('topic_edges', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull(),
  fromTopicId: uuid('from_topic_id').notNull(),
  toTopicId: uuid('to_topic_id').notNull(),
  relationType: text('relation_type').notNull(),
  directionality: text('directionality').notNull().default('undirected'),
  confidenceScore: real('confidence_score'),
  rationale: text('rationale').notNull(),
  isUserVerified: boolean('is_user_verified').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const topicEdgeEvidence = pgTable(
  'topic_edge_evidence',
  {
    ownerId: uuid('owner_id').notNull(),
    edgeId: uuid('edge_id').notNull(),
    sourceId: uuid('source_id').notNull(),
    chunkId: uuid('chunk_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.ownerId, table.edgeId, table.chunkId] })]
);

export const conceptsGlossary = pgTable('concepts_glossary', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull(),
  term: text('term').notNull(),
  definitionText: text('definition_text').notNull(),
  sourceId: uuid('source_id').notNull(),
  chunkId: uuid('chunk_id'),
  topicId: uuid('topic_id'),
  locatorDisplay: text('locator_display'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const ingestionBatches = pgTable('ingestion_batches', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull(),
  label: text('label'),
  totalFiles: integer('total_files').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const ingestionJobs = pgTable('ingestion_jobs', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull(),
  batchId: uuid('batch_id'),
  sourceId: uuid('source_id').notNull(),
  status: text('status').notNull().default('queued'),
  currentStage: text('current_stage').notNull().default('extract'),
  progressPct: smallint('progress_pct').notNull().default(0),
  stageCursorJson: jsonb('stage_cursor_json').notNull().default({}),
  claimedByWorkerId: text('claimed_by_worker_id'),
  leaseToken: uuid('lease_token'),
  leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
  lastHeartbeatAt: timestamp('last_heartbeat_at', { withTimezone: true }),
  nextRunAt: timestamp('next_run_at', { withTimezone: true }).notNull().defaultNow(),
  retryCount: smallint('retry_count').notNull().default(0),
  recoveryCount: smallint('recovery_count').notNull().default(0),
  errorMessage: text('error_message'),
  startedAt: timestamp('started_at', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const aiModelPricing = pgTable('ai_model_pricing', {
  id: uuid('id').primaryKey().defaultRandom(),
  provider: text('provider').notNull(),
  apiSurface: text('api_surface').notNull(),
  modelId: text('model_id').notNull(),
  modelVersion: text('model_version').notNull().default('default'),
  serviceTier: text('service_tier').notNull(),
  inputTextPer1mUsd: numeric('input_text_per_1m_usd', { precision: 12, scale: 6 }).notNull().default('0'),
  outputTextPer1mUsd: numeric('output_text_per_1m_usd', { precision: 12, scale: 6 }).notNull().default('0'),
  cachedInputPer1mUsd: numeric('cached_input_per_1m_usd', { precision: 12, scale: 6 }).notNull().default('0'),
  inputAudioPer1mUsd: numeric('input_audio_per_1m_usd', { precision: 12, scale: 6 }).notNull().default('0'),
  inputImagePer1mUsd: numeric('input_image_per_1m_usd', { precision: 12, scale: 6 }).notNull().default('0'),
  inputVideoPer1mUsd: numeric('input_video_per_1m_usd', { precision: 12, scale: 6 }).notNull().default('0'),
  effectiveFrom: timestamp('effective_from', { withTimezone: true }).notNull(),
  effectiveTo: timestamp('effective_to', { withTimezone: true }),
  officialSourceUrl: text('official_source_url').notNull(),
  verifiedAt: timestamp('verified_at', { withTimezone: true }).notNull().defaultNow(),
});

export const aiUsageQuotas = pgTable('ai_usage_quotas', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull(),
  quotaProfile: text('quota_profile').notNull().default('foundation_default'),
  dailyRequestLimit: integer('daily_request_limit').notNull().default(150),
  monthlyRequestLimit: integer('monthly_request_limit').notNull().default(2500),
  dailyTokenLimit: bigint('daily_token_limit', { mode: 'number' }).notNull().default(250000),
  monthlyTokenLimit: bigint('monthly_token_limit', { mode: 'number' }).notNull().default(3000000),
  monthlyEstimatedCostCapUsd: numeric('monthly_estimated_cost_cap_usd', { precision: 10, scale: 4 })
    .notNull()
    .default('5.0000'),
  warnThresholdPct: smallint('warn_threshold_pct').notNull().default(80),
  enforcementPolicy: text('enforcement_policy').notNull().default('hard_block'),
  isSuspended: boolean('is_suspended').notNull().default(false),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const userAiProviders = pgTable('user_ai_providers', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull(),
  preferredProvider: text('preferred_provider').notNull().default('gemini'),
  keySourceMode: text('key_source_mode').notNull().default('platform'),
  allowCloudAi: boolean('allow_cloud_ai').notNull().default(true),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const aiOperations = pgTable('ai_operations', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull(),
  logicalKey: text('logical_key').notNull(),
  operationType: text('operation_type').notNull(),
  sourceId: uuid('source_id'),
  jobId: uuid('job_id'),
  status: text('status').notNull().default('pending'),
  maxAttempts: smallint('max_attempts').notNull().default(3),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const aiOperationAttempts = pgTable('ai_operation_attempts', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull(),
  operationId: uuid('operation_id').notNull(),
  attemptNo: smallint('attempt_no').notNull(),
  provider: text('provider').notNull(),
  modelId: text('model_id').notNull(),
  serviceTier: text('service_tier').notNull(),
  status: text('status').notNull().default('dispatched'),
  providerRequestId: text('provider_request_id'),
  errorCode: text('error_code'),
  latencyMs: integer('latency_ms'),
  dispatchedAt: timestamp('dispatched_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});

export const aiQuotaReservations = pgTable('ai_quota_reservations', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull(),
  operationId: uuid('operation_id').notNull(),
  attemptId: uuid('attempt_id').notNull(),
  quotaDayUtc: date('quota_day_utc').notNull(),
  quotaMonthUtc: date('quota_month_utc').notNull(),
  reservedRequests: smallint('reserved_requests').notNull().default(1),
  reservedTokens: bigint('reserved_tokens', { mode: 'number' }).notNull(),
  reservedEstimatedCostUsd: numeric('reserved_estimated_cost_usd', { precision: 14, scale: 8 })
    .notNull()
    .default('0'),
  status: text('status').notNull().default('reserved'),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  settledAt: timestamp('settled_at', { withTimezone: true }),
  reconciledBy: text('reconciled_by'),
  reconciliationNote: text('reconciliation_note'),
});

export const aiUsageLogs = pgTable('ai_usage_logs', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull(),
  operationId: uuid('operation_id').notNull(),
  attemptId: uuid('attempt_id').notNull(),
  provider: text('provider').notNull(),
  modelId: text('model_id').notNull(),
  modelVersion: text('model_version').notNull().default('default'),
  operationType: text('operation_type').notNull(),
  keySource: text('key_source').notNull().default('platform'),
  usageCertainty: text('usage_certainty').notNull(),
  inputTokensTotal: integer('input_tokens_total'),
  outputTokensTotal: integer('output_tokens_total'),
  unconfirmedReservedTokens: integer('unconfirmed_reserved_tokens'),
  inputTextTokens: integer('input_text_tokens'),
  inputAudioTokens: integer('input_audio_tokens'),
  inputImageTokens: integer('input_image_tokens'),
  inputVideoTokens: integer('input_video_tokens'),
  cachedInputTokens: integer('cached_input_tokens'),
  outputCandidatesTokens: integer('output_candidates_tokens'),
  thinkingTokens: integer('thinking_tokens'),
  pricingSnapshotId: uuid('pricing_snapshot_id'),
  serviceTierAtCall: text('service_tier_at_call').notNull(),
  estimatedCostUsd: numeric('estimated_cost_usd', { precision: 14, scale: 8 }),
  referencePaidCostUsd: numeric('reference_paid_cost_usd', { precision: 14, scale: 8 }),
  providerUsageRawJson: jsonb('provider_usage_raw_json'),
  status: text('status').notNull(),
  executedAt: timestamp('executed_at', { withTimezone: true }).notNull().defaultNow(),
});
