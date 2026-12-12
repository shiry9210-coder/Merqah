import crypto from 'crypto';
import net from 'net';
import {
  isTocLikeChunkText,
  normalizeArabicPresentationForms,
  scoreArabicTextQuality,
  type ChunkExtractionMethod,
  type ChunkQualityFlag,
} from '../../shared/arabicPdfCleanup.js';

const ARABIC_DIACRITICS_REGEX = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]/g;
const TATWEEL_REGEX = /\u0640/g;

/**
 * Normalizes Arabic text for consistent lexical matching and indexing:
 * - Normalizes Arabic Presentation Forms (FB50-FDFF, FE70-FEFF) to logical Unicode
 * - Strips harakat/tashkeel and Quranic annotations
 * - Removes tatweel (kashida)
 * - Unifies Alef variants (أ إ آ ٱ -> ا), Alef Maksura (ى -> ي), Taa Marbuta (ة -> ه)
 * - Normalizes whitespace and lowercases Latin characters
 */
export function normalizeArabicText(input: string): string {
  if (!input) return '';
  return normalizeArabicPresentationForms(input)
    .replace(ARABIC_DIACRITICS_REGEX, '')
    .replace(TATWEEL_REGEX, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function slugifyArabic(input: string): string {
  const cleaned = normalizeArabicText(input)
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (cleaned.length > 0) return cleaned.slice(0, 80);
  return `topic-${crypto.randomBytes(4).toString('hex')}`;
}

export function sha256Buffer(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export const LOCAL_TOKEN_SAFETY_FACTOR = 1.35;

export function estimateTokenCount(text: string): number {
  if (!text) return 0;
  // Base Arabic estimate (~2.8 chars/token) multiplied by 1.35x safety factor so local fallback never under-bills.
  return Math.max(1, Math.ceil((text.length / 2.8) * LOCAL_TOKEN_SAFETY_FACTOR));
}

export function formatTimestampMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

export interface PageSegment {
  text: string;
  pageKind?: 'content' | 'toc';
  extractionMethod?: ChunkExtractionMethod;
  volumeNumber?: number | null;
  volumeLabel?: string | null;
  partTitle?: string | null;
  chapterTitle?: string | null;
  sectionTitle?: string | null;
  pageNumberStart?: number | null;
  pageNumberEnd?: number | null;
  pdfPageIndex?: number | null;
  startTimeMs?: number | null;
  endTimeMs?: number | null;
}

export interface ChunkDraft {
  chunkIndex: number;
  volumeNumber: number | null;
  volumeLabel: string | null;
  partTitle: string | null;
  chapterTitle: string | null;
  sectionTitle: string | null;
  pageNumberStart: number | null;
  pageNumberEnd: number | null;
  pdfPageIndex: number | null;
  paragraphIndex: number;
  charOffsetStart: number;
  charOffsetEnd: number;
  startTimeMs: number | null;
  endTimeMs: number | null;
  locatorDisplay: string;
  originalText: string;
  normalizedText: string;
  tokenCount: number;
  qualityScore: number;
  qualityFlags: ChunkQualityFlag[];
  extractionMethod: ChunkExtractionMethod;
}

/**
 * Builds the user-facing citation locator strictly displaying the PRINTED page number.
 * If the printed page number is unknown (null) on a PDF page, displays "ص غير محدد"
 * instead of substituting the PDF file page index.
 */
export function buildLocatorDisplay(seg: {
  volumeNumber?: number | null;
  volumeLabel?: string | null;
  pageNumberStart?: number | null;
  pageNumberEnd?: number | null;
  pdfPageIndex?: number | null;
  startTimeMs?: number | null;
  endTimeMs?: number | null;
  paragraphIndex?: number | null;
}): string {
  const parts: string[] = [];
  if (seg.volumeLabel) {
    parts.push(seg.volumeLabel);
  } else if (seg.volumeNumber) {
    parts.push(`ج ${seg.volumeNumber}`);
  }
  if (seg.pageNumberStart !== null && seg.pageNumberStart !== undefined) {
    if (seg.pageNumberEnd && seg.pageNumberEnd !== seg.pageNumberStart) {
      parts.push(`ص ${seg.pageNumberStart}–${seg.pageNumberEnd}`);
    } else {
      parts.push(`ص ${seg.pageNumberStart}`);
    }
  } else if (seg.pdfPageIndex !== null && seg.pdfPageIndex !== undefined) {
    parts.push('ص غير محدد');
  }
  if (seg.startTimeMs !== null && seg.startTimeMs !== undefined) {
    const startStr = formatTimestampMs(seg.startTimeMs);
    const endStr =
      seg.endTimeMs !== null && seg.endTimeMs !== undefined ? formatTimestampMs(seg.endTimeMs) : null;
    parts.push(endStr ? `${startStr}–${endStr}` : startStr);
  }
  if (parts.length === 0) {
    parts.push(`فقرة ${(seg.paragraphIndex ?? 0) + 1}`);
  }
  return parts.join(' · ');
}

/**
 * Splits extracted page/timestamp segments into clean scholarly chunks (~900-1300 chars)
 * excluding TOC pages, preserving printed page numbers separately from PDF file page index,
 * and computing per-chunk Arabic text quality scores and defect flags.
 */
export function chunkSegments(segments: PageSegment[], maxChars = 1150): ChunkDraft[] {
  const drafts: ChunkDraft[] = [];
  let globalIndex = 0;
  let globalOffset = 0;

  for (const seg of segments) {
    if (seg.pageKind === 'toc') continue;
    const raw = normalizeArabicPresentationForms(seg.text ?? '').trim();
    if (!raw) continue;
    if (isTocLikeChunkText(raw)) continue;

    const paragraphs = raw
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);

    let buffer = '';
    let paraStartIdx = 0;
    let chunkStartOffset = globalOffset;
    const method: ChunkExtractionMethod = seg.extractionMethod ?? 'text_layer';

    const flush = (endOffset: number, pIdx: number) => {
      const trimmed = buffer.trim();
      if (!trimmed) return;
      const quality = scoreArabicTextQuality(trimmed);
      const locatorDisplay = buildLocatorDisplay({
        volumeNumber: seg.volumeNumber,
        volumeLabel: seg.volumeLabel,
        pageNumberStart: seg.pageNumberStart,
        pageNumberEnd: seg.pageNumberEnd,
        pdfPageIndex: seg.pdfPageIndex,
        startTimeMs: seg.startTimeMs,
        endTimeMs: seg.endTimeMs,
        paragraphIndex: pIdx,
      });
      drafts.push({
        chunkIndex: globalIndex++,
        volumeNumber: seg.volumeNumber ?? null,
        volumeLabel: seg.volumeLabel ?? null,
        partTitle: seg.partTitle ?? null,
        chapterTitle: seg.chapterTitle ?? null,
        sectionTitle: seg.sectionTitle ?? null,
        pageNumberStart: seg.pageNumberStart ?? null,
        pageNumberEnd: seg.pageNumberEnd ?? null,
        pdfPageIndex: seg.pdfPageIndex ?? null,
        paragraphIndex: pIdx,
        charOffsetStart: chunkStartOffset,
        charOffsetEnd: Math.max(chunkStartOffset, endOffset),
        startTimeMs: seg.startTimeMs ?? null,
        endTimeMs: seg.endTimeMs ?? null,
        locatorDisplay,
        originalText: trimmed,
        normalizedText: normalizeArabicText(trimmed),
        tokenCount: estimateTokenCount(trimmed),
        qualityScore: quality.score,
        qualityFlags: quality.flags,
        extractionMethod: method,
      });
      buffer = '';
    };

    for (let i = 0; i < paragraphs.length; i++) {
      const p = paragraphs[i];
      if (buffer.length > 0 && buffer.length + p.length + 2 > maxChars) {
        flush(globalOffset, paraStartIdx);
        paraStartIdx = i;
        chunkStartOffset = globalOffset;
      }

      if (p.length > maxChars) {
        const sentences = p.split(/(?<=[.!؟،\n])\s+/);
        for (const s of sentences) {
          if (buffer.length > 0 && buffer.length + s.length + 1 > maxChars) {
            flush(globalOffset, paraStartIdx);
            chunkStartOffset = globalOffset;
          }
          buffer = buffer ? `${buffer} ${s}` : s;
          globalOffset += s.length + 1;
        }
      } else {
        buffer = buffer ? `${buffer}\n\n${p}` : p;
        globalOffset += p.length + 2;
      }
    }

    if (buffer.trim()) {
      flush(globalOffset, paraStartIdx);
    }
  }

  return drafts;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

/**
 * SSRF validation for user-provided external video/reference URLs.
 * Allows only http/https and rejects loopback, link-local, RFC1918 private networks, and metadata IPs.
 */
export function validateSafeExternalUrl(rawUrl: string): { ok: true; url: string } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: 'رابط غير صالح' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: 'يُسمح فقط بروابط http أو https' };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname === '0.0.0.0' ||
    hostname === '::1'
  ) {
    return { ok: false, error: 'لا يُسمح بالروابط المحلية أو الداخلية' };
  }

  const ipType = net.isIP(hostname);
  if (ipType === 4) {
    const parts = hostname.split('.').map(Number);
    const [a, b] = parts;
    if (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return { ok: false, error: 'لا يُسمح بعناوين IP الخاصة أو المحلية' };
    }
  } else if (ipType === 6) {
    if (hostname.startsWith('fc') || hostname.startsWith('fd') || hostname.startsWith('fe80') || hostname === '::1') {
      return { ok: false, error: 'لا يُسمح بعناوين IPv6 الخاصة أو المحلية' };
    }
  }

  return { ok: true, url: parsed.toString() };
}
