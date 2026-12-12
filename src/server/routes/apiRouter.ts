import crypto from 'crypto';
import express, { type NextFunction, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import {
  hashPassword,
  requireAuth,
  signSessionToken,
  verifyPassword,
  type AuthenticatedRequest,
} from '../auth/authService.js';
import { activeStore as mirqahStore } from '../store/store.js';
import { objectStorage } from '../storage/objectStoragePort.js';
import { chunkSegments, sha256Buffer, validateSafeExternalUrl } from '../utils/arabic.js';
import {
  AI_OPERATION_TIMEOUT_MS,
  AiGatewayError,
  embedTextThroughGateway,
  executeViaAiGateway,
} from '../ai/aiGateway.js';
import { GEMINI_MODELS, getGeminiApiKey, getGeminiClient } from '../ai/geminiClient.js';
import { checkDatabaseHealth } from '../../db/connection.js';
import type { SourceType } from '../../shared/types.js';
import {
  classifyPageKind,
  evaluateSourceReviewGate,
  extractPrintedPageNumber,
  normalizeArabicPresentationForms,
  scoreArabicTextQuality,
  STRICT_LITERAL_OCR_PROMPT,
} from '../../shared/arabicPdfCleanup.js';

const router = express.Router();

const ALLOWED_EXTENSIONS = new Set([
  'pdf',
  'docx',
  'pptx',
  'epub',
  'txt',
  'md',
  'html',
  'png',
  'jpg',
  'jpeg',
  'webp',
  'mp3',
  'wav',
  'm4a',
  'ogg',
  'webm',
]);

const ALLOWED_MIME_PREFIXES = ['image/', 'audio/', 'text/'];
const ALLOWED_EXACT_MIMES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/epub+zip',
  'application/octet-stream',
]);

function decodeMulterFilename(raw: string): string {
  if (!raw) return 'document';
  try {
    // Multer decodes multipart header filenames as latin1; recover UTF-8 for Arabic/Unicode names
    if (/[\u0080-\u00FF]/.test(raw) && !/[\u0600-\u06FF]/.test(raw)) {
      const decoded = Buffer.from(raw, 'latin1').toString('utf8');
      if (!decoded.includes('\uFFFD')) {
        return decoded;
      }
    }
  } catch {
    // Fallback to raw filename
  }
  return raw;
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 25 * 1024 * 1024, // 25 MB per file
    files: 10,
  },
  fileFilter: (_req, file, cb) => {
    const cleanName = decodeMulterFilename(file.originalname);
    const ext = cleanName.includes('.') ? cleanName.split('.').pop()?.toLowerCase() ?? '' : '';
    const mime = (file.mimetype ?? '').toLowerCase();
    const mimeAllowed =
      ALLOWED_EXACT_MIMES.has(mime) || ALLOWED_MIME_PREFIXES.some((p) => mime.startsWith(p));
    if (ALLOWED_EXTENSIONS.has(ext) || (mimeAllowed && (ext === '' || mime !== 'application/octet-stream'))) {
      cb(null, true);
    } else {
      cb(new Error(`صيغة الملف غير مدعومة: .${ext || mime || 'unknown'}`));
    }
  },
});

function inferSourceTypeFromFile(filename: string, mimeType: string): SourceType {
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  const mime = mimeType.toLowerCase();
  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp'].includes(ext)) return 'image_scan';
  if (mime.startsWith('audio/') || ['mp3', 'wav', 'm4a', 'ogg', 'webm'].includes(ext)) return 'audio_lecture';
  if (ext === 'pptx') return 'slides';
  if (ext === 'pdf' || ext === 'epub') return 'book';
  return 'document';
}

function handleError(err: unknown, res: Response): void {
  if (err instanceof z.ZodError) {
    res.status(400).json({
      error: 'بيانات غير صالحة',
      details: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
    });
    return;
  }
  if (err instanceof AiGatewayError) {
    res.status(err.statusCode).json({ error: err.message, code: err.code });
    return;
  }
  const e = err as { statusCode?: number; message?: string; duplicateSourceId?: string; code?: string };
  let status = e?.statusCode && e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 500;
  let message = e?.message || 'حدث خطأ غير متوقع في الخادم';
  if (status === 500 && e?.code) {
    if (e.code === '22P02') {
      status = 400;
      message = 'معرّف غير صالح';
    } else if (e.code === '23505') {
      status = 409;
      message = 'يوجد سجل مطابق بالفعل';
    } else if (e.code === '23503') {
      status = 400;
      message = 'المرجع المرتبط غير موجود أو لا ينتمي لهذا الحساب';
    } else if (e.code === '23514' || e.code === 'P0001') {
      status = 400;
    }
  }
  res.status(status).json({
    error: status === 500 ? 'حدث خطأ غير متوقع في الخادم' : message,
    ...(e?.duplicateSourceId ? { duplicateSourceId: e.duplicateSourceId } : {}),
  });
}

// ==================== HEALTH ====================

router.get('/health', async (_req, res) => {
  const postgres = await checkDatabaseHealth();
  res.json({
    status: 'ok',
    engine: mirqahStore.getEngineInfo(),
    postgres: {
      configured: postgres.configured,
      connected: postgres.connected,
      serverVersion: postgres.serverVersion,
      pgvectorVersion: postgres.pgvectorVersion,
      rolesReady: postgres.connected && postgres.rolesMissing.length === 0,
      tablesReady: postgres.connected && postgres.tablesMissing.length === 0,
      tablesPresentCount: postgres.tablesPresentCount,
      tablesExpectedCount: postgres.tablesExpectedCount,
      rlsForcedTablesCount: postgres.rlsForcedTablesCount,
    },
  });
});

// ==================== AUTH ====================

const registerSchema = z.object({
  email: z.string().email('بريد إلكتروني غير صالح'),
  password: z.string().min(8, 'كلمة المرور يجب أن تكون 8 أحرف على الأقل'),
  displayName: z.string().min(2, 'الاسم مطلوب').max(80),
  preferredLocale: z.enum(['ar', 'en']).optional(),
  seedSampleCorpus: z.boolean().optional(),
});

router.post('/auth/register', async (req, res) => {
  try {
    const body = registerSchema.parse(req.body);
    const passwordHash = await hashPassword(body.password);
    const user = await mirqahStore.createUser({
      email: body.email,
      passwordHash,
      displayName: body.displayName,
      preferredLocale: body.preferredLocale ?? 'ar',
    });
    if (body.seedSampleCorpus) {
      await mirqahStore.seedStarterScholarlyCorpus(user.id);
    }
    const token = signSessionToken(user.id);
    res.status(201).json({
      token,
      user: {
        id: user.id,
        email: user.email,
        displayName: user.displayName,
        preferredLocale: user.preferredLocale,
        preferredTheme: user.preferredTheme,
        createdAt: user.createdAt,
      },
    });
  } catch (err) {
    handleError(err, res);
  }
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

router.post('/auth/login', async (req, res) => {
  try {
    const body = loginSchema.parse(req.body);
    const user = await mirqahStore.findUserByEmail(body.email);
    if (!user) {
      res.status(401).json({ error: 'بيانات الدخول غير صحيحة' });
      return;
    }
    const ok = await verifyPassword(body.password, user.passwordHash);
    if (!ok) {
      res.status(401).json({ error: 'بيانات الدخول غير صحيحة' });
      return;
    }
    const token = signSessionToken(user.id);
    res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        displayName: user.displayName,
        preferredLocale: user.preferredLocale,
        preferredTheme: user.preferredTheme,
        createdAt: user.createdAt,
      },
    });
  } catch (err) {
    handleError(err, res);
  }
});

router.get('/auth/me', requireAuth, (req: AuthenticatedRequest, res) => {
  res.json({ user: req.verifiedUser });
});

router.patch('/auth/preferences', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const schema = z.object({
      displayName: z.string().min(2).max(80).optional(),
      preferredLocale: z.enum(['ar', 'en']).optional(),
      preferredTheme: z.enum(['light', 'dark']).optional(),
    });
    const patch = schema.parse(req.body);
    const user = await mirqahStore.updateUserPreferences(req.verifiedUserId!, patch);
    res.json({ user });
  } catch (err) {
    handleError(err, res);
  }
});

router.post('/workspace/seed-sample', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const result = await mirqahStore.seedStarterScholarlyCorpus(req.verifiedUserId!);
    res.json(result);
  } catch (err) {
    handleError(err, res);
  }
});

// ==================== DASHBOARD ====================

router.get('/dashboard', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    res.json(await mirqahStore.getDashboardSummary(req.verifiedUserId!));
  } catch (err) {
    handleError(err, res);
  }
});

// ==================== ACADEMIC HIERARCHY ====================

router.get('/academic-nodes', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    res.json({ nodes: await mirqahStore.listAcademicNodes(req.verifiedUserId!) });
  } catch (err) {
    handleError(err, res);
  }
});

router.post('/academic-nodes', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const schema = z.object({
      parentId: z.string().uuid().nullable().optional(),
      levelType: z.enum([
        'institution',
        'discipline',
        'branch',
        'year',
        'stage',
        'course',
        'unit',
        'topic',
      ]),
      title: z.string().min(1).max(160),
      titleEn: z.string().max(160).nullable().optional(),
      description: z.string().max(1000).nullable().optional(),
      sortOrder: z.number().int().min(0).max(9999).optional(),
    });
    const body = schema.parse(req.body);
    const node = await mirqahStore.createAcademicNode(req.verifiedUserId!, body);
    res.status(201).json({ node });
  } catch (err) {
    handleError(err, res);
  }
});

router.patch('/academic-nodes/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const schema = z.object({
      parentId: z.string().uuid().nullable().optional(),
      levelType: z
        .enum(['institution', 'discipline', 'branch', 'year', 'stage', 'course', 'unit', 'topic'])
        .optional(),
      title: z.string().min(1).max(160).optional(),
      titleEn: z.string().max(160).nullable().optional(),
      description: z.string().max(1000).nullable().optional(),
      sortOrder: z.number().int().min(0).max(9999).optional(),
    });
    const body = schema.parse(req.body);
    const node = await mirqahStore.updateAcademicNode(req.verifiedUserId!, String(req.params.id), body);
    res.json({ node });
  } catch (err) {
    handleError(err, res);
  }
});

router.delete('/academic-nodes/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const result = await mirqahStore.deleteAcademicNode(req.verifiedUserId!, String(req.params.id));
    res.json(result);
  } catch (err) {
    handleError(err, res);
  }
});

// ==================== SERIES, COLLECTIONS, TAGS ====================

router.get('/series', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    res.json({ series: await mirqahStore.listSeries(req.verifiedUserId!) });
  } catch (err) {
    handleError(err, res);
  }
});

router.post('/series', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const schema = z.object({
      title: z.string().min(1).max(200),
      author: z.string().max(160).nullable().optional(),
      publisher: z.string().max(160).nullable().optional(),
      totalVolumes: z.number().int().positive().nullable().optional(),
      notes: z.string().max(1000).nullable().optional(),
    });
    const rec = await mirqahStore.createSeries(req.verifiedUserId!, schema.parse(req.body));
    res.status(201).json({ series: rec });
  } catch (err) {
    handleError(err, res);
  }
});

router.delete('/series/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    await mirqahStore.deleteSeries(req.verifiedUserId!, String(req.params.id));
    res.json({ deleted: true });
  } catch (err) {
    handleError(err, res);
  }
});

router.get('/collections', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    res.json({ collections: await mirqahStore.listCollections(req.verifiedUserId!) });
  } catch (err) {
    handleError(err, res);
  }
});

router.post('/collections', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const schema = z.object({
      name: z.string().min(1).max(160),
      parentCollectionId: z.string().uuid().nullable().optional(),
      description: z.string().max(1000).nullable().optional(),
    });
    const rec = await mirqahStore.createCollection(req.verifiedUserId!, schema.parse(req.body));
    res.status(201).json({ collection: rec });
  } catch (err) {
    handleError(err, res);
  }
});

router.delete('/collections/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    await mirqahStore.deleteCollection(req.verifiedUserId!, String(req.params.id));
    res.json({ deleted: true });
  } catch (err) {
    handleError(err, res);
  }
});

router.get('/tags', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    res.json({ tags: await mirqahStore.listTags(req.verifiedUserId!) });
  } catch (err) {
    handleError(err, res);
  }
});

// ==================== LIBRARY SOURCES ====================

router.get('/library/sources', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const sources = await mirqahStore.listSources(req.verifiedUserId!, {
      sourceType: typeof req.query.sourceType === 'string' ? req.query.sourceType : undefined,
      academicNodeId:
        typeof req.query.academicNodeId === 'string' ? req.query.academicNodeId : undefined,
      seriesId: typeof req.query.seriesId === 'string' ? req.query.seriesId : undefined,
      collectionId:
        typeof req.query.collectionId === 'string' ? req.query.collectionId : undefined,
      tagId: typeof req.query.tagId === 'string' ? req.query.tagId : undefined,
      reviewStatus:
        typeof req.query.reviewStatus === 'string' ? req.query.reviewStatus : undefined,
      privacyMode: typeof req.query.privacyMode === 'string' ? req.query.privacyMode : undefined,
      query: typeof req.query.q === 'string' ? req.query.q : undefined,
    });
    res.json({ sources });
  } catch (err) {
    handleError(err, res);
  }
});

router.get('/library/sources/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const sourceId = String(req.params.id);
    const source = await mirqahStore.getSourceById(req.verifiedUserId!, sourceId);
    if (!source) {
      res.status(404).json({ error: 'المصدر غير موجود' });
      return;
    }
    const [chunks, toc, allJobs] = await Promise.all([
      mirqahStore.listSourceChunks(req.verifiedUserId!, sourceId),
      mirqahStore.listSourceToc(req.verifiedUserId!, sourceId),
      mirqahStore.listIngestionJobs(req.verifiedUserId!),
    ]);
    const jobs = allJobs.filter((j) => j.sourceId === sourceId);
    const reviewGate = evaluateSourceReviewGate({
      chunks,
      extractionMeta: source.aiReportJson?.extractionMeta ?? null,
      totalPages: source.totalPages,
    });
    res.json({ source, chunks, toc, jobs, reviewGate });
  } catch (err) {
    handleError(err, res);
  }
});

const ocrPageSchema = z.object({
  imageBase64: z.string().min(40).max(3_800_000),
  mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp']).default('image/jpeg'),
  pdfPageIndex: z.number().int().positive().max(20_000).optional(),
  sourceKey: z.string().max(120).optional(),
});

router.post('/library/sources/ocr-page', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const body = ocrPageSchema.parse(req.body);
    const ownerId = req.verifiedUserId!;
    const cleanBase64 = body.imageBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '').trim();
    const imgHash = sha256Buffer(cleanBase64).slice(0, 16);

    const ocrText = await executeViaAiGateway<string>({
      verifiedUserId: ownerId,
      logicalKey: `ocr-page:${ownerId}:${body.sourceKey ?? imgHash}:p${body.pdfPageIndex ?? 0}:${imgHash}`,
      operationType: 'ocr',
      modelId: GEMINI_MODELS.FAST_LITE,
      estimatedInputTokens: 1200,
      estimatedOutputTokens: 1400,
      timeoutMs: AI_OPERATION_TIMEOUT_MS.ocr,
      execute: async (signal) => {
        const ai = getGeminiClient();
        const response = await ai.models.generateContent({
          model: GEMINI_MODELS.FAST_LITE,
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType: body.mimeType,
                  data: cleanBase64,
                },
              },
              {
                text: STRICT_LITERAL_OCR_PROMPT,
              },
            ],
          },
          config: {
            abortSignal: signal,
          },
        });
        return {
          result: normalizeArabicPresentationForms(response.text?.trim() ?? ''),
          usageMetadata: response.usageMetadata,
        };
      },
    });

    const quality = scoreArabicTextQuality(ocrText);
    const pageClass = classifyPageKind(ocrText, body.pdfPageIndex ?? null, null);
    const printedPageNumber = extractPrintedPageNumber(ocrText, null);

    res.json({
      text: ocrText,
      quality,
      pageKind: pageClass.kind,
      parsedTocEntries: pageClass.parsedTocEntries,
      printedPageNumber,
    });
  } catch (err) {
    handleError(err, res);
  }
});

router.post(
  '/library/sources/upload',
  requireAuth,
  (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    upload.array('files', 10)(req, res, (err) => {
      if (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر رفع الملفات' });
        return;
      }
      next();
    });
  },
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const files = (req.files as Express.Multer.File[] | undefined) ?? [];
      if (files.length === 0) {
        res.status(400).json({ error: 'يرجى اختيار ملف واحد على الأقل للرفع' });
        return;
      }

      const ownerId = req.verifiedUserId!;
      const privacyMode = req.body.privacyMode === 'local_only_no_ai' ? 'local_only_no_ai' : 'standard';
      const author = typeof req.body.author === 'string' ? req.body.author : null;
      const publisher = typeof req.body.publisher === 'string' ? req.body.publisher : null;
      const seriesId = typeof req.body.seriesId === 'string' && req.body.seriesId ? req.body.seriesId : null;
      const volumeNumber = req.body.volumeNumber ? Number(req.body.volumeNumber) : null;
      const volumeLabel = typeof req.body.volumeLabel === 'string' ? req.body.volumeLabel : null;
      const academicNodeIds =
        typeof req.body.academicNodeIds === 'string' && req.body.academicNodeIds
          ? req.body.academicNodeIds.split(',').filter(Boolean)
          : [];
      const collectionIds =
        typeof req.body.collectionIds === 'string' && req.body.collectionIds
          ? req.body.collectionIds.split(',').filter(Boolean)
          : [];
      const tagNames =
        typeof req.body.tags === 'string' && req.body.tags
          ? req.body.tags.split(',').map((t: string) => t.trim()).filter(Boolean)
          : [];

      const batch =
        files.length > 1
          ? await mirqahStore.createIngestionBatch(ownerId, `دفعة رفع (${files.length} ملفات)`, files.length)
          : null;

      const createdSources = [];
      const skippedDuplicates = [];

      for (const file of files) {
        const originalName = decodeMulterFilename(file.originalname);
        const hash = sha256Buffer(file.buffer);
        const existingDup = await mirqahStore.findSourceBySha256(ownerId, hash);
        if (existingDup) {
          skippedDuplicates.push({
            filename: originalName,
            existingSourceId: existingDup.id,
            existingTitle: existingDup.title,
          });
          continue;
        }

        const safeName = originalName.replace(/\.[^/.]+$/, '').trim() || 'مصدر بدون عنوان';
        const customTitle =
          files.length === 1 && typeof req.body.title === 'string' && req.body.title.trim()
            ? req.body.title.trim()
            : safeName;

        // Route through ObjectStoragePort abstraction (deferred 'none' in Phase 1; R2 ready for Phase 2)
        await objectStorage.putObject({
          ownerId,
          sourceId: crypto.randomUUID(),
          filename: originalName,
          mimeType: file.mimetype,
          buffer: file.buffer,
        });

        const src = await mirqahStore.createSource(ownerId, {
          title: customTitle,
          author,
          publisher,
          seriesId,
          volumeNumber: volumeNumber && volumeNumber > 0 ? volumeNumber : null,
          volumeLabel,
          sourceType: inferSourceTypeFromFile(originalName, file.mimetype),
          originalFilename: originalName,
          mimeType: file.mimetype,
          fileSizeBytes: file.size,
          sha256Hash: hash,
          privacyMode,
          academicNodeIds,
          collectionIds,
          tagNames,
        });

        // Persist file payload inside stage_cursor_json so the standalone worker.ts process
        // can claim and extract/OCR/transcribe it asynchronously outside HTTP requests.
        // The payload is cleared automatically once the worker advances past the 'extract' checkpoint.
        const maxInlineCursorBytes = 4 * 1024 * 1024;
        if (file.buffer.length > maxInlineCursorBytes) {
          throw Object.assign(
            new Error(
              `حجم الملف الثنائي (${(file.buffer.length / (1024 * 1024)).toFixed(1)} MB) يتجاوز الحد الأقصى للتمرير المباشر (4 MB) للصور/الصوتيات. يرجى ضغط الملف أو استخراج نص PDF في المتصفح.`
            ),
            { statusCode: 413 }
          );
        }

        const job = await mirqahStore.enqueueIngestionJob(ownerId, src.id, batch?.id ?? null, 'extract', {
          pendingFileBase64: file.buffer.toString('base64'),
          filename: originalName,
          mimeType: file.mimetype,
        });
        createdSources.push({ source: src, job });
      }

      // Queue-only HTTP contract: return immediately with status "queued";
      // long OCR / transcription / analysis runs exclusively in standalone worker.ts.
      res.status(201).json({
        status: 'queued',
        createdCount: createdSources.length,
        created: createdSources,
        skippedDuplicates,
      });
    } catch (err) {
      handleError(err, res);
    }
  }
);

const manualSourceSchema = z.object({
  title: z.string().min(2, 'العنوان مطلوب').max(240),
  author: z.string().max(160).nullable().optional(),
  publisher: z.string().max(160).nullable().optional(),
  edition: z.string().max(80).nullable().optional(),
  publicationYear: z.string().max(24).nullable().optional(),
  sourceType: z
    .enum(['book', 'volume', 'article', 'slides', 'document', 'video_link', 'manual_entry'])
    .default('manual_entry'),
  seriesId: z.string().uuid().nullable().optional(),
  volumeNumber: z.number().int().positive().nullable().optional(),
  volumeLabel: z.string().max(80).nullable().optional(),
  externalUrl: z.string().max(1000).nullable().optional(),
  privacyMode: z.enum(['standard', 'local_only_no_ai']).default('standard'),
  rawText: z.string().min(10, 'يرجى إدخال نص علمي أو مقتطفات للفهرسة').max(500_000),
  academicNodeIds: z.array(z.string().uuid()).optional(),
  collectionIds: z.array(z.string().uuid()).optional(),
  tagNames: z.array(z.string().max(60)).optional(),
});

router.post('/library/sources/manual', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const body = manualSourceSchema.parse(req.body);
    let safeExternalUrl: string | null = null;
    if (body.externalUrl && body.externalUrl.trim()) {
      const check = validateSafeExternalUrl(body.externalUrl);
      if (!check.ok) {
        res.status(400).json({ error: check.error });
        return;
      }
      safeExternalUrl = check.url;
    }

    const ownerId = req.verifiedUserId!;
    const hash = sha256Buffer(`${ownerId}:manual:${body.title}:${body.rawText}`);
    const src = await mirqahStore.createSource(ownerId, {
      title: body.title,
      author: body.author ?? null,
      publisher: body.publisher ?? null,
      edition: body.edition ?? null,
      publicationYear: body.publicationYear ?? null,
      sourceType: body.sourceType,
      seriesId: body.seriesId ?? null,
      volumeNumber: body.volumeNumber ?? null,
      volumeLabel: body.volumeLabel ?? null,
      externalUrl: safeExternalUrl,
      fileSizeBytes: Buffer.byteLength(body.rawText, 'utf8'),
      mimeType: 'text/plain',
      sha256Hash: hash,
      privacyMode: body.privacyMode,
      academicNodeIds: body.academicNodeIds,
      collectionIds: body.collectionIds,
      tagNames: body.tagNames,
    });

    // Persist chunks immediately to PostgreSQL so text is never lost across serverless invocations
    const manualPages = body.rawText
      .split(/\n---+\n|\f/)
      .map((p) => p.trim())
      .filter(Boolean);
    const manualSegments = (manualPages.length ? manualPages : [body.rawText.trim()]).map((text, idx) => ({
      text,
      volumeNumber: body.volumeNumber ?? null,
      volumeLabel: body.volumeLabel ?? null,
      pageNumberStart: idx + 1,
      pageNumberEnd: idx + 1,
      pdfPageIndex: null,
    }));
    const manualDrafts = chunkSegments(manualSegments, 1150);
    if (manualDrafts.length > 0) {
      await mirqahStore.upsertSourceChunks(ownerId, src.id, manualDrafts);
      await mirqahStore.updateSource(ownerId, src.id, { totalPages: manualSegments.length }, 'system_worker');
    }

    const job = await mirqahStore.enqueueIngestionJob(ownerId, src.id, null);

    res.status(201).json({ status: 'queued', source: src, job });
  } catch (err) {
    handleError(err, res);
  }
});

const extractedSegmentSchema = z.object({
  text: z.string().min(1),
  pageKind: z.enum(['content', 'toc']).optional(),
  extractionMethod: z.enum(['text_layer', 'ocr_transcribed', 'page_image_ocr', 'manual']).optional(),
  volumeNumber: z.number().int().positive().nullable().optional(),
  volumeLabel: z.string().max(80).nullable().optional(),
  partTitle: z.string().max(200).nullable().optional(),
  chapterTitle: z.string().max(200).nullable().optional(),
  sectionTitle: z.string().max(200).nullable().optional(),
  pageNumberStart: z.number().int().positive().nullable().optional(),
  pageNumberEnd: z.number().int().positive().nullable().optional(),
  pdfPageIndex: z.number().int().positive().nullable().optional(),
});

const extractedTocSchema = z.object({
  headingLevel: z.number().int().min(1).max(6),
  title: z.string().min(1).max(240),
  pageNumberStart: z.number().int().positive().nullable().optional(),
  pdfPageIndex: z.number().int().positive().nullable().optional(),
});

const ocrWordDiffItemSchema = z.object({
  kind: z.enum(['changed', 'added', 'removed']),
  pdfWord: z.string().nullable(),
  ocrWord: z.string().nullable(),
});

const ocrVsPdfLayerDiffSchema = z.object({
  pdfPageIndex: z.number().int().positive(),
  pdfWordCount: z.number().int().nonnegative(),
  ocrWordCount: z.number().int().nonnegative(),
  diffCount: z.number().int().nonnegative(),
  differences: z.array(ocrWordDiffItemSchema).max(200),
});

const extractionMetaSchema = z
  .object({
    totalExtractedPages: z.number().int().nonnegative().optional(),
    tocPagesCount: z.number().int().nonnegative().optional(),
    contentPagesCount: z.number().int().nonnegative().optional(),
    ocrPagesCount: z.number().int().nonnegative().optional(),
    tocPageIndexes: z.array(z.number().int().positive()).max(500).optional(),
    ocrVsPdfLayerDiffs: z.array(ocrVsPdfLayerDiffSchema).max(200).optional(),
  })
  .optional();

const importExtractedSchema = z.object({
  title: z.string().min(1).max(240),
  originalFilename: z.string().max(260).nullable().optional(),
  mimeType: z.string().max(120).nullable().optional(),
  fileSizeBytes: z.number().int().nonnegative().nullable().optional(),
  sha256Hash: z.string().min(8).max(128),
  sourceType: z
    .enum(['book', 'volume', 'article', 'slides', 'document', 'video_link', 'manual_entry', 'image_scan', 'audio_lecture'])
    .default('document'),
  totalPages: z.number().int().positive().nullable().optional(),
  author: z.string().max(160).nullable().optional(),
  publisher: z.string().max(160).nullable().optional(),
  seriesId: z.string().uuid().nullable().optional(),
  volumeNumber: z.number().int().positive().nullable().optional(),
  volumeLabel: z.string().max(80).nullable().optional(),
  privacyMode: z.enum(['standard', 'local_only_no_ai']).default('standard'),
  academicNodeIds: z.array(z.string().uuid()).optional(),
  collectionIds: z.array(z.string().uuid()).optional(),
  tagNames: z.array(z.string().max(60)).optional(),
  segments: z.array(extractedSegmentSchema),
  toc: z.array(extractedTocSchema).max(200).optional(),
  extractionMeta: extractionMetaSchema,
  finalize: z.boolean().default(true),
});

router.post('/library/sources/import-extracted', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const body = importExtractedSchema.parse(req.body);
    const ownerId = req.verifiedUserId!;

    const existingDup = await mirqahStore.findSourceBySha256(ownerId, body.sha256Hash);
    if (existingDup) {
      res.status(200).json({
        duplicate: true,
        existingSourceId: existingDup.id,
        existingTitle: existingDup.title,
      });
      return;
    }

    const src = await mirqahStore.createSource(ownerId, {
      title: body.title.trim(),
      author: body.author ?? null,
      publisher: body.publisher ?? null,
      seriesId: body.seriesId ?? null,
      volumeNumber: body.volumeNumber ?? null,
      volumeLabel: body.volumeLabel ?? null,
      sourceType: body.sourceType,
      originalFilename: body.originalFilename ?? null,
      mimeType: body.mimeType ?? null,
      fileSizeBytes: body.fileSizeBytes ?? null,
      sha256Hash: body.sha256Hash,
      privacyMode: body.privacyMode,
      academicNodeIds: body.academicNodeIds,
      collectionIds: body.collectionIds,
      tagNames: body.tagNames,
    });

    // Server-side TOC separation safeguard: filter out any TOC segments and capture their TOC entries
    const contentSegments = [];
    const mergedToc = [...(body.toc ?? [])];
    let serverDetectedTocPages = 0;

    for (const seg of body.segments) {
      const cls =
        seg.pageKind === 'toc'
          ? { kind: 'toc' as const, parsedTocEntries: classifyPageKind(seg.text, seg.pdfPageIndex ?? null, body.totalPages ?? null).parsedTocEntries }
          : classifyPageKind(seg.text, seg.pdfPageIndex ?? null, body.totalPages ?? null);
      if (cls.kind === 'toc') {
        serverDetectedTocPages += 1;
        if (mergedToc.length < 200) {
          mergedToc.push(...cls.parsedTocEntries);
        }
        continue;
      }
      contentSegments.push(seg);
    }

    const extractionMeta = {
      totalExtractedPages: body.extractionMeta?.totalExtractedPages ?? body.totalPages ?? body.segments.length,
      tocPagesCount: Math.max(body.extractionMeta?.tocPagesCount ?? 0, serverDetectedTocPages),
      contentPagesCount: body.extractionMeta?.contentPagesCount ?? contentSegments.length,
      ocrPagesCount:
        body.extractionMeta?.ocrPagesCount ??
        contentSegments.filter(
          (s) => s.extractionMethod === 'ocr_transcribed' || s.extractionMethod === 'page_image_ocr'
        ).length,
      tocPageIndexes: body.extractionMeta?.tocPageIndexes ?? [],
      ...(body.extractionMeta?.ocrVsPdfLayerDiffs?.length
        ? { ocrVsPdfLayerDiffs: body.extractionMeta.ocrVsPdfLayerDiffs }
        : {}),
    };

    await mirqahStore.updateSource(
      ownerId,
      src.id,
      {
        ...(body.totalPages ? { totalPages: body.totalPages } : {}),
        aiReportJson: {
          summary: '',
          suggestedAcademicNodeIds: [],
          suggestedAcademicNodeNames: [],
          suggestedTopics: [],
          suggestedGlossary: [],
          suggestedEdges: [],
          extractionMeta,
          generatedAt: new Date().toISOString(),
          modelId: 'extraction-meta',
        },
      },
      'system_worker'
    );

    if (mergedToc.length > 0) {
      await mirqahStore.replaceSourceToc(
        ownerId,
        src.id,
        mergedToc.slice(0, 200).map((t) => ({
          headingLevel: t.headingLevel,
          title: t.title,
          pageNumberStart: t.pageNumberStart ?? null,
          pdfPageIndex: t.pdfPageIndex ?? null,
        }))
      );
    }

    const drafts = chunkSegments(contentSegments, 1150);
    if (drafts.length > 0) {
      await mirqahStore.upsertSourceChunks(ownerId, src.id, drafts);
    }

    let job = null;
    if (body.finalize) {
      job = await mirqahStore.enqueueIngestionJob(ownerId, src.id, null);
    }

    const reviewGate = evaluateSourceReviewGate({
      chunks: drafts,
      extractionMeta,
      totalPages: body.totalPages ?? null,
    });

    res.status(201).json({
      status: body.finalize ? 'queued' : 'draft',
      duplicate: false,
      source: src,
      chunksCreated: drafts.length,
      tocPagesExcluded: extractionMeta.tocPagesCount,
      ocrPagesCount: extractionMeta.ocrPagesCount,
      reviewGate,
      job,
    });
  } catch (err) {
    handleError(err, res);
  }
});

router.post('/library/sources/:id/append-segments', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const schema = z.object({
      segments: z.array(extractedSegmentSchema).min(1),
      finalize: z.boolean().default(false),
    });
    const body = schema.parse(req.body);
    const ownerId = req.verifiedUserId!;
    const sourceId = req.params.id;

    const src = await mirqahStore.getSourceById(ownerId, sourceId);
    if (!src) {
      res.status(404).json({ error: 'المصدر غير موجود' });
      return;
    }

    const existingChunks = await mirqahStore.listSourceChunks(ownerId, sourceId);
    const nextChunkIndex =
      existingChunks.length > 0
        ? Math.max(...existingChunks.map((c) => c.chunkIndex)) + 1
        : 0;

    const drafts = chunkSegments(body.segments, 1150).map((d, idx) => ({
      ...d,
      chunkIndex: nextChunkIndex + idx,
    }));
    if (drafts.length > 0) {
      await mirqahStore.upsertSourceChunks(ownerId, sourceId, drafts);
    }

    let job = null;
    if (body.finalize) {
      job = await mirqahStore.enqueueIngestionJob(ownerId, sourceId, null);
    }

    res.status(200).json({
      status: body.finalize ? 'queued' : 'draft',
      chunksAppended: drafts.length,
      totalChunks: existingChunks.length + drafts.length,
      job,
    });
  } catch (err) {
    handleError(err, res);
  }
});

router.patch('/library/sources/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const schema = z.object({
      title: z.string().min(1).max(240).optional(),
      author: z.string().max(160).nullable().optional(),
      publisher: z.string().max(160).nullable().optional(),
      edition: z.string().max(80).nullable().optional(),
      publicationYear: z.string().max(24).nullable().optional(),
      seriesId: z.string().uuid().nullable().optional(),
      volumeNumber: z.number().int().positive().nullable().optional(),
      volumeLabel: z.string().max(80).nullable().optional(),
      privacyMode: z.enum(['standard', 'local_only_no_ai']).optional(),
      reviewStatus: z.enum(['pending', 'approved', 'edited']).optional(),
      summary: z.string().max(10_000).nullable().optional(),
      academicNodeIds: z.array(z.string().uuid()).optional(),
      collectionIds: z.array(z.string().uuid()).optional(),
      tagNames: z.array(z.string().max(60)).optional(),
    });
    const patch = schema.parse(req.body);
    const ownerId = req.verifiedUserId!;
    const sourceId = String(req.params.id);

    // Server-side Review Gate enforcement: block approval if chunks have low quality or excessive TOC ratio
    if (patch.reviewStatus === 'approved') {
      const [existingSource, chunks] = await Promise.all([
        mirqahStore.getSourceById(ownerId, sourceId),
        mirqahStore.listSourceChunks(ownerId, sourceId),
      ]);
      if (!existingSource) {
        res.status(404).json({ error: 'المصدر غير موجود' });
        return;
      }
      const reviewGate = evaluateSourceReviewGate({
        chunks,
        extractionMeta: existingSource.aiReportJson?.extractionMeta ?? null,
        totalPages: existingSource.totalPages,
      });
      if (!reviewGate.canApprove) {
        res.status(422).json({
          error: `تعذر اعتماد التقرير: ${reviewGate.blockReasonsAr.join(' • ')}`,
          code: 'REVIEW_GATE_BLOCKED',
          reviewGate,
        });
        return;
      }
    }

    const updated = await mirqahStore.updateSource(
      ownerId,
      sourceId,
      {
        ...patch,
        ...(patch.reviewStatus === 'approved' || patch.reviewStatus === 'edited'
          ? { processingStatus: 'completed' }
          : {}),
      },
      'user_session'
    );
    res.json({ source: updated });
  } catch (err) {
    handleError(err, res);
  }
});

router.get('/library/sources/:id/deletion-impact', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const impact = await mirqahStore.previewSourceDeletionImpact(
      req.verifiedUserId!,
      String(req.params.id)
    );
    res.json({ impact });
  } catch (err) {
    handleError(err, res);
  }
});

router.delete('/library/sources/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const result = await mirqahStore.deleteSourceWithEdgeCleanup(
      req.verifiedUserId!,
      String(req.params.id)
    );
    res.json(result);
  } catch (err) {
    handleError(err, res);
  }
});

router.get('/library/backup/export', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const data = await mirqahStore.exportOwnerBackup(req.verifiedUserId!);
    res.json(data);
  } catch (err) {
    handleError(err, res);
  }
});

// ==================== INGESTION JOBS ====================

router.get('/jobs', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    res.json({ jobs: await mirqahStore.listIngestionJobs(req.verifiedUserId!) });
  } catch (err) {
    handleError(err, res);
  }
});

router.post('/jobs/run', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    // Long-running ingestion (OCR, transcription, embeddings, scholarly analysis) runs strictly
    // outside HTTP requests inside the standalone worker process (`npm run worker`).
    const jobs = await mirqahStore.listIngestionJobs(req.verifiedUserId!);
    const queuedCount = jobs.filter((j) => j.status === 'queued').length;
    res.status(202).json({
      mode: 'external_worker',
      processed: 0,
      queuedCount,
      message: 'المهام مجدولة في قاعدة البيانات؛ يتولى العامل المستقل (npm run worker) سحبها ومعالجتها خارج طلبات HTTP.',
    });
  } catch (err) {
    handleError(err, res);
  }
});

router.post('/jobs/:id/:action', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const action = String(req.params.action);
    if (action !== 'pause' && action !== 'resume' && action !== 'retry') {
      res.status(400).json({ error: 'إجراء غير صالح' });
      return;
    }
    const job = await mirqahStore.controlIngestionJob(req.verifiedUserId!, String(req.params.id), action);
    res.json({ status: job.status, job });
  } catch (err) {
    handleError(err, res);
  }
});

// ==================== TOPICS, KNOWLEDGE GRAPH & GLOSSARY ====================

router.get('/topics', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    res.json({ topics: await mirqahStore.listTopics(req.verifiedUserId!) });
  } catch (err) {
    handleError(err, res);
  }
});

router.get('/topics/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const detail = await mirqahStore.getTopicDetail(req.verifiedUserId!, String(req.params.id));
    if (!detail) {
      res.status(404).json({ error: 'الموضوع غير موجود' });
      return;
    }
    res.json(detail);
  } catch (err) {
    handleError(err, res);
  }
});

router.post('/topics', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const schema = z.object({
      canonicalName: z.string().min(2).max(160),
      parentTopicId: z.string().uuid().nullable().optional(),
      definition: z.string().max(2000).nullable().optional(),
      groundedSummary: z.string().max(4000).nullable().optional(),
    });
    const topic = await mirqahStore.upsertTopic(req.verifiedUserId!, schema.parse(req.body));
    res.status(201).json({ topic });
  } catch (err) {
    handleError(err, res);
  }
});

router.patch('/topics/mentions/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const schema = z.object({
      verificationStatus: z.enum(['ai_extracted', 'user_verified', 'rejected']),
    });
    const mention = await mirqahStore.updateTopicMentionStatus(
      req.verifiedUserId!,
      String(req.params.id),
      schema.parse(req.body).verificationStatus
    );
    res.json({ mention });
  } catch (err) {
    handleError(err, res);
  }
});

router.post('/topics/edges', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const schema = z.object({
      fromTopicId: z.string().uuid(),
      toTopicId: z.string().uuid(),
      relationType: z.enum([
        'topic_match',
        'concept_similarity',
        'related_topic',
        'apparent_divergence',
      ]),
      rationale: z.string().min(3).max(1000),
      confidenceScore: z.number().min(0).max(1).optional(),
      evidence: z
        .array(
          z.object({
            sourceId: z.string().uuid(),
            chunkId: z.string().uuid(),
          })
        )
        .min(1, 'يجب إرفاق دليل مقطعي واحد على الأقل'),
    });
    const body = schema.parse(req.body);
    const edge = await mirqahStore.createTopicEdgeWithEvidence(req.verifiedUserId!, {
      ...body,
      isUserVerified: true,
    });
    res.status(201).json({ edge });
  } catch (err) {
    handleError(err, res);
  }
});

router.delete('/topics/edges/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    await mirqahStore.deleteTopicEdge(req.verifiedUserId!, String(req.params.id));
    res.json({ deleted: true });
  } catch (err) {
    handleError(err, res);
  }
});

router.delete(
  '/topics/edges/:edgeId/evidence/:chunkId',
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    try {
      const result = await mirqahStore.deleteTopicEdgeEvidence(
        req.verifiedUserId!,
        String(req.params.edgeId),
        String(req.params.chunkId)
      );
      res.json({ deleted: true, ...result });
    } catch (err) {
      handleError(err, res);
    }
  }
);

router.get('/graph', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    res.json(await mirqahStore.getKnowledgeGraph(req.verifiedUserId!));
  } catch (err) {
    handleError(err, res);
  }
});

router.get('/glossary', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    res.json({ glossary: await mirqahStore.listGlossary(req.verifiedUserId!) });
  } catch (err) {
    handleError(err, res);
  }
});

router.post('/glossary', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const schema = z.object({
      term: z.string().min(1).max(160),
      definitionText: z.string().min(3).max(2000),
      sourceId: z.string().uuid(),
      chunkId: z.string().uuid().nullable().optional(),
      topicId: z.string().uuid().nullable().optional(),
      locatorDisplay: z.string().max(120).nullable().optional(),
    });
    const item = await mirqahStore.createGlossaryItem(req.verifiedUserId!, schema.parse(req.body));
    res.status(201).json({ item });
  } catch (err) {
    handleError(err, res);
  }
});

// ==================== HYBRID SEARCH ====================

router.post('/search', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const schema = z.object({
      query: z.string().min(1, 'أدخل عبارة البحث').max(500),
      academicNodeId: z.string().uuid().optional(),
      sourceType: z.string().optional(),
      seriesId: z.string().uuid().optional(),
      collectionId: z.string().uuid().optional(),
      tagId: z.string().uuid().optional(),
      semantic: z.boolean().optional(),
      limit: z.number().int().min(1).max(60).optional(),
    });
    const body = schema.parse(req.body);
    const ownerId = req.verifiedUserId!;
    const providerSettings = await mirqahStore.getUserAiProviderSettings(ownerId);

    let queryEmbedding: number[] | null = null;
    let semanticNotice: string | null = null;

    if (body.semantic !== false && providerSettings.allowCloudAi && getGeminiApiKey()) {
      try {
        queryEmbedding = await embedTextThroughGateway({
          verifiedUserId: ownerId,
          logicalKey: `search:${ownerId}:${sha256Buffer(body.query).slice(0, 16)}:${Date.now()}`,
          text: body.query,
        });
      } catch (err) {
        // Fallback transparently to normalized Arabic lexical search while reporting why semantic was skipped
        semanticNotice = err instanceof Error ? err.message : 'تعذر التضمين الدلالي؛ عُرضت النتائج النصية.';
      }
    }

    const results = await mirqahStore.hybridSearch(ownerId, {
      query: body.query,
      queryEmbedding,
      academicNodeId: body.academicNodeId,
      sourceType: body.sourceType,
      seriesId: body.seriesId,
      collectionId: body.collectionId,
      tagId: body.tagId,
      limit: body.limit,
    });
    res.json({ ...results, semanticNotice });
  } catch (err) {
    handleError(err, res);
  }
});

// ==================== AI USAGE, QUOTAS, PRIVACY & AUDIT LOGS ====================

router.get('/usage/dashboard', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    res.json(await mirqahStore.getUsageDashboard(req.verifiedUserId!));
  } catch (err) {
    handleError(err, res);
  }
});

router.patch('/usage/privacy', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const schema = z.object({ allowCloudAi: z.boolean() });
    const updated = await mirqahStore.updateAllowCloudAi(
      req.verifiedUserId!,
      schema.parse(req.body).allowCloudAi
    );
    res.json({ providerSettings: updated });
  } catch (err) {
    handleError(err, res);
  }
});

router.post('/usage/reconcile', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const schema = z.object({
      operationId: z.string().uuid(),
      resolution: z.enum(['reconciled_consumed', 'reconciled_released']),
      reconciliationNote: z.string().min(4, 'ملاحظة المصالحة مطلوبة').max(500),
      resumeOperation: z.boolean().default(false),
    });
    const body = schema.parse(req.body);
    const result = await mirqahStore.reconcileUncertainOperation(req.verifiedUserId!, {
      operationId: body.operationId,
      resolution: body.resolution,
      reconciledBy: req.verifiedUser?.email ?? 'owner_reconciliation',
      reconciliationNote: body.reconciliationNote,
      resumeOperation: body.resumeOperation,
    });
    res.json(result);
  } catch (err) {
    handleError(err, res);
  }
});

router.get('/audit-logs', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    res.json({ logs: await mirqahStore.listAuditLogs(req.verifiedUserId!, 100) });
  } catch (err) {
    handleError(err, res);
  }
});

export default router;
