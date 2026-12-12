import JSZip from 'jszip';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { apiRequest } from './api';
import {
  classifyPageKind,
  compareOcrWithPdfTextLayer,
  extractPrintedPageNumber,
  reconstructArabicPdfPage,
  scoreArabicTextQuality,
  type PositionedPdfItem,
} from '../shared/arabicPdfCleanup';
import type {
  ChunkExtractionMethod,
  OcrVsPdfLayerDiff,
  SourceExtractionMeta,
  SourceType,
} from '../shared/types';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export interface ExtractedPageSegment {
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
}

export interface ExtractedTocEntry {
  headingLevel: number;
  title: string;
  pageNumberStart: number | null;
  pdfPageIndex: number | null;
}

export type BrowserExtractionResult =
  | {
      kind: 'extracted';
      segments: ExtractedPageSegment[];
      toc: ExtractedTocEntry[];
      totalPages: number | null;
      sha256Hash: string;
      sourceType: SourceType;
      extractionMeta: SourceExtractionMeta;
    }
  | {
      kind: 'binary_upload';
      file: File;
      reason: 'image' | 'audio' | 'scanned_pdf';
    }
  | {
      kind: 'error';
      messageAr: string;
      messageEn: string;
    };

function stripXmlTags(xml: string): string {
  return xml
    .replace(/<a:p[^>]*>/g, '\n')
    .replace(/<w:p[^>]*>/g, '\n')
    .replace(/<p[^>]*>/g, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function detectHeadings(
  text: string,
  printedPageNum: number | null,
  pdfPageIndex: number | null
): ExtractedTocEntry[] {
  const headings: ExtractedTocEntry[] = [];
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (line.length < 4 || line.length > 110) continue;
    const mdMatch = /^(#{1,4})\s+(.+)$/.exec(line);
    if (mdMatch) {
      headings.push({
        headingLevel: mdMatch[1].length,
        title: mdMatch[2].trim(),
        pageNumberStart: printedPageNum,
        pdfPageIndex,
      });
      continue;
    }
    if (/^(الباب|الفصل|المبحث|المسألة|المطلب|القسم|الدرس|الوحدة|Chapter|Section)\s+/i.test(line)) {
      headings.push({
        headingLevel: /^(الباب|القسم|Chapter)/i.test(line) ? 1 : 2,
        title: line,
        pageNumberStart: printedPageNum,
        pdfPageIndex,
      });
    }
  }
  return headings;
}

async function computeSha256Hex(buffer: ArrayBuffer, fallbackSeed: string): Promise<string> {
  try {
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      const digest = await crypto.subtle.digest('SHA-256', buffer);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    }
  } catch {
    // Fallback below if insecure context
  }
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  const view = new Uint8Array(buffer);
  const step = Math.max(1, Math.floor(view.length / 8192));
  for (let i = 0; i < view.length; i += step) {
    const ch = view[i];
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}_${fallbackSeed.length}_${view.length}`;
}

async function compressImageIfLarge(file: File, maxBytes = 3.2 * 1024 * 1024): Promise<File> {
  if (file.size <= maxBytes) return file;
  try {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('read failed'));
      reader.readAsDataURL(file);
    });
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('image decode failed'));
      el.src = dataUrl;
    });

    const maxDim = 2200;
    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
    const width = Math.max(1, Math.round(img.width * scale));
    const height = Math.max(1, Math.round(img.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;
    ctx.drawImage(img, 0, 0, width, height);

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.84)
    );
    if (!blob) return file;
    const newName = file.name.replace(/\.[^/.]+$/, '') + '.jpg';
    return new File([blob], newName, { type: 'image/jpeg' });
  } catch {
    return file;
  }
}

/**
 * Renders a PDF page onto an offscreen canvas and encodes it as a crisp, compact JPEG
 * suitable for server-side Gemini Vision OCR (/api/library/sources/ocr-page).
 */
async function renderPdfPageToJpegBase64(page: pdfjsLib.PDFPageProxy): Promise<string | null> {
  if (typeof document === 'undefined') return null;
  try {
    const baseViewport = page.getViewport({ scale: 1 });
    const targetMaxDim = 1650;
    const scale = Math.max(
      1.2,
      Math.min(2.1, targetMaxDim / Math.max(baseViewport.width, baseViewport.height, 1))
    );
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    // White background so transparent Arabic glyphs/layers stay high contrast
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({
      canvasContext: ctx,
      viewport,
      canvas,
    } as Parameters<pdfjsLib.PDFPageProxy['render']>[0]).promise;

    const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
    const base64 = dataUrl.replace(/^data:image\/jpeg;base64,/, '');
    canvas.width = 0;
    canvas.height = 0;
    return base64;
  } catch {
    return null;
  }
}

interface PageOcrResponse {
  text: string;
  quality: { score: number; isWeak: boolean; flags: string[] };
  pageKind: 'toc' | 'content';
  parsedTocEntries: ExtractedTocEntry[];
  printedPageNumber: number | null;
}

export async function extractFileInBrowser(
  file: File,
  options: {
    volumeNumber?: number | null;
    volumeLabel?: string | null;
    allowOcrFallback?: boolean;
    maxOcrPages?: number;
    isAr: boolean;
  },
  onProgress?: (statusText: string) => void
): Promise<BrowserExtractionResult> {
  const ext = file.name.includes('.') ? file.name.split('.').pop()?.toLowerCase() ?? '' : '';
  const mime = (file.type || '').toLowerCase();

  // 1) Audio -> binary upload (server handles transcription via AI Gateway)
  if (mime.startsWith('audio/') || ['mp3', 'wav', 'm4a', 'ogg', 'webm', 'flac'].includes(ext)) {
    return { kind: 'binary_upload', file, reason: 'audio' };
  }

  // 2) Images -> auto-compress if > 3.2 MB then binary upload for Gemini OCR
  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp'].includes(ext)) {
    onProgress?.(options.isAr ? 'جاري تجهيز الصورة...' : 'Preparing image...');
    const readyFile = await compressImageIfLarge(file);
    return { kind: 'binary_upload', file: readyFile, reason: 'image' };
  }

  onProgress?.(options.isAr ? `جاري قراءة الملف: ${file.name}...` : `Reading ${file.name}...`);
  const arrayBuffer = await file.arrayBuffer();
  const sha256Hash = await computeSha256Hex(arrayBuffer, file.name);

  // 3) PDF -> Geometric Arabic reconstruction + per-page quality detection + page-image OCR fallback + TOC exclusion
  if (mime === 'application/pdf' || ext === 'pdf') {
    try {
      const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer) });
      const pdf = await loadingTask.promise;
      const numPages = pdf.numPages;
      const segments: ExtractedPageSegment[] = [];
      const toc: ExtractedTocEntry[] = [];
      const tocPageIndexes: number[] = [];
      const ocrVsPdfLayerDiffs: OcrVsPdfLayerDiff[] = [];
      let ocrPagesCount = 0;
      let ocrDisabledReason: string | null = null;
      const allowOcr = options.allowOcrFallback !== false;
      const maxOcrPages = options.maxOcrPages ?? 45;
      let totalExtractedChars = 0;

      for (let p = 1; p <= numPages; p++) {
        if (p === 1 || p % 4 === 0 || p === numPages) {
          onProgress?.(
            options.isAr
              ? `جاري فحص جودة واستخراج النص (صفحة ${p} من ${numPages})...`
              : `Inspecting quality & extracting PDF (page ${p} of ${numPages})...`
          );
        }

        const page = await pdf.getPage(p);
        const content = await page.getTextContent();
        const positioned: PositionedPdfItem[] = (
          content.items as Array<{
            str?: string;
            transform?: number[];
            width?: number;
            height?: number;
            hasEOL?: boolean;
            dir?: string;
          }>
        ).map((item) => {
          const tr = Array.isArray(item.transform) ? item.transform : [1, 0, 0, 10, 0, 0];
          return {
            str: item.str ?? '',
            x: Number(tr[4] ?? 0),
            y: Number(tr[5] ?? 0),
            width: Number(item.width ?? 0),
            height: Number(item.height ?? Math.hypot(tr[2] ?? 0, tr[3] ?? 10) ?? 10),
            hasEOL: item.hasEOL,
            dir: item.dir,
          };
        });

        let pageText = reconstructArabicPdfPage(positioned);
        let extractionMethod: ChunkExtractionMethod = 'text_layer';

        // 1) Classify TOC pages BEFORE running OCR or content indexing
        let pageClass = classifyPageKind(pageText, p, numPages);
        if (pageClass.kind === 'toc') {
          tocPageIndexes.push(p);
          if (toc.length < 200) {
            toc.push(...pageClass.parsedTocEntries);
          }
          continue; // Never index TOC pages as content chunks
        }

        // 2) Detect per-page text layer quality; fall back to page-image OCR if weak/broken or empty
        const textQuality = scoreArabicTextQuality(pageText, file.name);
        const needsPageOcr = textQuality.isWeak || pageText.trim().length < 40;

        if (needsPageOcr && allowOcr && !ocrDisabledReason && ocrPagesCount < maxOcrPages) {
          onProgress?.(
            options.isAr
              ? `جودة طبقة النص ضعيفة في صفحة ${p}/${numPages} (${textQuality.score}%) — جاري استخدام OCR على صورة الصفحة...`
              : `Weak text layer on page ${p}/${numPages} (${textQuality.score}%) — running page-image OCR...`
          );

          const jpegBase64 = await renderPdfPageToJpegBase64(page);
          if (jpegBase64) {
            try {
              const ocrRes = await apiRequest<PageOcrResponse>('/api/library/sources/ocr-page', {
                method: 'POST',
                body: {
                  imageBase64: jpegBase64,
                  mimeType: 'image/jpeg',
                  pdfPageIndex: p,
                  sourceKey: sha256Hash.slice(0, 20),
                },
              });

              const ocrText = (ocrRes.text ?? '').trim();
              if (ocrText.length >= 20) {
                // Re-check if OCR revealed this page is actually a TOC page
                const ocrClass = classifyPageKind(ocrText, p, numPages);
                if (ocrClass.kind === 'toc' || ocrRes.pageKind === 'toc') {
                  tocPageIndexes.push(p);
                  if (toc.length < 200) {
                    toc.push(...(ocrClass.parsedTocEntries.length ? ocrClass.parsedTocEntries : ocrRes.parsedTocEntries ?? []));
                  }
                  ocrPagesCount += 1;
                  continue;
                }

                const ocrQuality = scoreArabicTextQuality(ocrText, file.name);
                if (ocrQuality.score >= textQuality.score || pageText.trim().length < 40) {
                  const rawPdfLayerText = pageText.trim();
                  if (rawPdfLayerText.length > 0) {
                    const differences = compareOcrWithPdfTextLayer(rawPdfLayerText, ocrText);
                    ocrVsPdfLayerDiffs.push({
                      pdfPageIndex: p,
                      pdfWordCount: rawPdfLayerText.split(/\s+/).filter(Boolean).length,
                      ocrWordCount: ocrText.split(/\s+/).filter(Boolean).length,
                      diffCount: differences.length,
                      differences,
                    });
                  }
                  pageText = ocrText;
                  extractionMethod = 'ocr_transcribed';
                  ocrPagesCount += 1;
                }
              }
            } catch (ocrErr) {
              const msg = ocrErr instanceof Error ? ocrErr.message : '';
              // Stop retrying OCR on remaining pages if privacy/quota/config blocks it
              if (/حصة|خصوصية|GEMINI_API_KEY|403|429|503/i.test(msg)) {
                ocrDisabledReason = msg;
              }
            }
          }
        }

        if (!pageText.trim()) continue;
        totalExtractedChars += pageText.length;

        // 3) Strictly separate printed page number from PDF file page index (null if unknown — NEVER pdf page!)
        const printedPageNum = extractPrintedPageNumber(pageText, numPages);

        segments.push({
          text: pageText,
          pageKind: 'content',
          extractionMethod,
          volumeNumber: options.volumeNumber ?? null,
          volumeLabel: options.volumeLabel ?? null,
          pageNumberStart: printedPageNum,
          pageNumberEnd: printedPageNum,
          pdfPageIndex: p,
        });

        if (toc.length < 200) {
          toc.push(...detectHeadings(pageText, printedPageNum, p));
        }
      }

      if (totalExtractedChars < 30 && tocPageIndexes.length === 0) {
        if (file.size <= 3.8 * 1024 * 1024) {
          return { kind: 'binary_upload', file, reason: 'scanned_pdf' };
        }
        return {
          kind: 'error',
          messageAr: ocrDisabledReason
            ? `تعذر استخراج النص من هذا الملف المصوّر لأن OCR متوقف: ${ocrDisabledReason}`
            : `تعذر العثور على نص قابل للقراءة في هذا الملف (${numPages} صفحة). تأكد من تفعيل الذكاء الاصطناعي ليتم استخدام OCR على صور الصفحات.`,
          messageEn: ocrDisabledReason
            ? `Could not extract text from scanned PDF because OCR is unavailable: ${ocrDisabledReason}`
            : `No readable text found in this ${numPages}-page PDF. Enable Cloud AI for page-image OCR.`,
        };
      }

      return {
        kind: 'extracted',
        segments,
        toc: toc.slice(0, 200),
        totalPages: numPages,
        sha256Hash,
        sourceType: 'book',
        extractionMeta: {
          totalExtractedPages: numPages,
          tocPagesCount: tocPageIndexes.length,
          contentPagesCount: segments.length,
          ocrPagesCount,
          tocPageIndexes,
          ...(ocrVsPdfLayerDiffs.length > 0 ? { ocrVsPdfLayerDiffs } : {}),
        },
      };
    } catch {
      if (file.size <= 3.8 * 1024 * 1024) {
        return { kind: 'binary_upload', file, reason: 'scanned_pdf' };
      }
      return {
        kind: 'error',
        messageAr: 'تعذر قراءة ملف PDF محليًا (قد يكون محميًا بكلمة مرور أو تالفًا).',
        messageEn: 'Could not read this PDF locally (it may be password-protected or corrupted).',
      };
    }
  }

  // 4) DOCX via JSZip (strips heavy embedded images in browser!)
  if (
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    ext === 'docx'
  ) {
    onProgress?.(options.isAr ? 'جاري استخراج نص ملف Word على جهازك...' : 'Extracting Word document locally...');
    const zip = await JSZip.loadAsync(arrayBuffer);
    const docXml = await zip.file('word/document.xml')?.async('string');
    if (!docXml) {
      return {
        kind: 'error',
        messageAr: 'تعذر العثور على نص داخل ملف DOCX.',
        messageEn: 'Could not extract text from DOCX file.',
      };
    }
    const fullText = stripXmlTags(docXml);
    const sections = fullText.split(/\n{3,}/).map((s) => s.trim()).filter(Boolean);
    const rawParts = sections.length ? sections : fullText ? [fullText] : [];
    const segments: ExtractedPageSegment[] = rawParts.map((text, idx) => ({
      text,
      pageKind: 'content',
      extractionMethod: 'text_layer',
      volumeNumber: options.volumeNumber ?? null,
      volumeLabel: options.volumeLabel ?? null,
      pageNumberStart: idx + 1,
      pageNumberEnd: idx + 1,
      pdfPageIndex: null,
    }));
    const toc = segments.flatMap((s) => detectHeadings(s.text, s.pageNumberStart ?? null, null)).slice(0, 80);
    return {
      kind: 'extracted',
      segments,
      toc,
      totalPages: segments.length || 1,
      sha256Hash,
      sourceType: 'document',
      extractionMeta: {
        totalExtractedPages: segments.length || 1,
        tocPagesCount: 0,
        contentPagesCount: segments.length,
        ocrPagesCount: 0,
      },
    };
  }

  // 5) PPTX slides via JSZip
  if (
    mime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation' ||
    ext === 'pptx'
  ) {
    onProgress?.(options.isAr ? 'جاري استخراج الشرائح على جهازك...' : 'Extracting presentation slides locally...');
    const zip = await JSZip.loadAsync(arrayBuffer);
    const slideFiles = Object.keys(zip.files)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
      .sort((a, b) => {
        const na = Number(a.match(/slide(\d+)/i)?.[1] ?? 0);
        const nb = Number(b.match(/slide(\d+)/i)?.[1] ?? 0);
        return na - nb;
      });
    const segments: ExtractedPageSegment[] = [];
    const toc: ExtractedTocEntry[] = [];
    for (let i = 0; i < slideFiles.length; i++) {
      const xml = await zip.files[slideFiles[i]].async('string');
      const text = stripXmlTags(xml);
      if (!text) continue;
      const slideNum = i + 1;
      const firstLine = text.split('\n')[0]?.slice(0, 90) ?? `شريحة ${slideNum}`;
      segments.push({
        text,
        pageKind: 'content',
        extractionMethod: 'text_layer',
        volumeNumber: options.volumeNumber ?? null,
        volumeLabel: options.volumeLabel ?? null,
        sectionTitle: firstLine,
        pageNumberStart: slideNum,
        pageNumberEnd: slideNum,
        pdfPageIndex: null,
      });
      toc.push({
        headingLevel: 1,
        title: `شريحة ${slideNum}: ${firstLine}`,
        pageNumberStart: slideNum,
        pdfPageIndex: null,
      });
    }
    return {
      kind: 'extracted',
      segments,
      toc: toc.slice(0, 80),
      totalPages: slideFiles.length || 1,
      sha256Hash,
      sourceType: 'slides',
      extractionMeta: {
        totalExtractedPages: slideFiles.length || 1,
        tocPagesCount: 0,
        contentPagesCount: segments.length,
        ocrPagesCount: 0,
      },
    };
  }

  // 6) EPUB chapters via JSZip
  if (mime === 'application/epub+zip' || ext === 'epub') {
    onProgress?.(options.isAr ? 'جاري استخراج فصول كتاب EPUB على جهازك...' : 'Extracting EPUB chapters locally...');
    const zip = await JSZip.loadAsync(arrayBuffer);
    const htmlFiles = Object.keys(zip.files)
      .filter((name) => /\.(xhtml|html|htm)$/i.test(name) && !name.includes('toc'))
      .sort();
    const segments: ExtractedPageSegment[] = [];
    const toc: ExtractedTocEntry[] = [];
    for (let i = 0; i < htmlFiles.length; i++) {
      const html = await zip.files[htmlFiles[i]].async('string');
      const text = stripXmlTags(html);
      if (text.length < 20) continue;
      const chNum = i + 1;
      segments.push({
        text,
        pageKind: 'content',
        extractionMethod: 'text_layer',
        volumeNumber: options.volumeNumber ?? null,
        volumeLabel: options.volumeLabel ?? null,
        chapterTitle: `قسم ${chNum}`,
        pageNumberStart: chNum,
        pageNumberEnd: chNum,
        pdfPageIndex: null,
      });
      if (toc.length < 80) {
        toc.push(...detectHeadings(text, chNum, null));
      }
    }
    return {
      kind: 'extracted',
      segments,
      toc: toc.slice(0, 80),
      totalPages: segments.length || 1,
      sha256Hash,
      sourceType: 'book',
      extractionMeta: {
        totalExtractedPages: segments.length || 1,
        tocPagesCount: 0,
        contentPagesCount: segments.length,
        ocrPagesCount: 0,
      },
    };
  }

  // 7) Plain text / Markdown / HTML
  const decoded = new TextDecoder('utf-8').decode(arrayBuffer);
  const cleaned = mime === 'text/html' || ext === 'html' ? stripXmlTags(decoded) : decoded.trim();
  const pages = cleaned.split(/\n---+\n|\f/).map((p) => p.trim()).filter(Boolean);
  const segments: ExtractedPageSegment[] = (pages.length ? pages : cleaned ? [cleaned] : []).map((text, idx) => ({
    text,
    pageKind: 'content',
    extractionMethod: 'text_layer',
    volumeNumber: options.volumeNumber ?? null,
    volumeLabel: options.volumeLabel ?? null,
    pageNumberStart: idx + 1,
    pageNumberEnd: idx + 1,
    pdfPageIndex: null,
  }));
  const toc = segments.flatMap((s) => detectHeadings(s.text, s.pageNumberStart ?? null, null)).slice(0, 60);
  return {
    kind: 'extracted',
    segments,
    toc,
    totalPages: segments.length || 1,
    sha256Hash,
    sourceType: 'document',
    extractionMeta: {
      totalExtractedPages: segments.length || 1,
      tocPagesCount: 0,
      contentPagesCount: segments.length,
      ocrPagesCount: 0,
    },
  };
}

/**
 * Splits extracted segments into compact JSON batches (~220K chars / < 800 KB UTF-8 each)
 * so even massive 1,000+ page books upload quickly on mobile connections and never hit Vercel limits.
 */
export function splitSegmentsIntoPayloadBatches(
  segments: ExtractedPageSegment[],
  maxCharsPerBatch = 220_000
): ExtractedPageSegment[][] {
  if (segments.length === 0) return [];
  const batches: ExtractedPageSegment[][] = [];
  let current: ExtractedPageSegment[] = [];
  let currentChars = 0;

  for (const seg of segments) {
    const segLen = seg.text.length + 120;
    if (current.length > 0 && currentChars + segLen > maxCharsPerBatch) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(seg);
    currentChars += segLen;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}
