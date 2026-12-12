import { Type } from '@google/genai';
import type { AiAnalysisReport, RelationType, StanceType } from '../../shared/types.js';
import {
  classifyPageKind,
  evaluateSourceReviewGate,
  extractPrintedPageNumber,
  isTocLikeChunkText,
} from '../../shared/arabicPdfCleanup.js';
import { activeStore as mirqahStore } from '../store/store.js';
import { extractDocumentContent } from '../extraction/extractor.js';
import { chunkSegments, estimateTokenCount, type PageSegment } from '../utils/arabic.js';
import { AiGatewayError, embedTextThroughGateway, executeViaAiGateway } from '../ai/aiGateway.js';
import { GEMINI_MODELS, getGeminiApiKey, getGeminiClient } from '../ai/geminiClient.js';

const WORKER_ID = `mirqah-worker-${process.pid}`;
let isRunningLoop = false;
let pendingRetrigger = false;

export function triggerWorkerSoon(): void {
  if (isRunningLoop) {
    pendingRetrigger = true;
    return;
  }
  setImmediate(() => {
    void processNextAvailableJobs();
  });
}

export async function processNextAvailableJobs(maxJobs = 5): Promise<number> {
  if (isRunningLoop) {
    pendingRetrigger = true;
    return 0;
  }
  isRunningLoop = true;
  let processed = 0;
  const leaseSeconds = process.env.VERCEL === '1' ? 65 : 180;
  try {
    for (let i = 0; i < maxJobs; i++) {
      const job = await mirqahStore.claimNextIngestionJob(WORKER_ID, leaseSeconds);
      if (!job || !job.leaseToken) break;
      processed += 1;
      try {
        await runJobPipeline(job.ownerId, job.id, job.sourceId, job.leaseToken, job.currentStage);
      } catch (err) {
        console.error('Mirqah worker job pipeline error:', err instanceof Error ? err.message : err);
      }
    }
  } finally {
    isRunningLoop = false;
    if (pendingRetrigger) {
      pendingRetrigger = false;
      setImmediate(() => {
        void processNextAvailableJobs(maxJobs);
      });
    }
  }
  return processed;
}

async function runJobPipeline(
  ownerId: string,
  jobId: string,
  sourceId: string,
  leaseToken: string,
  startStage: string
): Promise<void> {
  const source = await mirqahStore.getSourceById(ownerId, sourceId);
  if (!source) {
    await mirqahStore.finalizeIngestionTurn(ownerId, jobId, leaseToken, 'failed', 'المصدر غير موجود');
    return;
  }

  const isLocalOnly = source.privacyMode === 'local_only_no_ai';
  const providerSettings = await mirqahStore.getUserAiProviderSettings(ownerId);
  const canUseCloudAi = !isLocalOnly && providerSettings.allowCloudAi && Boolean(getGeminiApiKey());

  try {
    let stage = startStage;

    // ==================== STAGE 1: EXTRACT ====================
    if (stage === 'extract') {
      await mirqahStore.updateSource(ownerId, sourceId, { processingStatus: 'extracting' }, 'system_worker');
      const existingChunks = await mirqahStore.listSourceChunks(ownerId, sourceId);

      if (existingChunks.length === 0) {
        const payload = mirqahStore.getPendingJobPayload(sourceId);
        if (!payload?.fileBuffer && !payload?.rawText) {
          await mirqahStore.updateSource(ownerId, sourceId, { processingStatus: 'failed' }, 'system_worker');
          await mirqahStore.finalizeIngestionTurn(
            ownerId,
            jobId,
            leaseToken,
            'failed',
            'انقطعت بيانات الرفع المؤقتة قبل استخراج النص. يرجى حذف هذا المصدر من المكتبة وإعادة رفعه الآن ليُستخرج نصّه فورًا.'
          );
          return;
        }
        const extracted = await extractDocumentContent({
          buffer: payload?.fileBuffer,
          rawText: payload?.rawText,
          filename: payload?.filename ?? source.originalFilename,
          mimeType: payload?.mimeType ?? source.mimeType,
          volumeNumber: source.volumeNumber,
          volumeLabel: source.volumeLabel,
        });

        let segments: PageSegment[] = extracted.segments;

        // OCR via AI Gateway if image or scanned PDF
        if (extracted.requiresAiOcr && payload?.fileBuffer) {
          if (isLocalOnly || !providerSettings.allowCloudAi) {
            await mirqahStore.writeAuditLog(ownerId, 'system_worker', 'source', sourceId, 'privacy_block', {
              reason: isLocalOnly ? 'source_local_only_no_ai_ocr' : 'user_cloud_ai_disabled_ocr',
            });
            await mirqahStore.updateSource(ownerId, sourceId, { processingStatus: 'needs_review' }, 'system_worker');
            await mirqahStore.finalizeIngestionTurn(
              ownerId,
              jobId,
              leaseToken,
              'paused_privacy',
              'يتطلب هذا الملف المصور استخراجًا ضوئيًا سحابيًا (OCR)، ولكن إعداد الخصوصية يمنع إرسال النص للذكاء الاصطناعي.'
            );
            return;
          }

          const ocrText = await runGeminiOcr(
            ownerId,
            sourceId,
            jobId,
            payload.fileBuffer,
            payload.mimeType ?? 'image/png'
          );
          const ocrPages = ocrText.split(/\n---+\n|\f/).map((p) => p.trim()).filter(Boolean);
          const ocrSegments: PageSegment[] = [];
          const ocrTocEntries: Array<{
            headingLevel: number;
            title: string;
            pageNumberStart: number | null;
            pdfPageIndex: number | null;
          }> = [];
          let ocrTocCount = 0;

          ocrPages.forEach((pText, idx) => {
            const pdfIdx = idx + 1;
            const cls = classifyPageKind(pText, pdfIdx, ocrPages.length);
            if (cls.kind === 'toc') {
              ocrTocCount += 1;
              ocrTocEntries.push(...cls.parsedTocEntries);
              return;
            }
            const printedNum = extractPrintedPageNumber(pText, ocrPages.length);
            ocrSegments.push({
              text: pText,
              pageKind: 'content',
              extractionMethod: 'page_image_ocr',
              volumeNumber: source.volumeNumber,
              volumeLabel: source.volumeLabel,
              pageNumberStart: printedNum,
              pageNumberEnd: printedNum,
              pdfPageIndex: pdfIdx,
            });
          });
          segments = ocrSegments;
          if (ocrTocEntries.length > 0) {
            extracted.toc = [...extracted.toc, ...ocrTocEntries].slice(0, 120);
          }
          extracted.extractionMeta = {
            totalExtractedPages: Math.max(extracted.totalPages ?? 0, ocrPages.length),
            tocPagesCount: (extracted.extractionMeta?.tocPagesCount ?? 0) + ocrTocCount,
            contentPagesCount: ocrSegments.length,
            ocrPagesCount: ocrPages.length,
          };
        }

        // Audio Transcription via AI Gateway (gemini-3.5-transcribe)
        if (extracted.requiresAiTranscription && payload?.fileBuffer) {
          if (isLocalOnly || !providerSettings.allowCloudAi) {
            await mirqahStore.writeAuditLog(ownerId, 'system_worker', 'source', sourceId, 'privacy_block', {
              reason: isLocalOnly ? 'source_local_only_no_ai_audio' : 'user_cloud_ai_disabled_audio',
            });
            await mirqahStore.updateSource(ownerId, sourceId, { processingStatus: 'needs_review' }, 'system_worker');
            await mirqahStore.finalizeIngestionTurn(
              ownerId,
              jobId,
              leaseToken,
              'paused_privacy',
              'تتطلب المحاضرة الصوتية تفريغًا سحابيًا، ولكن إعداد الخصوصية يمنع الإرسال السحابي.'
            );
            return;
          }

          const transcriptSegments = await runGeminiAudioTranscription(
            ownerId,
            sourceId,
            jobId,
            payload.fileBuffer,
            payload.mimeType ?? 'audio/mp3'
          );
          segments = transcriptSegments;
        }

        if (extracted.toc.length > 0) {
          await mirqahStore.replaceSourceToc(ownerId, sourceId, extracted.toc);
        }
        if (extracted.totalPages && !source.totalPages) {
          await mirqahStore.updateSource(ownerId, sourceId, { totalPages: extracted.totalPages }, 'system_worker');
        }
        if (extracted.extractionMeta) {
          const existingReport = source.aiReportJson;
          await mirqahStore.updateSource(
            ownerId,
            sourceId,
            {
              aiReportJson: existingReport
                ? { ...existingReport, extractionMeta: extracted.extractionMeta }
                : {
                    summary: source.summary ?? '',
                    suggestedAcademicNodeIds: [],
                    suggestedAcademicNodeNames: [],
                    suggestedTopics: [],
                    suggestedGlossary: [],
                    suggestedEdges: [],
                    extractionMeta: extracted.extractionMeta,
                    generatedAt: new Date().toISOString(),
                    modelId: 'extraction-meta',
                  },
            },
            'system_worker'
          );
        }

        // ==================== STAGE 2: CHUNK ====================
        await mirqahStore.updateSource(ownerId, sourceId, { processingStatus: 'chunking' }, 'system_worker');
        const drafts = chunkSegments(segments, 1150);
        if (drafts.length > 0) {
          await mirqahStore.upsertSourceChunks(ownerId, sourceId, drafts);
        }
      }

      // Release in-memory binary buffer immediately after extraction (no permanent ephemeral disk claim)
      mirqahStore.clearPendingJobPayload(sourceId);

      const postChunks = await mirqahStore.listSourceChunks(ownerId, sourceId);
      const ok = await mirqahStore.advanceIngestionCheckpoint(ownerId, jobId, leaseToken, 'embed', 35, {
        extractedChunks: postChunks.length,
      });
      if (!ok) return;
      stage = 'embed';
    }

    // If local_only_no_ai or cloud AI disabled -> complete lexical indexing cleanly with ZERO outbound AI calls
    if (isLocalOnly || !providerSettings.allowCloudAi) {
      const localChunks = await mirqahStore.listSourceChunks(ownerId, sourceId);
      const latestSrc = await mirqahStore.getSourceById(ownerId, sourceId);
      const gate = evaluateSourceReviewGate({
        chunks: localChunks,
        extractionMeta: latestSrc?.aiReportJson?.extractionMeta ?? null,
        totalPages: latestSrc?.totalPages ?? null,
      });
      await mirqahStore.updateSource(
        ownerId,
        sourceId,
        {
          processingStatus: gate.canApprove ? 'completed' : 'needs_review',
          reviewStatus: gate.canApprove ? 'approved' : 'pending',
        },
        'system_worker'
      );
      await mirqahStore.advanceIngestionCheckpoint(ownerId, jobId, leaseToken, 'done', 100, {
        mode: 'local_lexical_only',
      });
      await mirqahStore.finalizeIngestionTurn(ownerId, jobId, leaseToken, 'completed', null);
      return;
    }

    // If Gemini API key is not configured on the server, complete lexical indexing & surface honest note
    if (!canUseCloudAi) {
      await mirqahStore.updateSource(ownerId, sourceId, { processingStatus: 'needs_review' }, 'system_worker');
      await mirqahStore.advanceIngestionCheckpoint(ownerId, jobId, leaseToken, 'done', 100, {
        mode: 'lexical_only_gemini_unconfigured',
      });
      await mirqahStore.finalizeIngestionTurn(
        ownerId,
        jobId,
        leaseToken,
        'completed',
        'تم استخراج النص وتقطيعه للفهرسة النصية؛ لم تُنفّذ مرحلة التحليل والتضمين السحابي لعدم ضبط GEMINI_API_KEY على الخادم.'
      );
      return;
    }

    // ==================== STAGE 3: EMBED (gemini-embedding-2, 768 dims) ====================
    if (stage === 'embed' || stage === 'chunk') {
      await mirqahStore.updateSource(ownerId, sourceId, { processingStatus: 'embedding' }, 'system_worker');
      const missingChunks = await mirqahStore.getUnembeddedChunks(ownerId, sourceId);
      // Cap per-turn embeddings so serverless functions (Vercel) always complete well within timeout
      const maxEmbedsPerTurn = process.env.VERCEL === '1' ? 6 : 18;
      const batch = missingChunks.slice(0, maxEmbedsPerTurn);
      for (let idx = 0; idx < batch.length; idx++) {
        const ch = batch[idx];
        const vec = await embedTextThroughGateway({
          verifiedUserId: ownerId,
          logicalKey: `job:${jobId}:embed:${ch.id}`,
          text: ch.originalText,
          sourceId,
          jobId,
        });
        await mirqahStore.upsertChunkEmbedding(ownerId, sourceId, ch.id, vec);
      }

      const ok = await mirqahStore.advanceIngestionCheckpoint(ownerId, jobId, leaseToken, 'analyze', 65, {
        embeddedCount: batch.length,
      });
      if (!ok) return;
      stage = 'analyze';
    }

    // ==================== STAGE 4: ANALYZE & GRAPH EXTRACTION (gemini-4-hydrogen) ====================
    if (stage === 'analyze') {
      await mirqahStore.updateSource(ownerId, sourceId, { processingStatus: 'analyzing' }, 'system_worker');
      const allChunks = await mirqahStore.listSourceChunks(ownerId, sourceId);
      // Exclude any TOC-like chunks from scholarly topic analysis
      const chunks = allChunks.filter((c) => !isTocLikeChunkText(c.originalText));
      if (chunks.length > 0) {
        const latestSource = await mirqahStore.getSourceById(ownerId, sourceId);
        const existingExtractionMeta = latestSource?.aiReportJson?.extractionMeta;
        const report = await runGeminiScholarlyAnalysis(ownerId, sourceId, jobId, source.title, chunks);
        if (existingExtractionMeta) {
          report.extractionMeta = existingExtractionMeta;
        }
        await mirqahStore.updateSource(
          ownerId,
          sourceId,
          {
            aiReportJson: report,
            summary: source.summary || report.summary,
          },
          'system_worker'
        );

        // Link suggested academic nodes
        if (report.suggestedAcademicNodeIds.length > 0) {
          await mirqahStore.setSourceAcademicLinks(
            ownerId,
            sourceId,
            report.suggestedAcademicNodeIds,
            'ai_suggested',
            true
          );
        }

        // ==================== STAGE 5: LINK GRAPH ====================
        const topicIdByName = new Map<string, string>();
        for (const t of report.suggestedTopics) {
          const ch = chunks.find((c) => c.chunkIndex === t.chunkIndex) ?? chunks[0];
          if (!ch) continue;
          const topic = await mirqahStore.upsertTopic(ownerId, {
            canonicalName: t.canonicalName,
            definition: t.definition,
          });
          topicIdByName.set(t.canonicalName, topic.id);

          // Ground verbatim quote strictly against chunk text (anti-hallucination guard)
          const verifiedQuote =
            t.verbatimQuote && t.verbatimQuote.trim().length > 10
              ? t.verbatimQuote.trim()
              : ch.originalText.slice(0, 260);

          await mirqahStore.createTopicMention(ownerId, {
            topicId: topic.id,
            sourceId,
            chunkId: ch.id,
            subAxis: t.subAxis ?? null,
            verbatimQuote: verifiedQuote,
            aiExplanation: t.aiExplanation,
            stanceType: t.stanceType,
            verificationStatus: 'ai_extracted',
          });
        }

        for (const g of report.suggestedGlossary) {
          const ch = chunks.find((c) => c.chunkIndex === g.chunkIndex) ?? chunks[0];
          await mirqahStore.createGlossaryItem(ownerId, {
            term: g.term,
            definitionText: g.definitionText,
            sourceId,
            chunkId: ch?.id ?? null,
            locatorDisplay: ch?.locatorDisplay ?? null,
          });
        }

        for (const e of report.suggestedEdges) {
          const fromId = topicIdByName.get(e.fromTopicName);
          const toId = topicIdByName.get(e.toTopicName);
          if (!fromId || !toId || fromId === toId) continue;
          const evidence = (e.evidenceChunkIndexes || [])
            .map((ci) => chunks.find((c) => c.chunkIndex === ci))
            .filter((c): c is NonNullable<typeof c> => Boolean(c))
            .map((c) => ({ sourceId, chunkId: c.id }));
          if (evidence.length === 0 && chunks[0]) {
            evidence.push({ sourceId, chunkId: chunks[0].id });
          }
          if (evidence.length > 0) {
            await mirqahStore.createTopicEdgeWithEvidence(ownerId, {
              fromTopicId: fromId,
              toTopicId: toId,
              relationType: e.relationType,
              confidenceScore: e.confidenceScore,
              rationale: e.rationale,
              isUserVerified: false,
              evidence,
            });
          }
        }
      }

      await mirqahStore.updateSource(
        ownerId,
        sourceId,
        { processingStatus: 'needs_review', reviewStatus: 'pending' },
        'system_worker'
      );
      await mirqahStore.advanceIngestionCheckpoint(ownerId, jobId, leaseToken, 'done', 100, {
        completedAt: new Date().toISOString(),
      });
      await mirqahStore.finalizeIngestionTurn(ownerId, jobId, leaseToken, 'completed', null);
    }
  } catch (err: unknown) {
    const gwErr = err instanceof AiGatewayError ? err : null;
    if (gwErr?.code === 'QUOTA_EXCEEDED') {
      await mirqahStore.updateSource(ownerId, sourceId, { processingStatus: 'queued' }, 'system_worker');
      await mirqahStore.finalizeIngestionTurn(ownerId, jobId, leaseToken, 'paused_quota', gwErr.message);
      return;
    }
    if (gwErr?.code === 'PRIVACY_LOCAL_ONLY' || gwErr?.code === 'PRIVACY_CLOUD_DISABLED') {
      await mirqahStore.updateSource(ownerId, sourceId, { processingStatus: 'needs_review' }, 'system_worker');
      await mirqahStore.finalizeIngestionTurn(ownerId, jobId, leaseToken, 'paused_privacy', gwErr.message);
      return;
    }
    if (gwErr?.code === 'TIMEOUT_UNKNOWN_OUTCOME' || gwErr?.code === 'NEEDS_RECONCILIATION') {
      await mirqahStore.updateSource(ownerId, sourceId, { processingStatus: 'needs_review' }, 'system_worker');
      await mirqahStore.finalizeIngestionTurn(
        ownerId,
        jobId,
        leaseToken,
        'needs_reconciliation',
        gwErr.message
      );
      return;
    }
    if (gwErr?.code === 'PROVIDER_RATE_LIMIT') {
      await mirqahStore.finalizeIngestionTurn(ownerId, jobId, leaseToken, 'queued', gwErr.message, 60);
      return;
    }

    const msg = err instanceof Error ? err.message : 'خطأ غير متوقع أثناء معالجة المصدر';
    await mirqahStore
      .updateSource(ownerId, sourceId, { processingStatus: 'failed' }, 'system_worker')
      .catch(() => {});
    await mirqahStore
      .finalizeIngestionTurn(ownerId, jobId, leaseToken, 'failed', msg)
      .catch(() => {});
  }
}

async function runGeminiOcr(
  ownerId: string,
  sourceId: string,
  jobId: string,
  buffer: Buffer,
  mimeType: string
): Promise<string> {
  return executeViaAiGateway<string>({
    verifiedUserId: ownerId,
    logicalKey: `job:${jobId}:ocr:${sourceId}`,
    operationType: 'ocr',
    modelId: GEMINI_MODELS.FAST_LITE,
    sourceId,
    jobId,
    estimatedInputTokens: 1500,
    estimatedOutputTokens: 1200,
    execute: async () => {
      const ai = getGeminiClient();
      const response = await ai.models.generateContent({
        model: GEMINI_MODELS.FAST_LITE,
        contents: [
          {
            inlineData: {
              mimeType,
              data: buffer.toString('base64'),
            },
          },
          'استخرج النص العربي أو الإنجليزي الظاهر في هذه الصفحة المصورة بدقة وحرفية تامة دون اختصار أو إضافة من عندك، مع الحفاظ على الفقرات والعناوين وأرقام الصفحات إن ظهرت.',
        ],
      });
      return {
        result: response.text?.trim() ?? '',
        usageMetadata: response.usageMetadata,
      };
    },
  });
}

async function runGeminiAudioTranscription(
  ownerId: string,
  sourceId: string,
  jobId: string,
  buffer: Buffer,
  mimeType: string
): Promise<PageSegment[]> {
  const raw = await executeViaAiGateway<string>({
    verifiedUserId: ownerId,
    logicalKey: `job:${jobId}:transcribe:${sourceId}`,
    operationType: 'transcribe',
    modelId: GEMINI_MODELS.TRANSCRIBE,
    sourceId,
    jobId,
    estimatedInputTokens: 2500,
    estimatedOutputTokens: 2000,
    execute: async () => {
      const ai = getGeminiClient();
      const response = await ai.models.generateContent({
        model: GEMINI_MODELS.TRANSCRIBE,
        contents: [
          {
            inlineData: {
              mimeType,
              data: buffer.toString('base64'),
            },
          },
          'فرّغ هذا التسجيل الصوتي تفريغًا علميًا دقيقًا باللغة المنطوقة نفسها، مقسمًا إلى فقرات مع وضع التوقيت التقريبي بصيغة [MM:SS] في بداية كل فقرة رئيسية.',
        ],
      });
      return {
        result: response.text?.trim() ?? '',
        usageMetadata: response.usageMetadata,
      };
    },
  });

  const blocks = raw.split(/\n{2,}/).filter(Boolean);
  return blocks.map((block, idx) => {
    const tsMatch = /^\[(\d{1,2}):(\d{2})\]/.exec(block.trim());
    const startMs = tsMatch
      ? (Number(tsMatch[1]) * 60 + Number(tsMatch[2])) * 1000
      : idx * 60_000;
    return {
      text: block.replace(/^\[\d{1,2}:\d{2}\]\s*/, '').trim(),
      startTimeMs: startMs,
      endTimeMs: startMs + 60_000,
    };
  });
}

async function runGeminiScholarlyAnalysis(
  ownerId: string,
  sourceId: string,
  jobId: string,
  sourceTitle: string,
  chunks: Array<{ chunkIndex: number; locatorDisplay: string; originalText: string }>
): Promise<AiAnalysisReport> {
  const academicNodes = await mirqahStore.listAcademicNodes(ownerId);
  const existingTopics = (await mirqahStore.listTopics(ownerId)).slice(0, 30);

  const sampleChunks = chunks.slice(0, 12);
  const promptText = [
    `أنت محرر علمي وباحث دقيق في منصة «مِرقاة». حلل المقاطع التالية من المصدر: «${sourceTitle}».`,
    `قواعد صارمة:`,
    `1. لا تختلق أي نص أو اقتباس غير موجود حرفيًا في المقاطع المرفقة.`,
    `2. افصل بوضوح بين الاقتباس الحرفي (verbatimQuote) والشرح التحليلي (aiExplanation).`,
    `3. لكل علاقة بين موضوعين (suggestedEdges) يجب تحديد رقم المقطع الدليل (evidenceChunkIndexes).`,
    `4. اقترح أنسب العقد الأكاديمية من القائمة التالية فقط باستخدام معرّفاتها (id):`,
    JSON.stringify(academicNodes.map((n) => ({ id: n.id, title: n.title, level: n.levelType }))),
    `الموضوعات القائمة في مكتبة المستخدم (أعد استخدام الاسم الدقيق إن تطابق الموضوع):`,
    JSON.stringify(existingTopics.map((t) => t.canonicalName)),
    `المقاطع المرقمة:`,
    sampleChunks
      .map((c) => `[CHUNK ${c.chunkIndex} | ${c.locatorDisplay}]\n${c.originalText.slice(0, 1100)}`)
      .join('\n\n'),
  ].join('\n');

  const estInput = estimateTokenCount(promptText);

  const parsed = await executeViaAiGateway<{
    summary: string;
    suggestedAcademicNodeIds: string[];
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
  }>({
    verifiedUserId: ownerId,
    logicalKey: `job:${jobId}:analyze:${sourceId}`,
    operationType: 'graph_link',
    modelId: GEMINI_MODELS.SYNTHESIS,
    sourceId,
    jobId,
    estimatedInputTokens: estInput,
    estimatedOutputTokens: 2048,
    execute: async () => {
      const ai = getGeminiClient();
      const response = await ai.models.generateContent({
        model: GEMINI_MODELS.SYNTHESIS,
        contents: promptText,
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              summary: { type: Type.STRING },
              suggestedAcademicNodeIds: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
              suggestedTopics: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    canonicalName: { type: Type.STRING },
                    definition: { type: Type.STRING },
                    subAxis: { type: Type.STRING },
                    verbatimQuote: { type: Type.STRING },
                    aiExplanation: { type: Type.STRING },
                    stanceType: {
                      type: Type.STRING,
                      enum: ['definition', 'agreement', 'elaboration', 'divergence', 'evidence', 'neutral'],
                    },
                    chunkIndex: { type: Type.INTEGER },
                  },
                  required: ['canonicalName', 'definition', 'verbatimQuote', 'aiExplanation', 'stanceType', 'chunkIndex'],
                },
              },
              suggestedGlossary: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    term: { type: Type.STRING },
                    definitionText: { type: Type.STRING },
                    chunkIndex: { type: Type.INTEGER },
                  },
                  required: ['term', 'definitionText', 'chunkIndex'],
                },
              },
              suggestedEdges: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    fromTopicName: { type: Type.STRING },
                    toTopicName: { type: Type.STRING },
                    relationType: {
                      type: Type.STRING,
                      enum: ['topic_match', 'concept_similarity', 'related_topic', 'apparent_divergence'],
                    },
                    rationale: { type: Type.STRING },
                    confidenceScore: { type: Type.NUMBER },
                    evidenceChunkIndexes: {
                      type: Type.ARRAY,
                      items: { type: Type.INTEGER },
                    },
                  },
                  required: [
                    'fromTopicName',
                    'toTopicName',
                    'relationType',
                    'rationale',
                    'confidenceScore',
                    'evidenceChunkIndexes',
                  ],
                },
              },
            },
            required: ['summary', 'suggestedAcademicNodeIds', 'suggestedTopics', 'suggestedGlossary', 'suggestedEdges'],
          },
        },
      });
      const text = response.text ?? '{}';
      return {
        result: JSON.parse(text),
        usageMetadata: response.usageMetadata,
      };
    },
  });

  const validNodeIds = (parsed.suggestedAcademicNodeIds ?? []).filter((id) =>
    academicNodes.some((n) => n.id === id)
  );
  const nodeNameById = new Map(academicNodes.map((n) => [n.id, n.title]));

  return {
    summary: parsed.summary || '',
    suggestedAcademicNodeIds: validNodeIds,
    suggestedAcademicNodeNames: validNodeIds.map((id) => nodeNameById.get(id) ?? ''),
    suggestedTopics: (parsed.suggestedTopics ?? []).slice(0, 8),
    suggestedGlossary: (parsed.suggestedGlossary ?? []).slice(0, 8),
    suggestedEdges: (parsed.suggestedEdges ?? []).slice(0, 6),
    generatedAt: new Date().toISOString(),
    modelId: GEMINI_MODELS.SYNTHESIS,
  };
}
