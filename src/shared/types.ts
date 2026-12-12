export type Locale = 'ar' | 'en';
export type ThemeMode = 'light' | 'dark';

export type AcademicLevelType =
  | 'institution'
  | 'discipline'
  | 'branch'
  | 'year'
  | 'stage'
  | 'course'
  | 'unit'
  | 'topic';

export type SourceType =
  | 'book'
  | 'volume'
  | 'article'
  | 'slides'
  | 'document'
  | 'image_scan'
  | 'audio_lecture'
  | 'video_link'
  | 'manual_entry';

export type PrivacyMode = 'standard' | 'local_only_no_ai';

export type ProcessingStatus =
  | 'pending'
  | 'queued'
  | 'extracting'
  | 'chunking'
  | 'embedding'
  | 'analyzing'
  | 'needs_review'
  | 'completed'
  | 'failed';

export type ReviewStatus = 'pending' | 'approved' | 'edited';

export type StanceType =
  | 'definition'
  | 'agreement'
  | 'elaboration'
  | 'divergence'
  | 'evidence'
  | 'neutral';

export type VerificationStatus = 'ai_extracted' | 'user_verified' | 'rejected';

export type RelationType =
  | 'topic_match'
  | 'concept_similarity'
  | 'related_topic'
  | 'apparent_divergence';

export type IngestionJobStatus =
  | 'queued'
  | 'running'
  | 'paused_quota'
  | 'paused_user'
  | 'paused_privacy'
  | 'needs_reconciliation'
  | 'completed'
  | 'failed';

export type IngestionStage =
  | 'extract'
  | 'chunk'
  | 'embed'
  | 'analyze'
  | 'link_graph'
  | 'done';

export type AiOperationType =
  | 'extract'
  | 'ocr'
  | 'classify'
  | 'summarize'
  | 'embed'
  | 'transcribe'
  | 'graph_link'
  | 'search_synthesis';

export type AiOperationStatus =
  | 'pending'
  | 'in_progress'
  | 'succeeded'
  | 'failed_terminal'
  | 'needs_reconciliation'
  | 'aborted_quota'
  | 'aborted_privacy';

export type AiAttemptStatus =
  | 'dispatched'
  | 'succeeded'
  | 'failed_pre_call'
  | 'failed_provider_4xx'
  | 'failed_provider_5xx'
  | 'rate_limited_429'
  | 'timeout_unknown_outcome'
  | 'quota_blocked';

export type QuotaReservationStatus =
  | 'reserved'
  | 'settled'
  | 'released'
  | 'expired'
  | 'uncertain_hold'
  | 'reconciled_consumed'
  | 'reconciled_released';

export type UsageCertainty =
  | 'confirmed_provider'
  | 'confirmed_count_api'
  | 'estimated_local'
  | 'unknown_timeout'
  | 'provider_rejected_unconfirmed_zero'
  | 'confirmed_zero_unbilled';

export type AuditActorType =
  | 'user_session'
  | 'system_worker'
  | 'admin_reconciliation';

export type AuditAction =
  | 'create'
  | 'update'
  | 'delete'
  | 'approve_ai'
  | 'reject_ai'
  | 'reconcile_timeout'
  | 'privacy_block'
  | 'export'
  | 'import';

export interface UserProfile {
  id: string;
  email: string;
  displayName: string;
  preferredLocale: Locale;
  preferredTheme: ThemeMode;
  createdAt: string;
}

export interface AcademicNode {
  id: string;
  ownerId: string;
  parentId: string | null;
  programRootId: string;
  levelType: AcademicLevelType;
  title: string;
  titleEn: string | null;
  description: string | null;
  sortOrder: number;
  isTemplateOrigin: boolean;
  createdAt: string;
  updatedAt: string;
  sourceCount?: number;
}

export interface SeriesRecord {
  id: string;
  ownerId: string;
  title: string;
  author: string | null;
  publisher: string | null;
  totalVolumes: number | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CollectionRecord {
  id: string;
  ownerId: string;
  parentCollectionId: string | null;
  name: string;
  description: string | null;
  createdAt: string;
}

export interface TagRecord {
  id: string;
  ownerId: string;
  name: string;
  createdAt: string;
}

export type ChunkQualityFlag =
  | 'detached_al'
  | 'repeated_chars'
  | 'glued_words'
  | 'fragmented_letters'
  | 'low_known_words'
  | 'corrupted_encoding'
  | 'reversed_direction'
  | 'too_short'
  | 'toc_like_content';

export type ChunkExtractionMethod =
  | 'text_layer'
  | 'ocr_transcribed'
  | 'page_image_ocr'
  | 'manual';

export interface OcrWordDiffItem {
  kind: 'changed' | 'added' | 'removed';
  pdfWord: string | null;
  ocrWord: string | null;
}

export interface OcrVsPdfLayerDiff {
  pdfPageIndex: number;
  pdfWordCount: number;
  ocrWordCount: number;
  diffCount: number;
  differences: OcrWordDiffItem[];
}

export interface SourceExtractionMeta {
  totalExtractedPages?: number;
  tocPagesCount?: number;
  contentPagesCount?: number;
  ocrPagesCount?: number;
  tocPageIndexes?: number[];
  ocrVsPdfLayerDiffs?: OcrVsPdfLayerDiff[];
}

export interface SourceReviewGate {
  canApprove: boolean;
  avgQualityScore: number;
  minQualityScore: number;
  lowQualityChunksCount: number;
  tocLikeChunksCount: number;
  tocPagesCount: number;
  totalPagesConsidered: number;
  tocRatio: number;
  ocrPagesCount: number;
  blockReasonsAr: string[];
  blockReasonsEn: string[];
}

export interface AiAnalysisReport {
  summary: string;
  suggestedAcademicNodeIds: string[];
  suggestedAcademicNodeNames: string[];
  suggestedTopics: Array<{
    canonicalName: string;
    definition: string;
    subAxis?: string;
    verbatimQuote: string;
    aiExplanation: string;
    stanceType: StanceType;
    chunkIndex: number;
  }>;
  suggestedGlossary: Array<{
    term: string;
    definitionText: string;
    chunkIndex: number;
  }>;
  suggestedEdges: Array<{
    fromTopicName: string;
    toTopicName: string;
    relationType: RelationType;
    rationale: string;
    confidenceScore: number;
    evidenceChunkIndexes: number[];
  }>;
  extractionMeta?: SourceExtractionMeta;
  generatedAt: string;
  modelId: string;
}

export interface SourceRecord {
  id: string;
  ownerId: string;
  seriesId: string | null;
  title: string;
  subtitle: string | null;
  author: string | null;
  editorVerifier: string | null;
  publisher: string | null;
  edition: string | null;
  publicationYear: string | null;
  language: string;
  sourceType: SourceType;
  volumeNumber: number | null;
  volumeLabel: string | null;
  totalPages: number | null;
  durationMs: number | null;
  originalFilename: string | null;
  mimeType: string | null;
  fileSizeBytes: number | null;
  sha256Hash: string | null;
  storageProvider: 'none' | 'r2' | 's3' | 'b2' | 'gcs';
  storageKey: string | null;
  externalUrl: string | null;
  privacyMode: PrivacyMode;
  processingStatus: ProcessingStatus;
  reviewStatus: ReviewStatus;
  aiReportJson: AiAnalysisReport | null;
  summary: string | null;
  createdAt: string;
  updatedAt: string;
  academicNodeIds?: string[];
  collectionIds?: string[];
  tagIds?: string[];
  chunkCount?: number;
}

export interface SourceTocEntry {
  id: string;
  ownerId: string;
  sourceId: string;
  parentTocId: string | null;
  headingLevel: number;
  title: string;
  volumeNumber: number | null;
  pageNumberStart: number | null;
  pageNumberEnd: number | null;
  pdfPageIndex: number | null;
  startTimeMs: number | null;
  endTimeMs: number | null;
  sortOrder: number;
}

export interface SourceChunk {
  id: string;
  ownerId: string;
  sourceId: string;
  tocEntryId: string | null;
  chunkIndex: number;
  volumeNumber: number | null;
  volumeLabel: string | null;
  partTitle: string | null;
  chapterTitle: string | null;
  sectionTitle: string | null;
  pageNumberStart: number | null;
  pageNumberEnd: number | null;
  pdfPageIndex: number | null;
  paragraphIndex: number | null;
  charOffsetStart: number | null;
  charOffsetEnd: number | null;
  startTimeMs: number | null;
  endTimeMs: number | null;
  locatorDisplay: string;
  originalText: string;
  normalizedText: string;
  tokenCount: number | null;
  qualityScore: number;
  qualityFlags: ChunkQualityFlag[];
  extractionMethod: ChunkExtractionMethod;
  createdAt: string;
}

export interface TopicRecord {
  id: string;
  ownerId: string;
  parentTopicId: string | null;
  canonicalName: string;
  slug: string;
  definition: string | null;
  groundedSummary: string | null;
  agreementsSummary: string | null;
  differencesSummary: string | null;
  createdAt: string;
  updatedAt: string;
  mentionCount?: number;
  sourceCount?: number;
}

export interface TopicSourceMention {
  id: string;
  ownerId: string;
  topicId: string;
  sourceId: string;
  chunkId: string;
  subAxis: string | null;
  verbatimQuote: string;
  aiExplanation: string | null;
  stanceType: StanceType;
  volumeNumber: number | null;
  pageNumberStart: number | null;
  pageNumberEnd: number | null;
  pdfPageIndex: number | null;
  startTimeMs: number | null;
  endTimeMs: number | null;
  locatorDisplay: string;
  verificationStatus: VerificationStatus;
  createdAt: string;
  sourceTitle?: string;
  sourceAuthor?: string | null;
  sourceType?: SourceType;
}

export interface TopicEdgeEvidence {
  ownerId: string;
  edgeId: string;
  sourceId: string;
  chunkId: string;
  createdAt: string;
  sourceTitle?: string;
  locatorDisplay?: string;
  originalText?: string;
}

export interface TopicEdge {
  id: string;
  ownerId: string;
  fromTopicId: string;
  toTopicId: string;
  relationType: RelationType;
  directionality: 'undirected' | 'directed';
  confidenceScore: number | null;
  rationale: string;
  isUserVerified: boolean;
  createdAt: string;
  fromTopicName?: string;
  toTopicName?: string;
  evidence?: TopicEdgeEvidence[];
}

export interface ConceptGlossaryItem {
  id: string;
  ownerId: string;
  term: string;
  definitionText: string;
  sourceId: string;
  chunkId: string | null;
  topicId: string | null;
  locatorDisplay: string | null;
  createdAt: string;
  sourceTitle?: string;
  topicName?: string | null;
}

export interface IngestionJob {
  id: string;
  ownerId: string;
  batchId: string | null;
  sourceId: string;
  status: IngestionJobStatus;
  currentStage: IngestionStage;
  progressPct: number;
  stageCursorJson: Record<string, unknown>;
  claimedByWorkerId: string | null;
  leaseToken: string | null;
  leaseExpiresAt: string | null;
  lastHeartbeatAt: string | null;
  nextRunAt: string;
  retryCount: number;
  recoveryCount: number;
  errorMessage: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
  sourceTitle?: string;
  sourceType?: SourceType;
  privacyMode?: PrivacyMode;
}

export interface AiUsageQuota {
  id: string;
  ownerId: string;
  quotaProfile: string;
  dailyRequestLimit: number;
  monthlyRequestLimit: number;
  dailyTokenLimit: number;
  monthlyTokenLimit: number;
  monthlyEstimatedCostCapUsd: number;
  warnThresholdPct: number;
  enforcementPolicy: 'warn_only' | 'hard_block';
  isSuspended: boolean;
  updatedAt: string;
}

export interface UserAiProviderSettings {
  id: string;
  ownerId: string;
  preferredProvider: 'gemini';
  keySourceMode: 'platform';
  allowCloudAi: boolean;
  updatedAt: string;
}

export interface AiOperationRecord {
  id: string;
  ownerId: string;
  logicalKey: string;
  operationType: AiOperationType;
  sourceId: string | null;
  jobId: string | null;
  status: AiOperationStatus;
  maxAttempts: number;
  createdAt: string;
  updatedAt: string;
}

export interface AiQuotaReservation {
  id: string;
  ownerId: string;
  operationId: string;
  attemptId: string;
  quotaDayUtc: string;
  quotaMonthUtc: string;
  reservedRequests: number;
  reservedTokens: number;
  reservedEstimatedCostUsd: number;
  status: QuotaReservationStatus;
  expiresAt: string | null;
  createdAt: string;
  settledAt: string | null;
  reconciledBy: string | null;
  reconciliationNote: string | null;
}

export interface AiUsageLog {
  id: string;
  ownerId: string;
  operationId: string;
  attemptId: string;
  provider: string;
  modelId: string;
  modelVersion: string;
  operationType: AiOperationType;
  keySource: 'platform';
  usageCertainty: UsageCertainty;
  inputTokensTotal: number | null;
  outputTokensTotal: number | null;
  totalTokensBilledBasis: number | null;
  unconfirmedReservedTokens: number | null;
  inputTextTokens: number | null;
  inputAudioTokens: number | null;
  inputImageTokens: number | null;
  inputVideoTokens: number | null;
  cachedInputTokens: number | null;
  outputCandidatesTokens: number | null;
  thinkingTokens: number | null;
  serviceTierAtCall: 'free_tier' | 'standard' | 'batch';
  estimatedCostUsd: number | null;
  referencePaidCostUsd: number | null;
  status: string;
  executedAt: string;
}

export interface AuditLogRecord {
  id: string;
  ownerId: string;
  actorType: AuditActorType;
  entityType: string;
  entityId: string;
  action: AuditAction;
  diffJson: Record<string, unknown>;
  createdAt: string;
}

export interface SearchHit {
  chunkId: string;
  sourceId: string;
  sourceTitle: string;
  sourceAuthor: string | null;
  sourceType: SourceType;
  locatorDisplay: string;
  volumeNumber: number | null;
  pageNumberStart: number | null;
  pageNumberEnd: number | null;
  pdfPageIndex: number | null;
  startTimeMs: number | null;
  endTimeMs: number | null;
  originalText: string;
  matchedBy: 'hybrid' | 'lexical' | 'semantic';
  rrfScore: number;
  lexicalScore: number;
  semanticScore: number;
  relatedTopics: Array<{ id: string; canonicalName: string }>;
}

export interface SearchThematicGroup {
  themeKey: string;
  themeTitle: string;
  topicId: string | null;
  hits: SearchHit[];
}

export interface SearchResponsePayload {
  query: string;
  normalizedQuery: string;
  searchMode: 'hybrid' | 'lexical_only';
  activeEmbeddingProfile: {
    modelId: string;
    dimensions: number;
    status: string;
  };
  totalHits: number;
  hits: SearchHit[];
  thematicGroups: SearchThematicGroup[];
}

export interface UsageDashboardPayload {
  quota: AiUsageQuota;
  providerSettings: UserAiProviderSettings;
  windowUtc: {
    day: string;
    month: string;
    dailyRequestsUsed: number;
    monthlyRequestsUsed: number;
    dailyTokensUsed: number;
    monthlyTokensUsed: number;
    monthlyEstimatedCostUsd: number;
    monthlyReferencePaidCostUsd: number;
    activeReservedTokens: number;
    uncertainHoldCount: number;
  };
  uncertainOperations: Array<{
    operation: AiOperationRecord;
    reservation: AiQuotaReservation;
  }>;
  breakdownByOperation: Array<{
    operationType: string;
    requests: number;
    totalTokens: number;
    referencePaidCostUsd: number;
  }>;
  breakdownByModel: Array<{
    modelId: string;
    requests: number;
    totalTokens: number;
    referencePaidCostUsd: number;
  }>;
  recentLogs: AiUsageLog[];
  engineInfo: {
    databaseEngine: 'postgresql_16_pgvector' | 'local_preview_engine';
    objectStorageProvider: 'none' | 'r2';
    geminiConfigured: boolean;
  };
}

export interface DeletionImpactPreview {
  sourceId: string;
  sourceTitle: string;
  orphanedEdges: Array<{
    edgeId: string;
    fromTopicId: string;
    fromTopicName: string;
    toTopicId: string;
    toTopicName: string;
    relationType: RelationType;
    rationale: string;
  }>;
}
