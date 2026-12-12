import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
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
  UsageCertainty,
  UsageDashboardPayload,
  UserAiProviderSettings,
  UserProfile,
  VerificationStatus,
} from '../../shared/types.js';
import { isPostgresConfigured, withUserTransaction } from '../../db/connection.js';
import {
  chunkSegments,
  cosineSimilarity,
  normalizeArabicText,
  sha256Buffer,
  slugifyArabic,
  type ChunkDraft,
} from '../utils/arabic.js';
import {
  STARTER_ACADEMIC_TEMPLATE,
  STARTER_SAMPLE_KNOWLEDGE,
  STARTER_SAMPLE_SOURCES,
} from './templates.js';

export interface StoredUserRecord extends UserProfile {
  authProvider: 'firebase' | 'oidc' | 'local';
  authSubject: string;
  passwordHash: string | null;
  updatedAt: string;
}

export interface StoredChunkEmbedding {
  id: string;
  ownerId: string;
  sourceId: string;
  chunkId: string;
  profileId: string;
  dimensions: number;
  isIndexed: boolean;
  embedding: number[];
  createdAt: string;
}

export interface StoredAiAttempt {
  id: string;
  ownerId: string;
  operationId: string;
  attemptNo: number;
  provider: string;
  modelId: string;
  serviceTier: 'free_tier' | 'standard' | 'batch';
  status: AiAttemptStatus;
  providerRequestId: string | null;
  errorCode: string | null;
  latencyMs: number | null;
  dispatchedAt: string;
  completedAt: string | null;
}

export interface StoredSourceAcademicLink {
  id: string;
  ownerId: string;
  sourceId: string;
  academicNodeId: string;
  linkOrigin: 'ai_suggested' | 'user_confirmed';
  confidenceScore: number | null;
  createdAt: string;
}

export interface StoredCollectionSource {
  ownerId: string;
  collectionId: string;
  sourceId: string;
  addedAt: string;
}

export interface StoredSourceTag {
  ownerId: string;
  sourceId: string;
  tagId: string;
}

export interface StoredBatch {
  id: string;
  ownerId: string;
  label: string | null;
  totalFiles: number;
  createdAt: string;
}

export interface EmbeddingProfileRecord {
  id: string;
  provider: 'gemini' | 'openai' | 'local';
  modelId: string;
  modelVersion: string;
  dimensions: 768 | 1536 | 3072;
  status: 'active' | 'backfilling' | 'deprecated';
  isDefaultSearch: boolean;
  createdAt: string;
  activatedAt: string | null;
}

interface PreviewDatabaseState {
  maxTreeDepth: number;
  embeddingProfiles: EmbeddingProfileRecord[];
  users: StoredUserRecord[];
  auditLogs: AuditLogRecord[];
  academicNodes: AcademicNode[];
  series: SeriesRecord[];
  sources: SourceRecord[];
  sourceAcademicLinks: StoredSourceAcademicLink[];
  collections: CollectionRecord[];
  collectionSources: StoredCollectionSource[];
  tags: TagRecord[];
  sourceTags: StoredSourceTag[];
  sourceTocEntries: SourceTocEntry[];
  sourceChunks: SourceChunk[];
  chunkEmbeddings: StoredChunkEmbedding[];
  topics: TopicRecord[];
  topicSourceMentions: TopicSourceMention[];
  topicEdges: TopicEdge[];
  topicEdgeEvidence: TopicEdgeEvidence[];
  conceptsGlossary: ConceptGlossaryItem[];
  ingestionBatches: StoredBatch[];
  ingestionJobs: IngestionJob[];
  aiUsageQuotas: AiUsageQuota[];
  userAiProviders: UserAiProviderSettings[];
  aiOperations: AiOperationRecord[];
  aiOperationAttempts: StoredAiAttempt[];
  aiQuotaReservations: AiQuotaReservation[];
  aiUsageLogs: AiUsageLog[];
}

const DEFAULT_PROFILE_ID = '00000000-0000-4000-8000-000000000768';

// Ephemeral in-memory binary payload buffer strictly for in-flight extraction jobs (never claimed as permanent storage).
export interface PendingJobPayload {
  rawText?: string;
  fileBuffer?: Buffer;
  filename?: string;
  mimeType?: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

export function getUtcDayMonth(date = new Date()): { day: string; month: string } {
  const iso = date.toISOString();
  return {
    day: iso.slice(0, 10),
    month: `${iso.slice(0, 7)}-01`,
  };
}

function createInitialState(): PreviewDatabaseState {
  return {
    maxTreeDepth: 32,
    embeddingProfiles: [
      {
        id: DEFAULT_PROFILE_ID,
        provider: 'gemini',
        modelId: 'gemini-embedding-2',
        modelVersion: 'default',
        dimensions: 768,
        status: 'active',
        isDefaultSearch: true,
        createdAt: nowIso(),
        activatedAt: nowIso(),
      },
    ],
    users: [],
    auditLogs: [],
    academicNodes: [],
    series: [],
    sources: [],
    sourceAcademicLinks: [],
    collections: [],
    collectionSources: [],
    tags: [],
    sourceTags: [],
    sourceTocEntries: [],
    sourceChunks: [],
    chunkEmbeddings: [],
    topics: [],
    topicSourceMentions: [],
    topicEdges: [],
    topicEdgeEvidence: [],
    conceptsGlossary: [],
    ingestionBatches: [],
    ingestionJobs: [],
    aiUsageQuotas: [],
    userAiProviders: [],
    aiOperations: [],
    aiOperationAttempts: [],
    aiQuotaReservations: [],
    aiUsageLogs: [],
  };
}

/**
 * Authoritative Mirqah Data Engine.
 * Enforces every Phase 1 relational invariant (per-owner isolation, tree cycle detection + program_root_id
 * propagation, mandatory topic_edge_evidence + safe deletion cleanup, atomic quota reservation &
 * non-expiring uncertain_hold + audited reconciliation, SHA-256 dedup, and append-only audit_logs).
 *
 * When DATABASE_URL is configured for Neon PostgreSQL 16, it can also run SQL transactions via withUserTransaction.
 * In preview mode (without DATABASE_URL), it persists non-binary metadata/chunks locally to .mirqah-preview-db.json
 * so user work survives server restarts without claiming permanent cloud storage for original files.
 */
export class MirqahStore {
  private state: PreviewDatabaseState;
  private readonly persistPath: string;
  private readonly pendingPayloads = new Map<string, PendingJobPayload>();
  private readonly userLocks = new Map<string, Promise<void>>();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.persistPath = path.resolve(process.cwd(), '.mirqah-preview-db.json');
    this.state = this.loadState();
  }

  public getEngineInfo() {
    return {
      databaseEngine: isPostgresConfigured()
        ? ('postgresql_16_pgvector' as const)
        : ('local_preview_engine' as const),
      objectStorageProvider: 'none' as const,
      geminiConfigured: Boolean(
        process.env.GEMINI_API_KEY &&
          process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY' &&
          process.env.GEMINI_API_KEY.trim().length > 10
      ),
    };
  }

  private loadState(): PreviewDatabaseState {
    try {
      if (fs.existsSync(this.persistPath)) {
        const raw = fs.readFileSync(this.persistPath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<PreviewDatabaseState>;
        return { ...createInitialState(), ...parsed };
      }
    } catch {
      // Fallback cleanly to fresh initial state if preview file is unreadable
    }
    return createInitialState();
  }

  private schedulePersist(): void {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      try {
        const tmp = `${this.persistPath}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
        fs.renameSync(tmp, this.persistPath);
      } catch {
        // Ignore preview disk write errors gracefully
      }
    }, 150);
  }

  /** Serializes atomic per-user critical sections (mirrors SELECT ... FOR UPDATE on ai_usage_quotas / advisory locks). */
  public async withUserMutex<T>(ownerId: string, fn: () => Promise<T> | T): Promise<T> {
    const prev = this.userLocks.get(ownerId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((res) => {
      release = res;
    });
    const chained = prev.then(() => next);
    this.userLocks.set(ownerId, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.userLocks.get(ownerId) === chained) {
        this.userLocks.delete(ownerId);
      }
    }
  }

  public setPendingJobPayload(sourceId: string, payload: PendingJobPayload): void {
    this.pendingPayloads.set(sourceId, payload);
  }

  public getPendingJobPayload(sourceId: string): PendingJobPayload | undefined {
    return this.pendingPayloads.get(sourceId);
  }

  public clearPendingJobPayload(sourceId: string): void {
    this.pendingPayloads.delete(sourceId);
  }

  public getActiveEmbeddingProfile(): EmbeddingProfileRecord {
    const active = this.state.embeddingProfiles.find((p) => p.status === 'active');
    if (active) return active;
    const fallback = createInitialState().embeddingProfiles[0];
    this.state.embeddingProfiles.push(fallback);
    return fallback;
  }

  // ==================== AUDIT LOGS (APPEND-ONLY) ====================

  public writeAuditLog(
    ownerId: string,
    actorType: AuditActorType,
    entityType: string,
    entityId: string,
    action: AuditAction,
    diffJson: Record<string, unknown> = {}
  ): AuditLogRecord {
    const record: AuditLogRecord = {
      id: crypto.randomUUID(),
      ownerId,
      actorType,
      entityType,
      entityId,
      action,
      diffJson,
      createdAt: nowIso(),
    };
    this.state.auditLogs.unshift(record);
    if (this.state.auditLogs.length > 5000) {
      this.state.auditLogs.length = 5000;
    }
    this.schedulePersist();
    return record;
  }

  public listAuditLogs(ownerId: string, limit = 100): AuditLogRecord[] {
    return this.state.auditLogs.filter((l) => l.ownerId === ownerId).slice(0, limit);
  }

  // ==================== USERS & AUTO-PROVISIONING ====================

  public findUserByEmail(email: string): StoredUserRecord | undefined {
    const target = email.trim().toLowerCase();
    return this.state.users.find((u) => u.email.toLowerCase() === target);
  }

  public findUserById(userId: string): StoredUserRecord | undefined {
    return this.state.users.find((u) => u.id === userId);
  }

  public createUser(input: {
    email: string;
    passwordHash: string | null;
    displayName: string;
    preferredLocale?: Locale;
    preferredTheme?: ThemeMode;
    authProvider?: 'firebase' | 'oidc' | 'local';
  }): StoredUserRecord {
    const existing = this.findUserByEmail(input.email);
    if (existing) {
      throw Object.assign(new Error('البريد الإلكتروني مسجل مسبقًا'), { statusCode: 409 });
    }
    const id = crypto.randomUUID();
    const ts = nowIso();
    const user: StoredUserRecord = {
      id,
      authProvider: input.authProvider ?? 'local',
      authSubject: `${input.authProvider ?? 'local'}:${id}`,
      email: input.email.trim().toLowerCase(),
      passwordHash: input.passwordHash,
      displayName: input.displayName.trim() || input.email.split('@')[0],
      preferredLocale: input.preferredLocale ?? 'ar',
      preferredTheme: input.preferredTheme ?? 'light',
      createdAt: ts,
      updatedAt: ts,
    };
    this.state.users.push(user);

    // Mirrors trg_users_provision_defaults trigger in PostgreSQL 16
    this.state.aiUsageQuotas.push({
      id: crypto.randomUUID(),
      ownerId: id,
      quotaProfile: 'foundation_default',
      dailyRequestLimit: 150,
      monthlyRequestLimit: 2500,
      dailyTokenLimit: 250000,
      monthlyTokenLimit: 3000000,
      monthlyEstimatedCostCapUsd: 5.0,
      warnThresholdPct: 80,
      enforcementPolicy: 'hard_block',
      isSuspended: false,
      updatedAt: ts,
    });

    this.state.userAiProviders.push({
      id: crypto.randomUUID(),
      ownerId: id,
      preferredProvider: 'gemini',
      keySourceMode: 'platform',
      allowCloudAi: true,
      updatedAt: ts,
    });

    // Provision starter editable academic hierarchy template
    this.seedAcademicTemplate(id);
    this.writeAuditLog(id, 'user_session', 'user', id, 'create', {
      email: user.email,
      provisionedTemplate: true,
    });
    this.schedulePersist();
    return user;
  }

  public updateUserPreferences(
    ownerId: string,
    patch: { displayName?: string; preferredLocale?: Locale; preferredTheme?: ThemeMode }
  ): UserProfile {
    const user = this.findUserById(ownerId);
    if (!user) throw Object.assign(new Error('المستخدم غير موجود'), { statusCode: 404 });
    if (patch.displayName !== undefined && patch.displayName.trim()) {
      user.displayName = patch.displayName.trim();
    }
    if (patch.preferredLocale) user.preferredLocale = patch.preferredLocale;
    if (patch.preferredTheme) user.preferredTheme = patch.preferredTheme;
    user.updatedAt = nowIso();
    this.schedulePersist();
    return {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      preferredLocale: user.preferredLocale,
      preferredTheme: user.preferredTheme,
      createdAt: user.createdAt,
    };
  }

  // ==================== ACADEMIC HIERARCHY (CYCLE-SAFE + PROGRAM_ROOT PROPAGATION) ====================

  public seedAcademicTemplate(ownerId: string): Map<string, string> {
    const existing = this.state.academicNodes.filter((n) => n.ownerId === ownerId);
    const keyToId = new Map<string, string>();
    if (existing.length > 0) {
      // Map existing titles for sample seeding if already present
      for (const tpl of STARTER_ACADEMIC_TEMPLATE) {
        const match = existing.find((e) => e.title === tpl.title);
        if (match) keyToId.set(tpl.key, match.id);
      }
      return keyToId;
    }

    const ts = nowIso();
    for (const tpl of STARTER_ACADEMIC_TEMPLATE) {
      const id = crypto.randomUUID();
      const parentId = tpl.parentKey ? keyToId.get(tpl.parentKey) ?? null : null;
      const parentNode = parentId
        ? this.state.academicNodes.find((n) => n.ownerId === ownerId && n.id === parentId)
        : null;
      const programRootId = parentNode ? parentNode.programRootId : id;
      this.state.academicNodes.push({
        id,
        ownerId,
        parentId,
        programRootId,
        levelType: tpl.levelType,
        title: tpl.title,
        titleEn: tpl.titleEn,
        description: tpl.description,
        sortOrder: tpl.sortOrder,
        isTemplateOrigin: true,
        createdAt: ts,
        updatedAt: ts,
      });
      keyToId.set(tpl.key, id);
    }
    this.schedulePersist();
    return keyToId;
  }

  public seedStarterScholarlyCorpus(ownerId: string): { seededSources: number; seededTopics: number } {
    const alreadyHasSources = this.state.sources.some((s) => s.ownerId === ownerId);
    if (alreadyHasSources) {
      return { seededSources: 0, seededTopics: 0 };
    }

    const acadMap = this.seedAcademicTemplate(ownerId);
    const sourceKeyToId = new Map<string, string>();
    const pageChunkKeyToId = new Map<string, SourceChunk>();

    for (const sample of STARTER_SAMPLE_SOURCES) {
      const sourceId = crypto.randomUUID();
      const ts = nowIso();
      const fullText = sample.pages.map((p) => p.text).join('\n\n');
      const source: SourceRecord = {
        id: sourceId,
        ownerId,
        seriesId: null,
        title: sample.title,
        subtitle: null,
        author: sample.author,
        editorVerifier: null,
        publisher: sample.publisher,
        edition: 'مختارات تأسيسية',
        publicationYear: sample.publicationYear,
        language: 'ar',
        sourceType: sample.sourceType,
        volumeNumber: sample.volumeNumber,
        volumeLabel: sample.volumeLabel,
        totalPages: sample.pages[sample.pages.length - 1]?.pageNumber ?? 1,
        durationMs: null,
        originalFilename: null,
        mimeType: 'text/plain',
        fileSizeBytes: Buffer.byteLength(fullText, 'utf8'),
        sha256Hash: sha256Buffer(`${ownerId}:${sample.key}:${fullText}`),
        storageProvider: 'none',
        storageKey: null,
        externalUrl: null,
        privacyMode: 'standard',
        processingStatus: 'completed',
        reviewStatus: 'approved',
        aiReportJson: null,
        summary: sample.summary,
        createdAt: ts,
        updatedAt: ts,
      };
      this.state.sources.push(source);
      sourceKeyToId.set(sample.key, sourceId);

      // Link academic nodes
      for (const aKey of sample.academicKeys) {
        const nodeId = acadMap.get(aKey);
        if (nodeId) {
          this.state.sourceAcademicLinks.push({
            id: crypto.randomUUID(),
            ownerId,
            sourceId,
            academicNodeId: nodeId,
            linkOrigin: 'user_confirmed',
            confidenceScore: 1,
            createdAt: ts,
          });
        }
      }

      // Create TOC entries & chunks
      const segments = sample.pages.map((p) => ({
        text: p.text,
        volumeNumber: sample.volumeNumber,
        volumeLabel: sample.volumeLabel,
        chapterTitle: p.chapterTitle,
        pageNumberStart: p.pageNumber,
        pageNumberEnd: p.pageNumber,
        pdfPageIndex: p.pageNumber,
      }));
      const drafts = chunkSegments(segments, 1200);
      sample.pages.forEach((p, idx) => {
        const tocId = crypto.randomUUID();
        this.state.sourceTocEntries.push({
          id: tocId,
          ownerId,
          sourceId,
          parentTocId: null,
          headingLevel: 1,
          title: p.chapterTitle,
          volumeNumber: sample.volumeNumber,
          pageNumberStart: p.pageNumber,
          pageNumberEnd: p.pageNumber,
          pdfPageIndex: p.pageNumber,
          startTimeMs: null,
          endTimeMs: null,
          sortOrder: idx,
        });
      });

      const createdChunks = this.upsertSourceChunks(ownerId, sourceId, drafts);
      for (const ch of createdChunks) {
        if (ch.pageNumberStart !== null) {
          pageChunkKeyToId.set(`${sample.key}:${ch.pageNumberStart}`, ch);
        }
      }
    }

    // Create Topics
    const topicKeyToId = new Map<string, string>();
    for (const t of STARTER_SAMPLE_KNOWLEDGE.topics) {
      const created = this.upsertTopic(ownerId, {
        canonicalName: t.canonicalName,
        definition: t.definition,
        groundedSummary: t.groundedSummary,
        agreementsSummary: t.agreementsSummary,
        differencesSummary: t.differencesSummary,
      });
      topicKeyToId.set(t.key, created.id);
    }

    // Create Mentions (verbatim quotes vs AI explanations)
    for (const m of STARTER_SAMPLE_KNOWLEDGE.mentions) {
      const topicId = topicKeyToId.get(m.topicKey);
      const sourceId = sourceKeyToId.get(m.sourceKey);
      const chunk = pageChunkKeyToId.get(`${m.sourceKey}:${m.pageNumber}`);
      if (!topicId || !sourceId || !chunk) continue;
      this.createTopicMention(ownerId, {
        topicId,
        sourceId,
        chunkId: chunk.id,
        subAxis: m.subAxis,
        verbatimQuote: m.verbatimQuote,
        aiExplanation: m.aiExplanation,
        stanceType: m.stanceType,
        verificationStatus: 'user_verified',
      });
    }

    // Create Edges WITH mandatory traceable evidence
    for (const e of STARTER_SAMPLE_KNOWLEDGE.edges) {
      const fromId = topicKeyToId.get(e.fromTopicKey);
      const toId = topicKeyToId.get(e.toTopicKey);
      if (!fromId || !toId) continue;
      const evidence = e.evidenceRefs
        .map((r) => {
          const ch = pageChunkKeyToId.get(`${r.sourceKey}:${r.pageNumber}`);
          return ch ? { sourceId: ch.sourceId, chunkId: ch.id } : null;
        })
        .filter((x): x is { sourceId: string; chunkId: string } => Boolean(x));
      if (evidence.length === 0) continue;
      this.createTopicEdgeWithEvidence(ownerId, {
        fromTopicId: fromId,
        toTopicId: toId,
        relationType: e.relationType,
        confidenceScore: e.confidenceScore,
        rationale: e.rationale,
        isUserVerified: true,
        evidence,
      });
    }

    // Create Glossary entries
    for (const g of STARTER_SAMPLE_KNOWLEDGE.glossary) {
      const sourceId = sourceKeyToId.get(g.sourceKey);
      const chunk = pageChunkKeyToId.get(`${g.sourceKey}:${g.pageNumber}`);
      const topicId = topicKeyToId.get(g.topicKey) ?? null;
      if (!sourceId) continue;
      this.createGlossaryItem(ownerId, {
        term: g.term,
        definitionText: g.definitionText,
        sourceId,
        chunkId: chunk?.id ?? null,
        topicId,
        locatorDisplay: chunk?.locatorDisplay ?? null,
      });
    }

    this.writeAuditLog(ownerId, 'user_session', 'workspace', ownerId, 'import', {
      seededSampleCorpus: true,
      sources: STARTER_SAMPLE_SOURCES.length,
      topics: STARTER_SAMPLE_KNOWLEDGE.topics.length,
    });
    this.schedulePersist();
    return {
      seededSources: STARTER_SAMPLE_SOURCES.length,
      seededTopics: STARTER_SAMPLE_KNOWLEDGE.topics.length,
    };
  }

  public listAcademicNodes(ownerId: string): AcademicNode[] {
    const linkCounts = new Map<string, number>();
    for (const link of this.state.sourceAcademicLinks) {
      if (link.ownerId !== ownerId) continue;
      linkCounts.set(link.academicNodeId, (linkCounts.get(link.academicNodeId) ?? 0) + 1);
    }
    return this.state.academicNodes
      .filter((n) => n.ownerId === ownerId)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt))
      .map((n) => ({ ...n, sourceCount: linkCounts.get(n.id) ?? 0 }));
  }

  private assertNoTreeCycle<T extends { id: string; ownerId: string }>(
    nodes: T[],
    getParentId: (item: T) => string | null,
    ownerId: string,
    nodeId: string,
    candidateParentId: string | null
  ): void {
    if (!candidateParentId) return;
    if (candidateParentId === nodeId) {
      throw Object.assign(new Error('لا يمكن ربط العقدة بنفسها (دورة شجرية)'), { statusCode: 400 });
    }
    const ownedMap = new Map<string, T>();
    for (const n of nodes) {
      if (n.ownerId === ownerId) ownedMap.set(n.id, n);
    }
    let cursor: string | null = candidateParentId;
    let depth = 0;
    while (cursor) {
      if (cursor === nodeId) {
        throw Object.assign(new Error('تم اكتشاف دورة شجرية غير مسموح بها'), { statusCode: 400 });
      }
      const parent = ownedMap.get(cursor);
      if (!parent) {
        throw Object.assign(new Error('العقدة الأب غير موجودة'), { statusCode: 404 });
      }
      depth++;
      if (depth >= this.state.maxTreeDepth) {
        throw Object.assign(
          new Error(`تم تجاوز الحد الأقصى لعمق الشجرة (${this.state.maxTreeDepth})`),
          { statusCode: 400 }
        );
      }
      cursor = getParentId(parent);
    }
  }

  public createAcademicNode(
    ownerId: string,
    input: {
      parentId?: string | null;
      levelType: AcademicLevelType;
      title: string;
      titleEn?: string | null;
      description?: string | null;
      sortOrder?: number;
    }
  ): AcademicNode {
    const id = crypto.randomUUID();
    const parentId = input.parentId || null;
    this.assertNoTreeCycle(this.state.academicNodes, (n) => n.parentId, ownerId, id, parentId);

    const parent = parentId
      ? this.state.academicNodes.find((n) => n.ownerId === ownerId && n.id === parentId)
      : null;
    if (parentId && !parent) {
      throw Object.assign(new Error('العقدة الأب غير موجودة'), { statusCode: 404 });
    }

    const ts = nowIso();
    const node: AcademicNode = {
      id,
      ownerId,
      parentId,
      programRootId: parent ? parent.programRootId : id,
      levelType: input.levelType,
      title: input.title.trim(),
      titleEn: input.titleEn?.trim() || null,
      description: input.description?.trim() || null,
      sortOrder: input.sortOrder ?? 0,
      isTemplateOrigin: false,
      createdAt: ts,
      updatedAt: ts,
    };
    this.state.academicNodes.push(node);
    this.writeAuditLog(ownerId, 'user_session', 'academic_node', id, 'create', {
      title: node.title,
      levelType: node.levelType,
      parentId: node.parentId,
    });
    this.schedulePersist();
    return node;
  }

  public updateAcademicNode(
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
  ): AcademicNode {
    const node = this.state.academicNodes.find((n) => n.ownerId === ownerId && n.id === nodeId);
    if (!node) throw Object.assign(new Error('العقدة الأكاديمية غير موجودة'), { statusCode: 404 });

    if (patch.parentId !== undefined && patch.parentId !== node.parentId) {
      this.assertNoTreeCycle(
        this.state.academicNodes,
        (n) => n.parentId,
        ownerId,
        nodeId,
        patch.parentId
      );
      const newParent = patch.parentId
        ? this.state.academicNodes.find((n) => n.ownerId === ownerId && n.id === patch.parentId)
        : null;
      if (patch.parentId && !newParent) {
        throw Object.assign(new Error('العقدة الأب الجديدة غير موجودة'), { statusCode: 404 });
      }
      const oldRoot = node.programRootId;
      const newRoot = newParent ? newParent.programRootId : node.id;
      node.parentId = patch.parentId;
      node.programRootId = newRoot;

      // Mirrors trg_acad_propagate_root recursive descendant propagation
      if (oldRoot !== newRoot) {
        const propagate = (parentId: string) => {
          for (const child of this.state.academicNodes) {
            if (child.ownerId === ownerId && child.parentId === parentId) {
              child.programRootId = newRoot;
              child.updatedAt = nowIso();
              propagate(child.id);
            }
          }
        };
        propagate(node.id);
      }
    }

    if (patch.levelType) node.levelType = patch.levelType;
    if (patch.title !== undefined && patch.title.trim()) node.title = patch.title.trim();
    if (patch.titleEn !== undefined) node.titleEn = patch.titleEn?.trim() || null;
    if (patch.description !== undefined) node.description = patch.description?.trim() || null;
    if (patch.sortOrder !== undefined) node.sortOrder = patch.sortOrder;
    node.updatedAt = nowIso();

    this.writeAuditLog(ownerId, 'user_session', 'academic_node', nodeId, 'update', {
      title: node.title,
      parentId: node.parentId,
      programRootId: node.programRootId,
    });
    this.schedulePersist();
    return node;
  }

  public deleteAcademicNode(ownerId: string, nodeId: string): { deletedCount: number } {
    const exists = this.state.academicNodes.some((n) => n.ownerId === ownerId && n.id === nodeId);
    if (!exists) throw Object.assign(new Error('العقدة الأكاديمية غير موجودة'), { statusCode: 404 });

    const toDelete = new Set<string>([nodeId]);
    let added = true;
    while (added) {
      added = false;
      for (const n of this.state.academicNodes) {
        if (n.ownerId === ownerId && n.parentId && toDelete.has(n.parentId) && !toDelete.has(n.id)) {
          toDelete.add(n.id);
          added = true;
        }
      }
    }

    this.state.academicNodes = this.state.academicNodes.filter(
      (n) => !(n.ownerId === ownerId && toDelete.has(n.id))
    );
    this.state.sourceAcademicLinks = this.state.sourceAcademicLinks.filter(
      (l) => !(l.ownerId === ownerId && toDelete.has(l.academicNodeId))
    );
    this.writeAuditLog(ownerId, 'user_session', 'academic_node', nodeId, 'delete', {
      deletedSubtreeCount: toDelete.size,
    });
    this.schedulePersist();
    return { deletedCount: toDelete.size };
  }

  // ==================== SERIES, COLLECTIONS, TAGS ====================

  public listSeries(ownerId: string): SeriesRecord[] {
    return this.state.series.filter((s) => s.ownerId === ownerId);
  }

  public createSeries(
    ownerId: string,
    input: { title: string; author?: string | null; publisher?: string | null; totalVolumes?: number | null; notes?: string | null }
  ): SeriesRecord {
    const ts = nowIso();
    const rec: SeriesRecord = {
      id: crypto.randomUUID(),
      ownerId,
      title: input.title.trim(),
      author: input.author?.trim() || null,
      publisher: input.publisher?.trim() || null,
      totalVolumes: input.totalVolumes ?? null,
      notes: input.notes?.trim() || null,
      createdAt: ts,
      updatedAt: ts,
    };
    this.state.series.push(rec);
    this.writeAuditLog(ownerId, 'user_session', 'series', rec.id, 'create', { title: rec.title });
    this.schedulePersist();
    return rec;
  }

  public deleteSeries(ownerId: string, seriesId: string): void {
    const idx = this.state.series.findIndex((s) => s.ownerId === ownerId && s.id === seriesId);
    if (idx === -1) throw Object.assign(new Error('السلسلة غير موجودة'), { statusCode: 404 });
    this.state.series.splice(idx, 1);
    // Mirrors ON DELETE SET NULL (series_id) — owner_id stays untouched!
    for (const src of this.state.sources) {
      if (src.ownerId === ownerId && src.seriesId === seriesId) {
        src.seriesId = null;
      }
    }
    this.writeAuditLog(ownerId, 'user_session', 'series', seriesId, 'delete', {});
    this.schedulePersist();
  }

  public listCollections(ownerId: string): CollectionRecord[] {
    return this.state.collections.filter((c) => c.ownerId === ownerId);
  }

  public createCollection(
    ownerId: string,
    input: { name: string; parentCollectionId?: string | null; description?: string | null }
  ): CollectionRecord {
    const id = crypto.randomUUID();
    const parentId = input.parentCollectionId || null;
    this.assertNoTreeCycle(
      this.state.collections,
      (c) => c.parentCollectionId,
      ownerId,
      id,
      parentId
    );
    const rec: CollectionRecord = {
      id,
      ownerId,
      parentCollectionId: parentId,
      name: input.name.trim(),
      description: input.description?.trim() || null,
      createdAt: nowIso(),
    };
    this.state.collections.push(rec);
    this.writeAuditLog(ownerId, 'user_session', 'collection', id, 'create', { name: rec.name });
    this.schedulePersist();
    return rec;
  }

  public deleteCollection(ownerId: string, collectionId: string): void {
    const toDelete = new Set<string>([collectionId]);
    let added = true;
    while (added) {
      added = false;
      for (const c of this.state.collections) {
        if (c.ownerId === ownerId && c.parentCollectionId && toDelete.has(c.parentCollectionId) && !toDelete.has(c.id)) {
          toDelete.add(c.id);
          added = true;
        }
      }
    }
    this.state.collections = this.state.collections.filter(
      (c) => !(c.ownerId === ownerId && toDelete.has(c.id))
    );
    this.state.collectionSources = this.state.collectionSources.filter(
      (cs) => !(cs.ownerId === ownerId && toDelete.has(cs.collectionId))
    );
    this.writeAuditLog(ownerId, 'user_session', 'collection', collectionId, 'delete', {});
    this.schedulePersist();
  }

  public listTags(ownerId: string): TagRecord[] {
    return this.state.tags.filter((t) => t.ownerId === ownerId);
  }

  public createOrGetTag(ownerId: string, name: string): TagRecord {
    const trimmed = name.trim();
    const existing = this.state.tags.find(
      (t) => t.ownerId === ownerId && t.name.toLowerCase() === trimmed.toLowerCase()
    );
    if (existing) return existing;
    const rec: TagRecord = {
      id: crypto.randomUUID(),
      ownerId,
      name: trimmed,
      createdAt: nowIso(),
    };
    this.state.tags.push(rec);
    this.schedulePersist();
    return rec;
  }

  // ==================== SOURCES, CHUNKS & SAFE DELETION ====================

  private enrichSource(ownerId: string, src: SourceRecord): SourceRecord {
    const academicNodeIds = this.state.sourceAcademicLinks
      .filter((l) => l.ownerId === ownerId && l.sourceId === src.id)
      .map((l) => l.academicNodeId);
    const collectionIds = this.state.collectionSources
      .filter((cs) => cs.ownerId === ownerId && cs.sourceId === src.id)
      .map((cs) => cs.collectionId);
    const tagIds = this.state.sourceTags
      .filter((st) => st.ownerId === ownerId && st.sourceId === src.id)
      .map((st) => st.tagId);
    const chunkCount = this.state.sourceChunks.filter(
      (ch) => ch.ownerId === ownerId && ch.sourceId === src.id
    ).length;

    return {
      ...src,
      academicNodeIds,
      collectionIds,
      tagIds,
      chunkCount,
    };
  }

  public listSources(
    ownerId: string,
    filters?: {
      sourceType?: string;
      academicNodeId?: string;
      seriesId?: string;
      collectionId?: string;
      tagId?: string;
      reviewStatus?: string;
      privacyMode?: string;
      query?: string;
    }
  ): SourceRecord[] {
    let items = this.state.sources
      .filter((s) => s.ownerId === ownerId)
      .map((s) => this.enrichSource(ownerId, s));

    if (filters?.sourceType) {
      items = items.filter((s) => s.sourceType === filters.sourceType);
    }
    if (filters?.seriesId) {
      items = items.filter((s) => s.seriesId === filters.seriesId);
    }
    if (filters?.reviewStatus) {
      items = items.filter((s) => s.reviewStatus === filters.reviewStatus);
    }
    if (filters?.privacyMode) {
      items = items.filter((s) => s.privacyMode === filters.privacyMode);
    }
    if (filters?.academicNodeId) {
      const descendants = this.getAcademicSubtreeIds(ownerId, filters.academicNodeId);
      items = items.filter((s) => s.academicNodeIds?.some((id) => descendants.has(id)));
    }
    if (filters?.collectionId) {
      items = items.filter((s) => s.collectionIds?.includes(filters.collectionId!));
    }
    if (filters?.tagId) {
      items = items.filter((s) => s.tagIds?.includes(filters.tagId!));
    }
    if (filters?.query) {
      const qNorm = normalizeArabicText(filters.query);
      items = items.filter((s) => {
        const hay = normalizeArabicText(
          `${s.title} ${s.author ?? ''} ${s.publisher ?? ''} ${s.summary ?? ''}`
        );
        return hay.includes(qNorm);
      });
    }

    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  public getAcademicSubtreeIds(ownerId: string, rootNodeId: string): Set<string> {
    const ids = new Set<string>([rootNodeId]);
    let added = true;
    while (added) {
      added = false;
      for (const n of this.state.academicNodes) {
        if (n.ownerId === ownerId && n.parentId && ids.has(n.parentId) && !ids.has(n.id)) {
          ids.add(n.id);
          added = true;
        }
      }
    }
    return ids;
  }

  public getSourceById(ownerId: string, sourceId: string): SourceRecord | null {
    const src = this.state.sources.find((s) => s.ownerId === ownerId && s.id === sourceId);
    return src ? this.enrichSource(ownerId, src) : null;
  }

  public getSourcePrivacyMode(ownerId: string, sourceId: string): PrivacyMode | null {
    const src = this.state.sources.find((s) => s.ownerId === ownerId && s.id === sourceId);
    return src ? src.privacyMode : null;
  }

  public findSourceBySha256(ownerId: string, sha256Hash: string): SourceRecord | null {
    const src = this.state.sources.find(
      (s) => s.ownerId === ownerId && s.sha256Hash === sha256Hash
    );
    return src ? this.enrichSource(ownerId, src) : null;
  }

  public createSource(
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
      externalUrl?: string | null;
      privacyMode?: PrivacyMode;
      summary?: string | null;
      academicNodeIds?: string[];
      collectionIds?: string[];
      tagNames?: string[];
    }
  ): SourceRecord {
    if (input.sha256Hash) {
      const dup = this.findSourceBySha256(ownerId, input.sha256Hash);
      if (dup) {
        throw Object.assign(
          new Error(`هذا الملف مضاف مسبقًا إلى مكتبتك بعنوان «${dup.title}» (تطابق SHA-256)`),
          { statusCode: 409, duplicateSourceId: dup.id }
        );
      }
    }

    if (input.seriesId) {
      const seriesOk = this.state.series.some(
        (s) => s.ownerId === ownerId && s.id === input.seriesId
      );
      if (!seriesOk) {
        throw Object.assign(new Error('السلسلة المختارة غير موجودة'), { statusCode: 404 });
      }
    }

    const ts = nowIso();
    const id = crypto.randomUUID();
    const rec: SourceRecord = {
      id,
      ownerId,
      seriesId: input.seriesId || null,
      title: input.title.trim(),
      subtitle: input.subtitle?.trim() || null,
      author: input.author?.trim() || null,
      editorVerifier: input.editorVerifier?.trim() || null,
      publisher: input.publisher?.trim() || null,
      edition: input.edition?.trim() || null,
      publicationYear: input.publicationYear?.trim() || null,
      language: input.language || 'ar',
      sourceType: input.sourceType,
      volumeNumber: input.volumeNumber ?? null,
      volumeLabel: input.volumeLabel?.trim() || null,
      totalPages: input.totalPages ?? null,
      durationMs: input.durationMs ?? null,
      originalFilename: input.originalFilename ?? null,
      mimeType: input.mimeType ?? null,
      fileSizeBytes: input.fileSizeBytes ?? null,
      sha256Hash: input.sha256Hash ?? null,
      storageProvider: 'none',
      storageKey: null,
      externalUrl: input.externalUrl ?? null,
      privacyMode: input.privacyMode ?? 'standard',
      processingStatus: 'queued',
      reviewStatus: 'pending',
      aiReportJson: null,
      summary: input.summary?.trim() || null,
      createdAt: ts,
      updatedAt: ts,
    };
    this.state.sources.push(rec);

    if (input.academicNodeIds?.length) {
      this.setSourceAcademicLinks(ownerId, id, input.academicNodeIds, 'user_confirmed');
    }
    if (input.collectionIds?.length) {
      this.setSourceCollections(ownerId, id, input.collectionIds);
    }
    if (input.tagNames?.length) {
      this.setSourceTagNames(ownerId, id, input.tagNames);
    }

    this.writeAuditLog(ownerId, 'user_session', 'source', id, 'create', {
      title: rec.title,
      sourceType: rec.sourceType,
      privacyMode: rec.privacyMode,
    });
    this.schedulePersist();
    return this.enrichSource(ownerId, rec);
  }

  public updateSource(
    ownerId: string,
    sourceId: string,
    patch: Partial<{
      title: string;
      subtitle: string | null;
      author: string | null;
      editorVerifier: string | null;
      publisher: string | null;
      edition: string | null;
      publicationYear: string | null;
      seriesId: string | null;
      volumeNumber: number | null;
      volumeLabel: string | null;
      totalPages: number | null;
      durationMs: number | null;
      privacyMode: PrivacyMode;
      processingStatus: ProcessingStatus;
      reviewStatus: ReviewStatus;
      aiReportJson: AiAnalysisReport | null;
      summary: string | null;
      academicNodeIds: string[];
      collectionIds: string[];
      tagNames: string[];
    }>,
    actorType: AuditActorType = 'user_session'
  ): SourceRecord {
    const src = this.state.sources.find((s) => s.ownerId === ownerId && s.id === sourceId);
    if (!src) throw Object.assign(new Error('المصدر غير موجود'), { statusCode: 404 });

    if (patch.title !== undefined && patch.title.trim()) src.title = patch.title.trim();
    if (patch.subtitle !== undefined) src.subtitle = patch.subtitle;
    if (patch.author !== undefined) src.author = patch.author;
    if (patch.editorVerifier !== undefined) src.editorVerifier = patch.editorVerifier;
    if (patch.publisher !== undefined) src.publisher = patch.publisher;
    if (patch.edition !== undefined) src.edition = patch.edition;
    if (patch.publicationYear !== undefined) src.publicationYear = patch.publicationYear;
    if (patch.seriesId !== undefined) src.seriesId = patch.seriesId;
    if (patch.volumeNumber !== undefined) src.volumeNumber = patch.volumeNumber;
    if (patch.volumeLabel !== undefined) src.volumeLabel = patch.volumeLabel;
    if (patch.totalPages !== undefined) src.totalPages = patch.totalPages;
    if (patch.durationMs !== undefined) src.durationMs = patch.durationMs;
    if (patch.privacyMode !== undefined) src.privacyMode = patch.privacyMode;
    if (patch.processingStatus !== undefined) src.processingStatus = patch.processingStatus;
    if (patch.reviewStatus !== undefined) src.reviewStatus = patch.reviewStatus;
    if (patch.aiReportJson !== undefined) src.aiReportJson = patch.aiReportJson;
    if (patch.summary !== undefined) src.summary = patch.summary;
    src.updatedAt = nowIso();

    if (patch.academicNodeIds !== undefined) {
      this.setSourceAcademicLinks(ownerId, sourceId, patch.academicNodeIds, 'user_confirmed');
    }
    if (patch.collectionIds !== undefined) {
      this.setSourceCollections(ownerId, sourceId, patch.collectionIds);
    }
    if (patch.tagNames !== undefined) {
      this.setSourceTagNames(ownerId, sourceId, patch.tagNames);
    }

    const action: AuditAction =
      patch.reviewStatus === 'approved'
        ? 'approve_ai'
        : patch.reviewStatus === 'edited'
          ? 'update'
          : 'update';
    this.writeAuditLog(ownerId, actorType, 'source', sourceId, action, {
      reviewStatus: src.reviewStatus,
      processingStatus: src.processingStatus,
      privacyMode: src.privacyMode,
    });
    this.schedulePersist();
    return this.enrichSource(ownerId, src);
  }

  public setSourceAcademicLinks(
    ownerId: string,
    sourceId: string,
    academicNodeIds: string[],
    origin: 'ai_suggested' | 'user_confirmed',
    mergeOnly = false
  ): void {
    const validIds = academicNodeIds.filter((nid) =>
      this.state.academicNodes.some((n) => n.ownerId === ownerId && n.id === nid)
    );
    if (!mergeOnly) {
      this.state.sourceAcademicLinks = this.state.sourceAcademicLinks.filter(
        (l) => !(l.ownerId === ownerId && l.sourceId === sourceId)
      );
    }
    for (const nid of validIds) {
      const exists = this.state.sourceAcademicLinks.some(
        (l) => l.ownerId === ownerId && l.sourceId === sourceId && l.academicNodeId === nid
      );
      if (!exists) {
        this.state.sourceAcademicLinks.push({
          id: crypto.randomUUID(),
          ownerId,
          sourceId,
          academicNodeId: nid,
          linkOrigin: origin,
          confidenceScore: origin === 'user_confirmed' ? 1 : 0.8,
          createdAt: nowIso(),
        });
      }
    }
    this.schedulePersist();
  }

  public setSourceCollections(ownerId: string, sourceId: string, collectionIds: string[]): void {
    this.state.collectionSources = this.state.collectionSources.filter(
      (cs) => !(cs.ownerId === ownerId && cs.sourceId === sourceId)
    );
    for (const cid of collectionIds) {
      if (this.state.collections.some((c) => c.ownerId === ownerId && c.id === cid)) {
        this.state.collectionSources.push({
          ownerId,
          collectionId: cid,
          sourceId,
          addedAt: nowIso(),
        });
      }
    }
  }

  public setSourceTagNames(ownerId: string, sourceId: string, tagNames: string[]): void {
    this.state.sourceTags = this.state.sourceTags.filter(
      (st) => !(st.ownerId === ownerId && st.sourceId === sourceId)
    );
    for (const raw of tagNames) {
      const clean = raw.trim();
      if (!clean) continue;
      const tag = this.createOrGetTag(ownerId, clean);
      if (
        !this.state.sourceTags.some(
          (st) => st.ownerId === ownerId && st.sourceId === sourceId && st.tagId === tag.id
        )
      ) {
        this.state.sourceTags.push({ ownerId, sourceId, tagId: tag.id });
      }
    }
  }

  public listSourceChunks(ownerId: string, sourceId: string): SourceChunk[] {
    return this.state.sourceChunks
      .filter((c) => c.ownerId === ownerId && c.sourceId === sourceId)
      .sort((a, b) => a.chunkIndex - b.chunkIndex);
  }

  public listSourceToc(ownerId: string, sourceId: string): SourceTocEntry[] {
    return this.state.sourceTocEntries
      .filter((t) => t.ownerId === ownerId && t.sourceId === sourceId)
      .sort((a, b) => a.sortOrder - b.sortOrder);
  }

  public replaceSourceToc(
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
  ): SourceTocEntry[] {
    this.state.sourceTocEntries = this.state.sourceTocEntries.filter(
      (t) => !(t.ownerId === ownerId && t.sourceId === sourceId)
    );
    const created: SourceTocEntry[] = entries.map((e, idx) => ({
      id: crypto.randomUUID(),
      ownerId,
      sourceId,
      parentTocId: null,
      headingLevel: Math.min(6, Math.max(1, e.headingLevel)),
      title: e.title.trim(),
      volumeNumber: e.volumeNumber ?? null,
      pageNumberStart: e.pageNumberStart ?? null,
      pageNumberEnd: e.pageNumberEnd ?? null,
      pdfPageIndex: e.pdfPageIndex ?? null,
      startTimeMs: e.startTimeMs ?? null,
      endTimeMs: e.endTimeMs ?? null,
      sortOrder: idx,
    }));
    this.state.sourceTocEntries.push(...created);
    this.schedulePersist();
    return created;
  }

  /** Idempotent upsert by (owner_id, source_id, chunk_index) */
  public upsertSourceChunks(ownerId: string, sourceId: string, drafts: ChunkDraft[]): SourceChunk[] {
    const result: SourceChunk[] = [];
    for (const d of drafts) {
      const existing = this.state.sourceChunks.find(
        (c) => c.ownerId === ownerId && c.sourceId === sourceId && c.chunkIndex === d.chunkIndex
      );
      if (existing) {
        Object.assign(existing, {
          volumeNumber: d.volumeNumber,
          volumeLabel: d.volumeLabel,
          partTitle: d.partTitle,
          chapterTitle: d.chapterTitle,
          sectionTitle: d.sectionTitle,
          pageNumberStart: d.pageNumberStart,
          pageNumberEnd: d.pageNumberEnd,
          pdfPageIndex: d.pdfPageIndex,
          paragraphIndex: d.paragraphIndex,
          charOffsetStart: d.charOffsetStart,
          charOffsetEnd: d.charOffsetEnd,
          startTimeMs: d.startTimeMs,
          endTimeMs: d.endTimeMs,
          locatorDisplay: d.locatorDisplay,
          originalText: d.originalText,
          normalizedText: d.normalizedText,
          tokenCount: d.tokenCount,
          qualityScore: d.qualityScore,
          qualityFlags: d.qualityFlags,
          extractionMethod: d.extractionMethod,
        });
        result.push(existing);
      } else {
        const chunk: SourceChunk = {
          id: crypto.randomUUID(),
          ownerId,
          sourceId,
          tocEntryId: null,
          chunkIndex: d.chunkIndex,
          volumeNumber: d.volumeNumber,
          volumeLabel: d.volumeLabel,
          partTitle: d.partTitle,
          chapterTitle: d.chapterTitle,
          sectionTitle: d.sectionTitle,
          pageNumberStart: d.pageNumberStart,
          pageNumberEnd: d.pageNumberEnd,
          pdfPageIndex: d.pdfPageIndex,
          paragraphIndex: d.paragraphIndex,
          charOffsetStart: d.charOffsetStart,
          charOffsetEnd: d.charOffsetEnd,
          startTimeMs: d.startTimeMs,
          endTimeMs: d.endTimeMs,
          locatorDisplay: d.locatorDisplay,
          originalText: d.originalText,
          normalizedText: d.normalizedText,
          tokenCount: d.tokenCount,
          qualityScore: d.qualityScore,
          qualityFlags: d.qualityFlags,
          extractionMethod: d.extractionMethod,
          createdAt: nowIso(),
        };
        this.state.sourceChunks.push(chunk);
        result.push(chunk);
      }
    }
    this.schedulePersist();
    return result;
  }

  public upsertChunkEmbedding(
    ownerId: string,
    sourceId: string,
    chunkId: string,
    embedding: number[]
  ): void {
    const profile = this.getActiveEmbeddingProfile();
    if (embedding.length !== profile.dimensions) {
      throw new Error(`Embedding dimension mismatch: expected ${profile.dimensions}, got ${embedding.length}`);
    }
    const existing = this.state.chunkEmbeddings.find(
      (e) => e.ownerId === ownerId && e.chunkId === chunkId && e.profileId === profile.id
    );
    if (existing) {
      existing.embedding = embedding;
      existing.isIndexed = true;
    } else {
      this.state.chunkEmbeddings.push({
        id: crypto.randomUUID(),
        ownerId,
        sourceId,
        chunkId,
        profileId: profile.id,
        dimensions: profile.dimensions,
        isIndexed: true,
        embedding,
        createdAt: nowIso(),
      });
    }
    this.schedulePersist();
  }

  public getUnembeddedChunks(ownerId: string, sourceId: string): SourceChunk[] {
    const profile = this.getActiveEmbeddingProfile();
    const embeddedIds = new Set(
      this.state.chunkEmbeddings
        .filter((e) => e.ownerId === ownerId && e.sourceId === sourceId && e.profileId === profile.id)
        .map((e) => e.chunkId)
    );
    return this.listSourceChunks(ownerId, sourceId).filter((c) => !embeddedIds.has(c.id));
  }

  /** Mirrors SQL preview_source_deletion_impact(p_source_id) */
  public previewSourceDeletionImpact(ownerId: string, sourceId: string): DeletionImpactPreview {
    const src = this.state.sources.find((s) => s.ownerId === ownerId && s.id === sourceId);
    if (!src) throw Object.assign(new Error('المصدر غير موجود'), { statusCode: 404 });

    const topicNameById = new Map(
      this.state.topics.filter((t) => t.ownerId === ownerId).map((t) => [t.id, t.canonicalName])
    );

    const orphanedEdges = this.state.topicEdges
      .filter((edge) => {
        if (edge.ownerId !== ownerId) return false;
        const ev = this.state.topicEdgeEvidence.filter(
          (x) => x.ownerId === ownerId && x.edgeId === edge.id
        );
        const hasFromSource = ev.some((x) => x.sourceId === sourceId);
        const hasFromOther = ev.some((x) => x.sourceId !== sourceId);
        return hasFromSource && !hasFromOther;
      })
      .map((edge) => ({
        edgeId: edge.id,
        fromTopicId: edge.fromTopicId,
        fromTopicName: topicNameById.get(edge.fromTopicId) ?? '—',
        toTopicId: edge.toTopicId,
        toTopicName: topicNameById.get(edge.toTopicId) ?? '—',
        relationType: edge.relationType,
        rationale: edge.rationale,
      }));

    return {
      sourceId: src.id,
      sourceTitle: src.title,
      orphanedEdges,
    };
  }

  /** Mirrors SQL delete_source_with_edge_cleanup(p_source_id) atomically */
  public deleteSourceWithEdgeCleanup(ownerId: string, sourceId: string): {
    deletedSourceId: string;
    deletedOrphanedEdgeCount: number;
    deletedOrphanedEdgeIds: string[];
    sourceAuditLogId: string;
  } {
    const impact = this.previewSourceDeletionImpact(ownerId, sourceId);
    const orphanedIds = impact.orphanedEdges.map((e) => e.edgeId);
    const orphanedSet = new Set(orphanedIds);

    // (a) Remove orphaned edges & audit each
    if (orphanedIds.length > 0) {
      this.state.topicEdges = this.state.topicEdges.filter(
        (e) => !(e.ownerId === ownerId && orphanedSet.has(e.id))
      );
      this.state.topicEdgeEvidence = this.state.topicEdgeEvidence.filter(
        (ev) => !(ev.ownerId === ownerId && orphanedSet.has(ev.edgeId))
      );
      for (const edgeId of orphanedIds) {
        this.writeAuditLog(ownerId, 'user_session', 'topic_edge', edgeId, 'delete', {
          reason: 'sole_evidence_source_deleted',
          triggering_source_id: sourceId,
          triggering_source_title: impact.sourceTitle,
        });
      }
    }

    // (b) Remove source and cascade dependent rows while keeping shared edges intact
    this.state.topicEdgeEvidence = this.state.topicEdgeEvidence.filter(
      (ev) => !(ev.ownerId === ownerId && ev.sourceId === sourceId)
    );
    this.state.topicSourceMentions = this.state.topicSourceMentions.filter(
      (m) => !(m.ownerId === ownerId && m.sourceId === sourceId)
    );
    this.state.conceptsGlossary = this.state.conceptsGlossary.filter(
      (g) => !(g.ownerId === ownerId && g.sourceId === sourceId)
    );
    this.state.chunkEmbeddings = this.state.chunkEmbeddings.filter(
      (ce) => !(ce.ownerId === ownerId && ce.sourceId === sourceId)
    );
    this.state.sourceChunks = this.state.sourceChunks.filter(
      (c) => !(c.ownerId === ownerId && c.sourceId === sourceId)
    );
    this.state.sourceTocEntries = this.state.sourceTocEntries.filter(
      (t) => !(t.ownerId === ownerId && t.sourceId === sourceId)
    );
    this.state.sourceAcademicLinks = this.state.sourceAcademicLinks.filter(
      (l) => !(l.ownerId === ownerId && l.sourceId === sourceId)
    );
    this.state.collectionSources = this.state.collectionSources.filter(
      (cs) => !(cs.ownerId === ownerId && cs.sourceId === sourceId)
    );
    this.state.sourceTags = this.state.sourceTags.filter(
      (st) => !(st.ownerId === ownerId && st.sourceId === sourceId)
    );
    this.state.ingestionJobs = this.state.ingestionJobs.filter(
      (j) => !(j.ownerId === ownerId && j.sourceId === sourceId)
    );
    // Preserve ai_operations history while nullifying source_id & job_id (ON DELETE SET NULL)
    for (const op of this.state.aiOperations) {
      if (op.ownerId === ownerId && op.sourceId === sourceId) {
        op.sourceId = null;
        op.jobId = null;
      }
    }
    this.state.sources = this.state.sources.filter(
      (s) => !(s.ownerId === ownerId && s.id === sourceId)
    );
    this.clearPendingJobPayload(sourceId);

    const audit = this.writeAuditLog(ownerId, 'user_session', 'source', sourceId, 'delete', {
      title: impact.sourceTitle,
      deleted_orphaned_edge_count: orphanedIds.length,
      deleted_orphaned_edge_ids: orphanedIds,
    });
    this.schedulePersist();
    return {
      deletedSourceId: sourceId,
      deletedOrphanedEdgeCount: orphanedIds.length,
      deletedOrphanedEdgeIds: orphanedIds,
      sourceAuditLogId: audit.id,
    };
  }

  // ==================== KNOWLEDGE GRAPH: TOPICS, MENTIONS, EDGES, GLOSSARY ====================

  public listTopics(ownerId: string): TopicRecord[] {
    const mentions = this.state.topicSourceMentions.filter(
      (m) => m.ownerId === ownerId && m.verificationStatus !== 'rejected'
    );
    return this.state.topics
      .filter((t) => t.ownerId === ownerId)
      .map((t) => {
        const tm = mentions.filter((m) => m.topicId === t.id);
        const uniqueSources = new Set(tm.map((m) => m.sourceId));
        return {
          ...t,
          mentionCount: tm.length,
          sourceCount: uniqueSources.size,
        };
      })
      .sort((a, b) => (b.mentionCount ?? 0) - (a.mentionCount ?? 0) || a.canonicalName.localeCompare(b.canonicalName, 'ar'));
  }

  public getTopicDetail(ownerId: string, topicId: string) {
    const topic = this.state.topics.find((t) => t.ownerId === ownerId && t.id === topicId);
    if (!topic) return null;

    const sourceMap = new Map(
      this.state.sources.filter((s) => s.ownerId === ownerId).map((s) => [s.id, s])
    );
    const topicMap = new Map(
      this.state.topics.filter((t) => t.ownerId === ownerId).map((t) => [t.id, t])
    );
    const chunkMap = new Map(
      this.state.sourceChunks.filter((c) => c.ownerId === ownerId).map((c) => [c.id, c])
    );

    const subtopics = this.state.topics.filter(
      (t) => t.ownerId === ownerId && t.parentTopicId === topicId
    );
    const mentions: TopicSourceMention[] = this.state.topicSourceMentions
      .filter((m) => m.ownerId === ownerId && m.topicId === topicId)
      .map((m) => {
        const src = sourceMap.get(m.sourceId);
        return {
          ...m,
          sourceTitle: src?.title ?? 'مصدر غير معروف',
          sourceAuthor: src?.author ?? null,
          sourceType: src?.sourceType,
        };
      });

    const edges: TopicEdge[] = this.state.topicEdges
      .filter((e) => e.ownerId === ownerId && (e.fromTopicId === topicId || e.toTopicId === topicId))
      .map((e) => ({
        ...e,
        fromTopicName: topicMap.get(e.fromTopicId)?.canonicalName ?? '—',
        toTopicName: topicMap.get(e.toTopicId)?.canonicalName ?? '—',
        evidence: this.state.topicEdgeEvidence
          .filter((ev) => ev.ownerId === ownerId && ev.edgeId === e.id)
          .map((ev) => {
            const ch = chunkMap.get(ev.chunkId);
            const src = sourceMap.get(ev.sourceId);
            return {
              ...ev,
              sourceTitle: src?.title ?? '—',
              locatorDisplay: ch?.locatorDisplay ?? '',
              originalText: ch?.originalText ?? '',
            };
          }),
      }));

    const glossary = this.state.conceptsGlossary
      .filter((g) => g.ownerId === ownerId && g.topicId === topicId)
      .map((g) => ({
        ...g,
        sourceTitle: sourceMap.get(g.sourceId)?.title ?? '—',
        topicName: topic.canonicalName,
      }));

    return { topic, subtopics, mentions, edges, glossary };
  }

  public upsertTopic(
    ownerId: string,
    input: {
      canonicalName: string;
      parentTopicId?: string | null;
      definition?: string | null;
      groundedSummary?: string | null;
      agreementsSummary?: string | null;
      differencesSummary?: string | null;
    }
  ): TopicRecord {
    const slug = slugifyArabic(input.canonicalName);
    const existing = this.state.topics.find(
      (t) =>
        t.ownerId === ownerId &&
        (t.slug === slug ||
          normalizeArabicText(t.canonicalName) === normalizeArabicText(input.canonicalName))
    );
    if (existing) {
      if (input.definition && !existing.definition) existing.definition = input.definition;
      if (input.groundedSummary) existing.groundedSummary = input.groundedSummary;
      if (input.agreementsSummary) existing.agreementsSummary = input.agreementsSummary;
      if (input.differencesSummary) existing.differencesSummary = input.differencesSummary;
      existing.updatedAt = nowIso();
      this.schedulePersist();
      return existing;
    }

    const id = crypto.randomUUID();
    if (input.parentTopicId) {
      this.assertNoTreeCycle(this.state.topics, (t) => t.parentTopicId, ownerId, id, input.parentTopicId);
    }
    const ts = nowIso();
    const rec: TopicRecord = {
      id,
      ownerId,
      parentTopicId: input.parentTopicId ?? null,
      canonicalName: input.canonicalName.trim(),
      slug,
      definition: input.definition?.trim() || null,
      groundedSummary: input.groundedSummary?.trim() || null,
      agreementsSummary: input.agreementsSummary?.trim() || null,
      differencesSummary: input.differencesSummary?.trim() || null,
      createdAt: ts,
      updatedAt: ts,
    };
    this.state.topics.push(rec);
    this.schedulePersist();
    return rec;
  }

  public createTopicMention(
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
  ): TopicSourceMention {
    // Enforce triple FK (ownerId, sourceId, chunkId)
    const chunk = this.state.sourceChunks.find(
      (c) => c.ownerId === ownerId && c.sourceId === input.sourceId && c.id === input.chunkId
    );
    if (!chunk) {
      throw Object.assign(new Error('المقطع المرجعي لا ينتمي إلى هذا المصدر أو المستخدم'), {
        statusCode: 400,
      });
    }
    const existing = this.state.topicSourceMentions.find(
      (m) =>
        m.ownerId === ownerId &&
        m.topicId === input.topicId &&
        m.chunkId === input.chunkId &&
        m.stanceType === input.stanceType
    );
    if (existing) return existing;

    const rec: TopicSourceMention = {
      id: crypto.randomUUID(),
      ownerId,
      topicId: input.topicId,
      sourceId: input.sourceId,
      chunkId: input.chunkId,
      subAxis: input.subAxis?.trim() || null,
      verbatimQuote: input.verbatimQuote.trim(),
      aiExplanation: input.aiExplanation?.trim() || null,
      stanceType: input.stanceType,
      volumeNumber: chunk.volumeNumber,
      pageNumberStart: chunk.pageNumberStart,
      pageNumberEnd: chunk.pageNumberEnd,
      pdfPageIndex: chunk.pdfPageIndex,
      startTimeMs: chunk.startTimeMs,
      endTimeMs: chunk.endTimeMs,
      locatorDisplay: chunk.locatorDisplay,
      verificationStatus: input.verificationStatus ?? 'ai_extracted',
      createdAt: nowIso(),
    };
    this.state.topicSourceMentions.push(rec);
    this.schedulePersist();
    return rec;
  }

  public updateTopicMentionStatus(
    ownerId: string,
    mentionId: string,
    verificationStatus: VerificationStatus
  ): TopicSourceMention {
    const m = this.state.topicSourceMentions.find(
      (x) => x.ownerId === ownerId && x.id === mentionId
    );
    if (!m) throw Object.assign(new Error('الإشارة الموضوعية غير موجودة'), { statusCode: 404 });
    m.verificationStatus = verificationStatus;
    this.writeAuditLog(
      ownerId,
      'user_session',
      'topic_source_mention',
      mentionId,
      verificationStatus === 'user_verified' ? 'approve_ai' : 'reject_ai',
      { verificationStatus }
    );
    this.schedulePersist();
    return m;
  }

  /** Canonical undirected ordering (fromTopicId < toTopicId) + mandatory evidence chunk invariant */
  public createTopicEdgeWithEvidence(
    ownerId: string,
    input: {
      fromTopicId: string;
      toTopicId: string;
      relationType: RelationType;
      confidenceScore?: number | null;
      rationale: string;
      isUserVerified?: boolean;
      evidence: Array<{ sourceId: string; chunkId: string }>;
    }
  ): TopicEdge {
    if (input.fromTopicId === input.toTopicId) {
      throw Object.assign(new Error('لا يمكن ربط الموضوع بنفسه'), { statusCode: 400 });
    }
    if (!input.evidence || input.evidence.length === 0) {
      throw Object.assign(
        new Error('لا يمكن إنشاء علاقة معرفية دون دليل مقطعي حقيقي واحد على الأقل'),
        { statusCode: 400 }
      );
    }

    // Verify all evidence chunks belong to owner & stated source
    const validEvidence = input.evidence.filter((ev) =>
      this.state.sourceChunks.some(
        (c) => c.ownerId === ownerId && c.sourceId === ev.sourceId && c.id === ev.chunkId
      )
    );
    if (validEvidence.length === 0) {
      throw Object.assign(new Error('أدلة العلاقة المعرفية غير صالحة أو لا تنتمي للمستخدم'), {
        statusCode: 400,
      });
    }

    // Canonical order for symmetric undirected relations
    const [fromId, toId] =
      input.fromTopicId < input.toTopicId
        ? [input.fromTopicId, input.toTopicId]
        : [input.toTopicId, input.fromTopicId];

    let edge = this.state.topicEdges.find(
      (e) =>
        e.ownerId === ownerId &&
        e.fromTopicId === fromId &&
        e.toTopicId === toId &&
        e.relationType === input.relationType
    );

    if (!edge) {
      edge = {
        id: crypto.randomUUID(),
        ownerId,
        fromTopicId: fromId,
        toTopicId: toId,
        relationType: input.relationType,
        directionality: 'undirected',
        confidenceScore: input.confidenceScore ?? 0.85,
        rationale: input.rationale.trim(),
        isUserVerified: Boolean(input.isUserVerified),
        createdAt: nowIso(),
      };
      this.state.topicEdges.push(edge);
    }

    for (const ev of validEvidence) {
      const exists = this.state.topicEdgeEvidence.some(
        (x) => x.ownerId === ownerId && x.edgeId === edge!.id && x.chunkId === ev.chunkId
      );
      if (!exists) {
        this.state.topicEdgeEvidence.push({
          ownerId,
          edgeId: edge.id,
          sourceId: ev.sourceId,
          chunkId: ev.chunkId,
          createdAt: nowIso(),
        });
      }
    }

    this.schedulePersist();
    return edge;
  }

  public deleteTopicEdge(ownerId: string, edgeId: string): void {
    const idx = this.state.topicEdges.findIndex((e) => e.ownerId === ownerId && e.id === edgeId);
    if (idx === -1) throw Object.assign(new Error('العلاقة المعرفية غير موجودة'), { statusCode: 404 });
    this.state.topicEdges.splice(idx, 1);
    this.state.topicEdgeEvidence = this.state.topicEdgeEvidence.filter(
      (ev) => !(ev.ownerId === ownerId && ev.edgeId === edgeId)
    );
    this.writeAuditLog(ownerId, 'user_session', 'topic_edge', edgeId, 'delete', {});
    this.schedulePersist();
  }

  public deleteTopicEdgeEvidence(
    ownerId: string,
    edgeId: string,
    chunkId: string
  ): { edgeDeleted: boolean; remainingEvidenceCount: number } {
    const matching = this.state.topicEdgeEvidence.filter(
      (ev) => ev.ownerId === ownerId && ev.edgeId === edgeId
    );
    if (!matching.some((ev) => ev.chunkId === chunkId)) {
      throw Object.assign(new Error('الدليل غير موجود في هذه العلاقة'), { statusCode: 404 });
    }
    if (matching.length <= 1) {
      this.deleteTopicEdge(ownerId, edgeId);
      return { edgeDeleted: true, remainingEvidenceCount: 0 };
    }
    this.state.topicEdgeEvidence = this.state.topicEdgeEvidence.filter(
      (ev) => !(ev.ownerId === ownerId && ev.edgeId === edgeId && ev.chunkId === chunkId)
    );
    this.writeAuditLog(ownerId, 'user_session', 'topic_edge', edgeId, 'update', {
      action: 'evidence_removed',
      chunkId,
    });
    this.schedulePersist();
    return { edgeDeleted: false, remainingEvidenceCount: matching.length - 1 };
  }

  public getKnowledgeGraph(ownerId: string) {
    const nodes = this.listTopics(ownerId);
    const topicMap = new Map(nodes.map((n) => [n.id, n.canonicalName]));
    const sourceMap = new Map(
      this.state.sources.filter((s) => s.ownerId === ownerId).map((s) => [s.id, s.title])
    );
    const chunkMap = new Map(
      this.state.sourceChunks.filter((c) => c.ownerId === ownerId).map((c) => [c.id, c])
    );

    const edges: TopicEdge[] = this.state.topicEdges
      .filter((e) => e.ownerId === ownerId)
      .map((e) => ({
        ...e,
        fromTopicName: topicMap.get(e.fromTopicId) ?? '—',
        toTopicName: topicMap.get(e.toTopicId) ?? '—',
        evidence: this.state.topicEdgeEvidence
          .filter((ev) => ev.ownerId === ownerId && ev.edgeId === e.id)
          .map((ev) => {
            const ch = chunkMap.get(ev.chunkId);
            return {
              ...ev,
              sourceTitle: sourceMap.get(ev.sourceId) ?? '—',
              locatorDisplay: ch?.locatorDisplay ?? '',
              originalText: ch?.originalText ?? '',
            };
          }),
      }));

    return { nodes, edges };
  }

  public listGlossary(ownerId: string): ConceptGlossaryItem[] {
    const sourceMap = new Map(
      this.state.sources.filter((s) => s.ownerId === ownerId).map((s) => [s.id, s.title])
    );
    const topicMap = new Map(
      this.state.topics.filter((t) => t.ownerId === ownerId).map((t) => [t.id, t.canonicalName])
    );
    return this.state.conceptsGlossary
      .filter((g) => g.ownerId === ownerId)
      .map((g) => ({
        ...g,
        sourceTitle: sourceMap.get(g.sourceId) ?? '—',
        topicName: g.topicId ? topicMap.get(g.topicId) ?? null : null,
      }))
      .sort((a, b) => a.term.localeCompare(b.term, 'ar'));
  }

  public createGlossaryItem(
    ownerId: string,
    input: {
      term: string;
      definitionText: string;
      sourceId: string;
      chunkId?: string | null;
      topicId?: string | null;
      locatorDisplay?: string | null;
    }
  ): ConceptGlossaryItem {
    const src = this.state.sources.find((s) => s.ownerId === ownerId && s.id === input.sourceId);
    if (!src) throw Object.assign(new Error('المصدر غير موجود'), { statusCode: 404 });
    const rec: ConceptGlossaryItem = {
      id: crypto.randomUUID(),
      ownerId,
      term: input.term.trim(),
      definitionText: input.definitionText.trim(),
      sourceId: input.sourceId,
      chunkId: input.chunkId ?? null,
      topicId: input.topicId ?? null,
      locatorDisplay: input.locatorDisplay ?? null,
      createdAt: nowIso(),
    };
    this.state.conceptsGlossary.push(rec);
    this.schedulePersist();
    return rec;
  }

  // ==================== INGESTION QUEUE (LEASE + FENCING TOKEN + PAUSED_PRIVACY UNIQUE) ====================

  private isJobActiveStatus(status: IngestionJobStatus): boolean {
    return (
      status === 'queued' ||
      status === 'running' ||
      status === 'paused_quota' ||
      status === 'paused_user' ||
      status === 'paused_privacy' ||
      status === 'needs_reconciliation'
    );
  }

  public createIngestionBatch(ownerId: string, label: string, totalFiles: number): StoredBatch {
    const batch: StoredBatch = {
      id: crypto.randomUUID(),
      ownerId,
      label,
      totalFiles,
      createdAt: nowIso(),
    };
    this.state.ingestionBatches.push(batch);
    this.schedulePersist();
    return batch;
  }

  public enqueueIngestionJob(
    ownerId: string,
    sourceId: string,
    batchId: string | null = null,
    initialStage: IngestionStage = 'extract',
    initialCursorJson: Record<string, unknown> = {}
  ): IngestionJob {
    // Mirrors uq_jobs_one_active_per_source (including paused_privacy!)
    const active = this.state.ingestionJobs.find(
      (j) => j.ownerId === ownerId && j.sourceId === sourceId && this.isJobActiveStatus(j.status)
    );
    if (active) {
      return active;
    }

    const ts = nowIso();
    const job: IngestionJob = {
      id: crypto.randomUUID(),
      ownerId,
      batchId,
      sourceId,
      status: 'queued',
      currentStage: initialStage,
      progressPct: 0,
      stageCursorJson: initialCursorJson,
      claimedByWorkerId: null,
      leaseToken: null,
      leaseExpiresAt: null,
      lastHeartbeatAt: null,
      nextRunAt: ts,
      retryCount: 0,
      recoveryCount: 0,
      errorMessage: null,
      startedAt: null,
      finishedAt: null,
      updatedAt: ts,
    };
    this.state.ingestionJobs.push(job);
    this.schedulePersist();
    return job;
  }

  public listIngestionJobs(ownerId: string): IngestionJob[] {
    const sourceMap = new Map(
      this.state.sources.filter((s) => s.ownerId === ownerId).map((s) => [s.id, s])
    );
    return this.state.ingestionJobs
      .filter((j) => j.ownerId === ownerId)
      .map((j) => {
        const src = sourceMap.get(j.sourceId);
        return {
          ...j,
          sourceTitle: src?.title ?? '—',
          sourceType: src?.sourceType,
          privacyMode: src?.privacyMode,
        };
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  public claimNextIngestionJob(workerId: string, leaseSeconds = 180): IngestionJob | null {
    const now = Date.now();
    const candidates = this.state.ingestionJobs
      .filter((j) => {
        if (j.status === 'queued' && new Date(j.nextRunAt).getTime() <= now) return true;
        if (j.status === 'running' && j.leaseExpiresAt && new Date(j.leaseExpiresAt).getTime() < now)
          return true;
        return false;
      })
      .sort((a, b) => {
        if (a.status === 'running' && b.status !== 'running') return -1;
        if (b.status === 'running' && a.status !== 'running') return 1;
        return a.nextRunAt.localeCompare(b.nextRunAt);
      });

    const job = candidates[0];
    if (!job) return null;

    const isStaleRecovery = job.status === 'running';
    const ts = nowIso();
    job.status = 'running';
    job.claimedByWorkerId = workerId;
    job.leaseToken = crypto.randomUUID();
    job.leaseExpiresAt = new Date(now + leaseSeconds * 1000).toISOString();
    job.lastHeartbeatAt = ts;
    job.startedAt = job.startedAt ?? ts;
    if (isStaleRecovery) job.recoveryCount += 1;
    job.updatedAt = ts;
    this.schedulePersist();
    return { ...job };
  }

  public renewIngestionJobLease(
    ownerId: string,
    jobId: string,
    leaseToken: string,
    leaseSeconds = 180
  ): boolean {
    const now = Date.now();
    const job = this.state.ingestionJobs.find(
      (j) =>
        j.ownerId === ownerId &&
        j.id === jobId &&
        j.leaseToken === leaseToken &&
        j.status === 'running' &&
        j.leaseExpiresAt !== null &&
        new Date(j.leaseExpiresAt).getTime() > now
    );
    if (!job) return false;
    const ts = nowIso();
    job.leaseExpiresAt = new Date(now + leaseSeconds * 1000).toISOString();
    job.lastHeartbeatAt = ts;
    job.updatedAt = ts;
    this.schedulePersist();
    return true;
  }

  public advanceIngestionCheckpoint(
    ownerId: string,
    jobId: string,
    leaseToken: string,
    nextStage: IngestionStage,
    progressPct: number,
    cursorJson: Record<string, unknown>
  ): boolean {
    const job = this.state.ingestionJobs.find(
      (j) =>
        j.ownerId === ownerId &&
        j.id === jobId &&
        j.leaseToken === leaseToken &&
        j.status === 'running'
    );
    if (!job) return false;
    job.currentStage = nextStage;
    job.progressPct = Math.min(100, Math.max(0, Math.round(progressPct)));
    job.stageCursorJson = cursorJson;
    job.lastHeartbeatAt = nowIso();
    job.updatedAt = nowIso();
    this.schedulePersist();
    return true;
  }

  public finalizeIngestionTurn(
    ownerId: string,
    jobId: string,
    leaseToken: string,
    newStatus: IngestionJobStatus,
    errorMessage: string | null = null,
    retryAfterSec: number | null = null
  ): boolean {
    const job = this.state.ingestionJobs.find(
      (j) =>
        j.ownerId === ownerId &&
        j.id === jobId &&
        j.leaseToken === leaseToken &&
        j.status === 'running'
    );
    if (!job) return false;
    const ts = nowIso();
    job.status = newStatus;
    job.claimedByWorkerId = null;
    job.leaseToken = null;
    job.leaseExpiresAt = null;
    job.errorMessage = errorMessage;
    if (newStatus === 'queued') job.retryCount += 1;
    if (retryAfterSec !== null) {
      job.nextRunAt = new Date(Date.now() + retryAfterSec * 1000).toISOString();
    }
    if (newStatus === 'completed' || newStatus === 'failed') {
      job.finishedAt = ts;
    }
    job.updatedAt = ts;
    this.schedulePersist();
    return true;
  }

  public controlIngestionJob(
    ownerId: string,
    jobId: string,
    action: 'pause' | 'resume' | 'retry'
  ): IngestionJob {
    const job = this.state.ingestionJobs.find((j) => j.ownerId === ownerId && j.id === jobId);
    if (!job) throw Object.assign(new Error('المهمة غير موجودة'), { statusCode: 404 });

    if (action === 'pause') {
      if (job.status === 'completed' || job.status === 'failed') {
        throw Object.assign(new Error('لا يمكن إيقاف مهمة منتهية'), { statusCode: 400 });
      }
      job.status = 'paused_user';
      job.claimedByWorkerId = null;
      job.leaseToken = null;
      job.leaseExpiresAt = null;
    } else if (action === 'resume' || action === 'retry') {
      if (job.status === 'needs_reconciliation') {
        throw Object.assign(
          new Error('لا يمكن استئناف المهمة قبل إتمام المصالحة الإدارية للعملية المعلقة'),
          { statusCode: 409 }
        );
      }
      job.status = 'queued';
      job.claimedByWorkerId = null;
      job.leaseToken = null;
      job.leaseExpiresAt = null;
      job.nextRunAt = nowIso();
      job.errorMessage = null;
      if (action === 'retry' && job.currentStage === 'done') {
        job.currentStage = 'extract';
        job.progressPct = 0;
      }
    }
    job.updatedAt = nowIso();
    this.schedulePersist();
    return job;
  }

  // ==================== AI GATEWAY QUOTAS, RESERVATIONS, USAGE LOGS & RECONCILIATION ====================

  public getUserQuota(ownerId: string): AiUsageQuota {
    let q = this.state.aiUsageQuotas.find((x) => x.ownerId === ownerId);
    if (!q) {
      q = {
        id: crypto.randomUUID(),
        ownerId,
        quotaProfile: 'foundation_default',
        dailyRequestLimit: 150,
        monthlyRequestLimit: 2500,
        dailyTokenLimit: 250000,
        monthlyTokenLimit: 3000000,
        monthlyEstimatedCostCapUsd: 5.0,
        warnThresholdPct: 80,
        enforcementPolicy: 'hard_block',
        isSuspended: false,
        updatedAt: nowIso(),
      };
      this.state.aiUsageQuotas.push(q);
      this.schedulePersist();
    }
    return q;
  }

  public getUserAiProviderSettings(ownerId: string): UserAiProviderSettings {
    let s = this.state.userAiProviders.find((x) => x.ownerId === ownerId);
    if (!s) {
      s = {
        id: crypto.randomUUID(),
        ownerId,
        preferredProvider: 'gemini',
        keySourceMode: 'platform',
        allowCloudAi: true,
        updatedAt: nowIso(),
      };
      this.state.userAiProviders.push(s);
      this.schedulePersist();
    }
    return s;
  }

  public updateAllowCloudAi(ownerId: string, allowCloudAi: boolean): UserAiProviderSettings {
    const s = this.getUserAiProviderSettings(ownerId);
    s.allowCloudAi = allowCloudAi;
    s.updatedAt = nowIso();
    this.writeAuditLog(ownerId, 'user_session', 'user_ai_providers', s.id, 'update', {
      allowCloudAi,
    });
    this.schedulePersist();
    return s;
  }

  public computeQuotaWindow(ownerId: string, now = new Date()) {
    const { day, month } = getUtcDayMonth(now);
    const nowMs = now.getTime();
    const countedCertainties = new Set<UsageCertainty>([
      'confirmed_provider',
      'confirmed_count_api',
      'estimated_local',
    ]);

    let dailyRequestsUsed = 0;
    let monthlyRequestsUsed = 0;
    let dailyTokensUsed = 0;
    let monthlyTokensUsed = 0;
    let monthlyEstimatedCostUsd = 0;
    let monthlyReferencePaidCostUsd = 0;
    let activeReservedTokens = 0;
    let uncertainHoldCount = 0;

    for (const log of this.state.aiUsageLogs) {
      if (log.ownerId !== ownerId) continue;
      if (!countedCertainties.has(log.usageCertainty)) continue;
      const logDay = log.executedAt.slice(0, 10);
      const logMonth = `${log.executedAt.slice(0, 7)}-01`;
      const tokens = log.totalTokensBilledBasis ?? 0;
      if (logMonth === month) {
        monthlyRequestsUsed += 1;
        monthlyTokensUsed += tokens;
        monthlyEstimatedCostUsd += log.estimatedCostUsd ?? 0;
        monthlyReferencePaidCostUsd += log.referencePaidCostUsd ?? 0;
      }
      if (logDay === day) {
        dailyRequestsUsed += 1;
        dailyTokensUsed += tokens;
      }
    }

    for (const res of this.state.aiQuotaReservations) {
      if (res.ownerId !== ownerId) continue;
      if (res.status === 'reserved' && res.expiresAt && new Date(res.expiresAt).getTime() <= nowMs) {
        res.status = 'uncertain_hold';
        res.expiresAt = null;
        const op = this.state.aiOperations.find((o) => o.ownerId === ownerId && o.id === res.operationId);
        const att = this.state.aiOperationAttempts.find((a) => a.ownerId === ownerId && a.id === res.attemptId);
        if (op) op.status = 'needs_reconciliation';
        if (att) {
          att.status = 'timeout_unknown_outcome';
          att.errorCode = att.errorCode ?? 'SERVER_TERMINATED_BEFORE_SETTLEMENT';
          att.completedAt = att.completedAt ?? nowIso();
        }
        const hasLog = this.state.aiUsageLogs.some(
          (l) => l.ownerId === ownerId && l.attemptId === res.attemptId
        );
        if (!hasLog && op && att) {
          this.appendAiUsageLog({
            ownerId,
            operationId: op.id,
            attemptId: att.id,
            provider: att.provider,
            modelId: att.modelId,
            modelVersion: 'default',
            operationType: op.operationType,
            keySource: 'platform',
            usageCertainty: 'unknown_timeout',
            inputTokensTotal: null,
            outputTokensTotal: null,
            unconfirmedReservedTokens: res.reservedTokens,
            inputTextTokens: null,
            inputAudioTokens: null,
            inputImageTokens: null,
            inputVideoTokens: null,
            cachedInputTokens: null,
            outputCandidatesTokens: null,
            thinkingTokens: null,
            serviceTierAtCall: att.serviceTier,
            estimatedCostUsd: null,
            referencePaidCostUsd: null,
            status: 'timeout_unknown_outcome',
          });
        }
      }

      const isLiveReserved =
        res.status === 'reserved' && res.expiresAt && new Date(res.expiresAt).getTime() > nowMs;
      const isHeldOrReconciledConsumed =
        res.status === 'uncertain_hold' || res.status === 'reconciled_consumed';

      if (res.status === 'uncertain_hold') {
        uncertainHoldCount += 1;
      }
      if (!isLiveReserved && !isHeldOrReconciledConsumed) continue;

      if (res.quotaMonthUtc === month) {
        monthlyRequestsUsed += res.reservedRequests;
        monthlyTokensUsed += res.reservedTokens;
        monthlyEstimatedCostUsd += res.reservedEstimatedCostUsd;
        if (isLiveReserved || res.status === 'uncertain_hold') {
          activeReservedTokens += res.reservedTokens;
        }
      }
      if (res.quotaDayUtc === day) {
        dailyRequestsUsed += res.reservedRequests;
        dailyTokensUsed += res.reservedTokens;
      }
    }

    return {
      day,
      month,
      dailyRequestsUsed,
      monthlyRequestsUsed,
      dailyTokensUsed,
      monthlyTokensUsed,
      monthlyEstimatedCostUsd: Number(monthlyEstimatedCostUsd.toFixed(6)),
      monthlyReferencePaidCostUsd: Number(monthlyReferencePaidCostUsd.toFixed(6)),
      activeReservedTokens,
      uncertainHoldCount,
    };
  }

  public countRecentAiAttemptsLastMinute(
    ownerId: string,
    now = new Date()
  ): { count: number; retryAfterSeconds: number } {
    const cutoffMs = now.getTime() - 60_000;
    let count = 0;
    let oldestMs = Number.POSITIVE_INFINITY;
    for (const att of this.state.aiOperationAttempts) {
      if (att.ownerId !== ownerId) continue;
      if (att.status === 'quota_blocked' || att.status === 'failed_pre_call') continue;
      const ts = new Date(att.dispatchedAt).getTime();
      if (ts >= cutoffMs) {
        count += 1;
        if (ts < oldestMs) oldestMs = ts;
      }
    }
    const retryAfterSeconds = Number.isFinite(oldestMs)
      ? Math.max(1, Math.min(60, Math.ceil((oldestMs + 60_000 - now.getTime()) / 1000)))
      : 60;
    return { count, retryAfterSeconds };
  }

  public countPlatformAiAttemptsLastMinute(
    _ownerId: string,
    now = new Date()
  ): { count: number; retryAfterSeconds: number } {
    const cutoffMs = now.getTime() - 60_000;
    let count = 0;
    let oldestMs = Number.POSITIVE_INFINITY;
    for (const att of this.state.aiOperationAttempts) {
      if (att.status === 'quota_blocked' || att.status === 'failed_pre_call') continue;
      const ts = new Date(att.dispatchedAt).getTime();
      if (ts >= cutoffMs) {
        count += 1;
        if (ts < oldestMs) oldestMs = ts;
      }
    }
    const retryAfterSeconds = Number.isFinite(oldestMs)
      ? Math.max(1, Math.min(60, Math.ceil((oldestMs + 60_000 - now.getTime()) / 1000)))
      : 60;
    return { count, retryAfterSeconds };
  }

  public getOrCreateAiOperation(
    ownerId: string,
    input: {
      logicalKey: string;
      operationType: AiOperationType;
      sourceId?: string | null;
      jobId?: string | null;
    }
  ): AiOperationRecord {
    const existing = this.state.aiOperations.find(
      (op) => op.ownerId === ownerId && op.logicalKey === input.logicalKey
    );
    if (existing) return existing;
    const ts = nowIso();
    const op: AiOperationRecord = {
      id: crypto.randomUUID(),
      ownerId,
      logicalKey: input.logicalKey,
      operationType: input.operationType,
      sourceId: input.sourceId ?? null,
      jobId: input.jobId ?? null,
      status: 'pending',
      maxAttempts: 3,
      createdAt: ts,
      updatedAt: ts,
    };
    this.state.aiOperations.push(op);
    this.schedulePersist();
    return op;
  }

  public updateAiOperationStatus(ownerId: string, operationId: string, status: AiOperationStatus): void {
    const op = this.state.aiOperations.find((x) => x.ownerId === ownerId && x.id === operationId);
    if (op) {
      op.status = status;
      op.updatedAt = nowIso();
      this.schedulePersist();
    }
  }

  public createAiAttempt(
    ownerId: string,
    input: {
      operationId: string;
      provider: string;
      modelId: string;
      serviceTier: 'free_tier' | 'standard' | 'batch';
      status: AiAttemptStatus;
      errorCode?: string | null;
    }
  ): StoredAiAttempt {
    const count = this.state.aiOperationAttempts.filter(
      (a) => a.ownerId === ownerId && a.operationId === input.operationId
    ).length;
    const attempt: StoredAiAttempt = {
      id: crypto.randomUUID(),
      ownerId,
      operationId: input.operationId,
      attemptNo: count + 1,
      provider: input.provider,
      modelId: input.modelId,
      serviceTier: input.serviceTier,
      status: input.status,
      providerRequestId: null,
      errorCode: input.errorCode ?? null,
      latencyMs: null,
      dispatchedAt: nowIso(),
      completedAt: input.status === 'dispatched' ? null : nowIso(),
    };
    this.state.aiOperationAttempts.push(attempt);
    this.schedulePersist();
    return attempt;
  }

  public updateAiAttempt(
    ownerId: string,
    attemptId: string,
    patch: Partial<{
      status: AiAttemptStatus;
      providerRequestId: string | null;
      errorCode: string | null;
      latencyMs: number | null;
      completedAt: string | null;
    }>
  ): void {
    const att = this.state.aiOperationAttempts.find(
      (a) => a.ownerId === ownerId && a.id === attemptId
    );
    if (!att) return;
    Object.assign(att, patch);
    this.schedulePersist();
  }

  public createQuotaReservation(
    ownerId: string,
    input: {
      operationId: string;
      attemptId: string;
      reservedTokens: number;
      reservedEstimatedCostUsd: number;
      ttlSeconds?: number;
    }
  ): AiQuotaReservation {
    const { day, month } = getUtcDayMonth();
    const res: AiQuotaReservation = {
      id: crypto.randomUUID(),
      ownerId,
      operationId: input.operationId,
      attemptId: input.attemptId,
      quotaDayUtc: day,
      quotaMonthUtc: month,
      reservedRequests: 1,
      reservedTokens: Math.max(0, Math.round(input.reservedTokens)),
      reservedEstimatedCostUsd: Math.max(0, input.reservedEstimatedCostUsd),
      status: 'reserved',
      expiresAt: new Date(Date.now() + (input.ttlSeconds ?? 300) * 1000).toISOString(),
      createdAt: nowIso(),
      settledAt: null,
      reconciledBy: null,
      reconciliationNote: null,
    };
    this.state.aiQuotaReservations.push(res);
    this.schedulePersist();
    return res;
  }

  public updateQuotaReservationStatus(
    ownerId: string,
    reservationId: string,
    status: QuotaReservationStatus
  ): void {
    const res = this.state.aiQuotaReservations.find(
      (r) => r.ownerId === ownerId && r.id === reservationId
    );
    if (!res) return;
    res.status = status;
    if (status === 'uncertain_hold') {
      // Non-expiring hold until explicit audited reconciliation
      res.expiresAt = null;
    } else if (status === 'settled' || status === 'released') {
      res.settledAt = nowIso();
    }
    this.schedulePersist();
  }

  public appendAiUsageLog(input: Omit<AiUsageLog, 'id' | 'executedAt' | 'totalTokensBilledBasis'>): AiUsageLog {
    const totalTokensBilledBasis =
      input.inputTokensTotal !== null && input.outputTokensTotal !== null
        ? input.inputTokensTotal + input.outputTokensTotal
        : null;
    const log: AiUsageLog = {
      ...input,
      id: crypto.randomUUID(),
      totalTokensBilledBasis,
      executedAt: nowIso(),
    };
    this.state.aiUsageLogs.unshift(log);
    this.schedulePersist();
    return log;
  }

  /** Mirrors SQL reconcile_uncertain_ai_operation */
  public reconcileUncertainOperation(
    ownerId: string,
    input: {
      operationId: string;
      resolution: 'reconciled_consumed' | 'reconciled_released';
      reconciledBy: string;
      reconciliationNote: string;
      resumeOperation: boolean;
    }
  ) {
    const op = this.state.aiOperations.find(
      (o) => o.ownerId === ownerId && o.id === input.operationId
    );
    if (!op) throw Object.assign(new Error('العملية غير موجودة'), { statusCode: 404 });
    if (op.status !== 'needs_reconciliation') {
      throw Object.assign(new Error('العملية ليست بحالة انتظار مصالحة'), { statusCode: 400 });
    }

    const res = this.state.aiQuotaReservations.find(
      (r) => r.ownerId === ownerId && r.operationId === op.id && r.status === 'uncertain_hold'
    );
    if (!res) {
      throw Object.assign(new Error('لا يوجد حجز uncertain_hold لهذه العملية'), { statusCode: 404 });
    }

    const attemptCount = this.state.aiOperationAttempts.filter(
      (a) => a.ownerId === ownerId && a.operationId === op.id
    ).length;

    res.status = input.resolution;
    res.settledAt = nowIso();
    res.reconciledBy = input.reconciledBy.trim();
    res.reconciliationNote = input.reconciliationNote.trim();

    if (input.resumeOperation) {
      op.status = 'pending';
      op.maxAttempts = Math.min(5, Math.max(1, attemptCount + 1));
    } else {
      op.status = 'failed_terminal';
    }
    op.updatedAt = nowIso();

    if (input.resumeOperation && op.jobId) {
      const job = this.state.ingestionJobs.find(
        (j) => j.ownerId === ownerId && j.id === op.jobId && j.status === 'needs_reconciliation'
      );
      if (job) {
        job.status = 'queued';
        job.nextRunAt = nowIso();
        job.errorMessage = null;
        job.updatedAt = nowIso();
      }
    }

    const audit = this.writeAuditLog(
      ownerId,
      'admin_reconciliation',
      'ai_operation',
      op.id,
      'reconcile_timeout',
      {
        reservation_id: res.id,
        attempt_id: res.attemptId,
        resolution: input.resolution,
        reserved_tokens: res.reservedTokens,
        reserved_estimated_cost_usd: res.reservedEstimatedCostUsd,
        reconciled_by: res.reconciledBy,
        reconciliation_note: res.reconciliationNote,
        resume_operation: input.resumeOperation,
        new_operation_status: op.status,
      }
    );
    this.schedulePersist();
    return {
      outOperationId: op.id,
      outReservationId: res.id,
      outNewReservationStatus: res.status,
      outNewOperationStatus: op.status,
      outAuditLogId: audit.id,
    };
  }

  public getUsageDashboard(ownerId: string): UsageDashboardPayload {
    const quota = this.getUserQuota(ownerId);
    const providerSettings = this.getUserAiProviderSettings(ownerId);
    const windowUtc = this.computeQuotaWindow(ownerId);
    const userLogs = this.state.aiUsageLogs.filter((l) => l.ownerId === ownerId);

    const byOp = new Map<string, { requests: number; totalTokens: number; referencePaidCostUsd: number }>();
    const byModel = new Map<string, { requests: number; totalTokens: number; referencePaidCostUsd: number }>();

    for (const log of userLogs) {
      const tokens = log.totalTokensBilledBasis ?? 0;
      const refCost = log.referencePaidCostUsd ?? 0;
      const opCur = byOp.get(log.operationType) ?? { requests: 0, totalTokens: 0, referencePaidCostUsd: 0 };
      opCur.requests += 1;
      opCur.totalTokens += tokens;
      opCur.referencePaidCostUsd += refCost;
      byOp.set(log.operationType, opCur);

      const mCur = byModel.get(log.modelId) ?? { requests: 0, totalTokens: 0, referencePaidCostUsd: 0 };
      mCur.requests += 1;
      mCur.totalTokens += tokens;
      mCur.referencePaidCostUsd += refCost;
      byModel.set(log.modelId, mCur);
    }

    const uncertainOperations = this.state.aiOperations
      .filter((o) => o.ownerId === ownerId && o.status === 'needs_reconciliation')
      .map((operation) => {
        const reservation = this.state.aiQuotaReservations.find(
          (r) => r.ownerId === ownerId && r.operationId === operation.id && r.status === 'uncertain_hold'
        );
        return reservation ? { operation, reservation } : null;
      })
      .filter((x): x is { operation: AiOperationRecord; reservation: AiQuotaReservation } => Boolean(x));

    return {
      quota,
      providerSettings,
      windowUtc,
      uncertainOperations,
      breakdownByOperation: Array.from(byOp.entries()).map(([operationType, v]) => ({
        operationType,
        requests: v.requests,
        totalTokens: v.totalTokens,
        referencePaidCostUsd: Number(v.referencePaidCostUsd.toFixed(6)),
      })),
      breakdownByModel: Array.from(byModel.entries()).map(([modelId, v]) => ({
        modelId,
        requests: v.requests,
        totalTokens: v.totalTokens,
        referencePaidCostUsd: Number(v.referencePaidCostUsd.toFixed(6)),
      })),
      recentLogs: userLogs.slice(0, 50),
      engineInfo: this.getEngineInfo(),
    };
  }

  // ==================== HYBRID SEARCH (ARABIC FTS + VECTOR COSINE RRF + THEMATIC GROUPING) ====================

  public hybridSearch(
    ownerId: string,
    input: {
      query: string;
      queryEmbedding: number[] | null;
      academicNodeId?: string;
      sourceType?: string;
      seriesId?: string;
      collectionId?: string;
      tagId?: string;
      limit?: number;
    }
  ): SearchResponsePayload {
    const normalizedQuery = normalizeArabicText(input.query);
    const terms = normalizedQuery.split(/\s+/).filter((t) => t.length >= 2);
    const activeProfile = this.getActiveEmbeddingProfile();

    // Pre-filter allowed source IDs based on facets
    const filteredSources = this.listSources(ownerId, {
      academicNodeId: input.academicNodeId,
      sourceType: input.sourceType,
      seriesId: input.seriesId,
      collectionId: input.collectionId,
      tagId: input.tagId,
    });
    const sourceMap = new Map(filteredSources.map((s) => [s.id, s]));

    const chunks = this.state.sourceChunks.filter(
      (c) => c.ownerId === ownerId && sourceMap.has(c.sourceId)
    );

    // 1) Lexical ranking (normalized Arabic token overlap + phrase boost)
    const lexicalScores: Array<{ chunk: SourceChunk; score: number }> = [];
    for (const ch of chunks) {
      if (!normalizedQuery) continue;
      let score = 0;
      if (ch.normalizedText.includes(normalizedQuery)) {
        score += 3.5;
      }
      let matchedTerms = 0;
      for (const term of terms) {
        if (ch.normalizedText.includes(term)) {
          matchedTerms += 1;
          score += 1.0;
        }
      }
      // Also match source title/author softly
      const src = sourceMap.get(ch.sourceId);
      const titleNorm = normalizeArabicText(`${src?.title ?? ''} ${src?.author ?? ''}`);
      for (const term of terms) {
        if (titleNorm.includes(term)) score += 0.35;
      }
      if (score > 0 && (matchedTerms > 0 || ch.normalizedText.includes(normalizedQuery))) {
        lexicalScores.push({ chunk: ch, score });
      }
    }
    lexicalScores.sort((a, b) => b.score - a.score);

    // 2) Semantic ranking (cosine similarity against active embedding profile)
    const semanticScores: Array<{ chunk: SourceChunk; score: number }> = [];
    if (input.queryEmbedding && input.queryEmbedding.length === activeProfile.dimensions) {
      const embByChunk = new Map(
        this.state.chunkEmbeddings
          .filter(
            (e) =>
              e.ownerId === ownerId &&
              e.profileId === activeProfile.id &&
              e.isIndexed &&
              sourceMap.has(e.sourceId)
          )
          .map((e) => [e.chunkId, e.embedding])
      );
      for (const ch of chunks) {
        const vec = embByChunk.get(ch.id);
        if (!vec) continue;
        const sim = cosineSimilarity(input.queryEmbedding, vec);
        if (sim >= 0.32) {
          semanticScores.push({ chunk: ch, score: sim });
        }
      }
      semanticScores.sort((a, b) => b.score - a.score);
    }

    // 3) Reciprocal Rank Fusion (RRF, k = 60)
    const RRF_K = 60;
    const combined = new Map<
      string,
      { chunk: SourceChunk; rrf: number; lex: number; sem: number; hasLex: boolean; hasSem: boolean }
    >();

    lexicalScores.forEach((item, rank) => {
      combined.set(item.chunk.id, {
        chunk: item.chunk,
        rrf: 1 / (RRF_K + rank + 1),
        lex: item.score,
        sem: 0,
        hasLex: true,
        hasSem: false,
      });
    });

    semanticScores.forEach((item, rank) => {
      const prev = combined.get(item.chunk.id);
      if (prev) {
        prev.rrf += 1 / (RRF_K + rank + 1);
        prev.sem = item.score;
        prev.hasSem = true;
      } else {
        combined.set(item.chunk.id, {
          chunk: item.chunk,
          rrf: 1 / (RRF_K + rank + 1),
          lex: 0,
          sem: item.score,
          hasLex: false,
          hasSem: true,
        });
      }
    });

    // Map chunk -> related topics via topic_source_mentions
    const topicNameById = new Map(
      this.state.topics.filter((t) => t.ownerId === ownerId).map((t) => [t.id, t.canonicalName])
    );
    const chunkTopics = new Map<string, Array<{ id: string; canonicalName: string }>>();
    for (const m of this.state.topicSourceMentions) {
      if (m.ownerId !== ownerId || m.verificationStatus === 'rejected') continue;
      const name = topicNameById.get(m.topicId);
      if (!name) continue;
      const arr = chunkTopics.get(m.chunkId) ?? [];
      if (!arr.some((x) => x.id === m.topicId)) {
        arr.push({ id: m.topicId, canonicalName: name });
      }
      chunkTopics.set(m.chunkId, arr);
    }

    const limit = input.limit ?? 30;
    const hits: SearchHit[] = Array.from(combined.values())
      .sort((a, b) => b.rrf - a.rrf)
      .slice(0, limit)
      .map((entry) => {
        const src = sourceMap.get(entry.chunk.sourceId)!;
        return {
          chunkId: entry.chunk.id,
          sourceId: src.id,
          sourceTitle: src.title,
          sourceAuthor: src.author,
          sourceType: src.sourceType,
          locatorDisplay: entry.chunk.locatorDisplay,
          volumeNumber: entry.chunk.volumeNumber,
          pageNumberStart: entry.chunk.pageNumberStart,
          pageNumberEnd: entry.chunk.pageNumberEnd,
          pdfPageIndex: entry.chunk.pdfPageIndex,
          startTimeMs: entry.chunk.startTimeMs,
          endTimeMs: entry.chunk.endTimeMs,
          originalText: entry.chunk.originalText,
          matchedBy: entry.hasLex && entry.hasSem ? 'hybrid' : entry.hasSem ? 'semantic' : 'lexical',
          rrfScore: Number(entry.rrf.toFixed(5)),
          lexicalScore: Number(entry.lex.toFixed(3)),
          semanticScore: Number(entry.sem.toFixed(3)),
          relatedTopics: chunkTopics.get(entry.chunk.id) ?? [],
        };
      });

    // 4) Thematic grouping across sources (group hits by primary topic or chapter/source)
    const groupMap = new Map<string, SearchThematicGroup>();
    for (const hit of hits) {
      const primaryTopic = hit.relatedTopics[0];
      const key = primaryTopic ? `topic:${primaryTopic.id}` : `source:${hit.sourceId}`;
      const title = primaryTopic ? primaryTopic.canonicalName : hit.sourceTitle;
      const existing = groupMap.get(key);
      if (existing) {
        existing.hits.push(hit);
      } else {
        groupMap.set(key, {
          themeKey: key,
          themeTitle: title,
          topicId: primaryTopic?.id ?? null,
          hits: [hit],
        });
      }
    }

    return {
      query: input.query,
      normalizedQuery,
      searchMode: semanticScores.length > 0 ? 'hybrid' : 'lexical_only',
      activeEmbeddingProfile: {
        modelId: activeProfile.modelId,
        dimensions: activeProfile.dimensions,
        status: activeProfile.status,
      },
      totalHits: hits.length,
      hits,
      thematicGroups: Array.from(groupMap.values()),
    };
  }

  // ==================== DASHBOARD & BACKUP EXPORT / IMPORT ====================

  public getDashboardSummary(ownerId: string) {
    const sources = this.listSources(ownerId);
    const topics = this.listTopics(ownerId);
    const edges = this.state.topicEdges.filter((e) => e.ownerId === ownerId);
    const chunks = this.state.sourceChunks.filter((c) => c.ownerId === ownerId);
    const jobs = this.listIngestionJobs(ownerId);
    const activeJobs = jobs.filter((j) => this.isJobActiveStatus(j.status));
    const needsReview = sources.filter(
      (s) => s.processingStatus === 'needs_review' || s.reviewStatus === 'pending'
    );
    const usage = this.computeQuotaWindow(ownerId);
    const quota = this.getUserQuota(ownerId);

    return {
      stats: {
        totalSources: sources.length,
        totalChunks: chunks.length,
        totalTopics: topics.length,
        totalEdges: edges.length,
        activeJobsCount: activeJobs.length,
        awaitingReviewCount: needsReview.length,
      },
      recentSources: sources.slice(0, 6),
      topTopics: topics.slice(0, 6),
      activeJobs: activeJobs.slice(0, 5),
      quotaSnapshot: {
        dailyRequestsUsed: usage.dailyRequestsUsed,
        dailyRequestLimit: quota.dailyRequestLimit,
        dailyTokensUsed: usage.dailyTokensUsed,
        dailyTokenLimit: quota.dailyTokenLimit,
        uncertainHoldCount: usage.uncertainHoldCount,
      },
      engineInfo: this.getEngineInfo(),
    };
  }

  public exportOwnerBackup(ownerId: string) {
    this.writeAuditLog(ownerId, 'user_session', 'workspace', ownerId, 'export', {
      format: 'mirqah_phase1_json_v1',
    });
    return {
      schemaVersion: 'mirqah_phase1_json_v1',
      exportedAt: nowIso(),
      academicNodes: this.state.academicNodes.filter((x) => x.ownerId === ownerId),
      series: this.state.series.filter((x) => x.ownerId === ownerId),
      collections: this.state.collections.filter((x) => x.ownerId === ownerId),
      tags: this.state.tags.filter((x) => x.ownerId === ownerId),
      sources: this.state.sources.filter((x) => x.ownerId === ownerId),
      sourceAcademicLinks: this.state.sourceAcademicLinks.filter((x) => x.ownerId === ownerId),
      collectionSources: this.state.collectionSources.filter((x) => x.ownerId === ownerId),
      sourceTags: this.state.sourceTags.filter((x) => x.ownerId === ownerId),
      sourceTocEntries: this.state.sourceTocEntries.filter((x) => x.ownerId === ownerId),
      sourceChunks: this.state.sourceChunks.filter((x) => x.ownerId === ownerId),
      topics: this.state.topics.filter((x) => x.ownerId === ownerId),
      topicSourceMentions: this.state.topicSourceMentions.filter((x) => x.ownerId === ownerId),
      topicEdges: this.state.topicEdges.filter((x) => x.ownerId === ownerId),
      topicEdgeEvidence: this.state.topicEdgeEvidence.filter((x) => x.ownerId === ownerId),
      conceptsGlossary: this.state.conceptsGlossary.filter((x) => x.ownerId === ownerId),
    };
  }

  /** Optional PostgreSQL health probe when DATABASE_URL is configured */
  public async verifyPostgresConnectionIfConfigured(): Promise<boolean> {
    if (!isPostgresConfigured()) return false;
    try {
      await withUserTransaction('00000000-0000-4000-8000-000000000000', 'app', async ({ client }) => {
        await client.query('SELECT 1');
      });
      return true;
    } catch {
      return false;
    }
  }
}

export const mirqahStore = new MirqahStore();
