import { createRequire } from 'node:module';
import JSZip from 'jszip';
import mammoth from 'mammoth';
import type { PageSegment } from '../utils/arabic.js';
import {
  classifyPageKind,
  extractPrintedPageNumber,
  reconstructArabicPdfPage,
  scoreArabicTextQuality,
  type PositionedPdfItem,
  type SourceExtractionMeta,
} from '../../shared/arabicPdfCleanup.js';

const require = createRequire(import.meta.url);
type PdfTextItemRaw = {
  str?: string;
  transform?: number[];
  width?: number;
  height?: number;
  hasEOL?: boolean;
  dir?: string;
};
type PdfParseFn = (
  dataBuffer: Buffer,
  options?: {
    pagerender?: (pageData: { getTextContent: () => Promise<{ items: PdfTextItemRaw[] }> }) => Promise<string>;
  }
) => Promise<{ text?: string; numpages?: number }>;

function getPdfParse(): PdfParseFn {
  return require('pdf-parse/lib/pdf-parse.js') as PdfParseFn;
}

export interface ExtractionOutput {
  segments: PageSegment[];
  toc: Array<{
    headingLevel: number;
    title: string;
    pageNumberStart: number | null;
    pdfPageIndex: number | null;
  }>;
  totalPages: number | null;
  requiresAiOcr: boolean;
  requiresAiTranscription: boolean;
  extractionMeta?: SourceExtractionMeta;
  preOcrPageTexts?: Array<{ pdfPageIndex: number; text: string }>;
}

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

function detectHeadingsFromText(
  text: string,
  printedPageNum: number | null,
  pdfPageIndex: number | null = null
): Array<{
  headingLevel: number;
  title: string;
  pageNumberStart: number | null;
  pdfPageIndex: number | null;
}> {
  const headings: Array<{
    headingLevel: number;
    title: string;
    pageNumberStart: number | null;
    pdfPageIndex: number | null;
  }> = [];
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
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

/**
 * Extracts text and exact page/slide locators from PDF, DOCX, PPTX, EPUB, TXT/MD,
 * or flags scanned/broken-text PDFs, images, and audio lectures for AI Gateway OCR / Transcription.
 */
export async function extractDocumentContent(input: {
  buffer?: Buffer;
  rawText?: string;
  filename?: string | null;
  mimeType?: string | null;
  volumeNumber?: number | null;
  volumeLabel?: string | null;
}): Promise<ExtractionOutput> {
  const mime = (input.mimeType ?? '').toLowerCase();
  const ext = (input.filename ?? '').split('.').pop()?.toLowerCase() ?? '';

  // 1) Raw manual text entry
  if (input.rawText && input.rawText.trim().length > 0 && !input.buffer) {
    const pages = input.rawText.split(/\n---+\n|\f/);
    const segments: PageSegment[] = [];
    const toc: ExtractionOutput['toc'] = [];
    pages.forEach((pageText, idx) => {
      const cleaned = pageText.trim();
      if (!cleaned) return;
      const pNum = idx + 1;
      segments.push({
        text: cleaned,
        extractionMethod: 'manual',
        volumeNumber: input.volumeNumber ?? null,
        volumeLabel: input.volumeLabel ?? null,
        pageNumberStart: pNum,
        pageNumberEnd: pNum,
        pdfPageIndex: null,
      });
      toc.push(...detectHeadingsFromText(cleaned, pNum, null));
    });
    return {
      segments,
      toc: toc.slice(0, 60),
      totalPages: segments.length || 1,
      requiresAiOcr: false,
      requiresAiTranscription: false,
    };
  }

  if (!input.buffer || input.buffer.length === 0) {
    return {
      segments: [],
      toc: [],
      totalPages: null,
      requiresAiOcr: false,
      requiresAiTranscription: false,
    };
  }

  // 2) Images -> AI Gateway OCR
  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp'].includes(ext)) {
    return {
      segments: [],
      toc: [],
      totalPages: 1,
      requiresAiOcr: true,
      requiresAiTranscription: false,
    };
  }

  // 3) Audio -> AI Gateway Transcription (gemini-3.5-transcribe)
  if (mime.startsWith('audio/') || ['mp3', 'wav', 'm4a', 'ogg', 'webm', 'flac'].includes(ext)) {
    return {
      segments: [],
      toc: [],
      totalPages: null,
      requiresAiOcr: false,
      requiresAiTranscription: true,
    };
  }

  // 4) PDF -> Page-by-page geometric Arabic extraction + TOC exclusion + strict printed page separation
  if (mime === 'application/pdf' || ext === 'pdf') {
    const pageTexts: string[] = [];
    let data: { text?: string; numpages?: number } = {};
    try {
      const pdfParse = getPdfParse();
      data = await pdfParse(input.buffer, {
        pagerender: async (pageData) => {
          const tc = await pageData.getTextContent();
          const positioned: PositionedPdfItem[] = (tc.items ?? []).map((it) => {
            const tr = Array.isArray(it.transform) ? it.transform : [1, 0, 0, 10, 0, 0];
            return {
              str: it.str ?? '',
              x: Number(tr[4] ?? 0),
              y: Number(tr[5] ?? 0),
              width: Number(it.width ?? 0),
              height: Number(it.height ?? Math.hypot(tr[2] ?? 0, tr[3] ?? 10) ?? 10),
              hasEOL: it.hasEOL,
              dir: it.dir,
            };
          });
          const text = reconstructArabicPdfPage(positioned);
          pageTexts.push(text);
          return text;
        },
      });
    } catch (pdfErr) {
      console.warn('Local PDF parse failed, falling back to AI OCR:', pdfErr instanceof Error ? pdfErr.message : pdfErr);
      return {
        segments: [],
        toc: [],
        totalPages: null,
        requiresAiOcr: true,
        requiresAiTranscription: false,
      };
    }

    const pages = pageTexts.length > 0 ? pageTexts : [data.text ?? ''];
    const totalPages = data.numpages || pages.length || 1;
    const totalChars = pages.reduce((acc, p) => acc + p.trim().length, 0);

    // If PDF contains virtually no selectable text, flag for OCR
    if (totalChars < 40) {
      return {
        segments: [],
        toc: [],
        totalPages,
        requiresAiOcr: true,
        requiresAiTranscription: false,
      };
    }

    const segments: PageSegment[] = [];
    const toc: ExtractionOutput['toc'] = [];
    const tocPageIndexes: number[] = [];
    let weakContentPages = 0;

    pages.forEach((pText, idx) => {
      const cleaned = pText.trim();
      if (!cleaned) return;
      const pdfIndex = idx + 1;

      // Classify TOC vs content BEFORE indexing
      const kindInfo = classifyPageKind(cleaned, pdfIndex, totalPages);
      if (kindInfo.kind === 'toc') {
        tocPageIndexes.push(pdfIndex);
        if (toc.length < 120) {
          toc.push(...kindInfo.parsedTocEntries);
        }
        return; // Strictly exclude TOC pages from searchable/topic content segments
      }

      const quality = scoreArabicTextQuality(cleaned, input.filename ?? '');
      if (quality.isWeak) {
        weakContentPages += 1;
      }

      // Strictly separate printed page number from PDF file page index (null if unknown!)
      const printedNum = extractPrintedPageNumber(cleaned, totalPages);
      segments.push({
        text: cleaned,
        pageKind: 'content',
        extractionMethod: 'text_layer',
        volumeNumber: input.volumeNumber ?? null,
        volumeLabel: input.volumeLabel ?? null,
        pageNumberStart: printedNum,
        pageNumberEnd: printedNum,
        pdfPageIndex: pdfIndex,
      });

      if (toc.length < 120) {
        toc.push(...detectHeadingsFromText(cleaned, printedNum, pdfIndex));
      }
    });

    // If majority of extracted content pages have weak/broken Arabic text layer, trigger AI OCR fallback on small PDFs
    const contentRatioWeak =
      segments.length > 0 && weakContentPages / segments.length >= 0.5;
    if (contentRatioWeak && input.buffer.length <= 4 * 1024 * 1024) {
      return {
        segments: [],
        toc: toc.slice(0, 120),
        totalPages,
        requiresAiOcr: true,
        requiresAiTranscription: false,
        preOcrPageTexts: pages.map((text, idx) => ({
          pdfPageIndex: idx + 1,
          text: text.trim(),
        })),
        extractionMeta: {
          totalExtractedPages: totalPages,
          tocPagesCount: tocPageIndexes.length,
          contentPagesCount: segments.length,
          ocrPagesCount: 0,
          tocPageIndexes,
        },
      };
    }

    return {
      segments,
      toc: toc.slice(0, 120),
      totalPages,
      requiresAiOcr: false,
      requiresAiTranscription: false,
      extractionMeta: {
        totalExtractedPages: totalPages,
        tocPagesCount: tocPageIndexes.length,
        contentPagesCount: segments.length,
        ocrPagesCount: 0,
        tocPageIndexes,
      },
    };
  }

  // 5) DOCX via mammoth
  if (
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    ext === 'docx'
  ) {
    const res = await mammoth.extractRawText({ buffer: input.buffer });
    const fullText = (res.value ?? '').trim();
    const sections = fullText.split(/\n{3,}/).filter(Boolean);
    const segments: PageSegment[] = (sections.length ? sections : [fullText])
      .filter(Boolean)
      .map((text, idx) => ({
        text,
        volumeNumber: input.volumeNumber ?? null,
        volumeLabel: input.volumeLabel ?? null,
        pageNumberStart: idx + 1,
        pageNumberEnd: idx + 1,
        pdfPageIndex: null,
      }));
    const toc = segments.flatMap((s) => detectHeadingsFromText(s.text, s.pageNumberStart ?? null));
    return {
      segments,
      toc: toc.slice(0, 60),
      totalPages: segments.length || 1,
      requiresAiOcr: false,
      requiresAiTranscription: false,
    };
  }

  // 6) PPTX slides via JSZip
  if (
    mime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation' ||
    ext === 'pptx'
  ) {
    const zip = await JSZip.loadAsync(input.buffer);
    const slideFiles = Object.keys(zip.files)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
      .sort((a, b) => {
        const na = Number(a.match(/slide(\d+)/i)?.[1] ?? 0);
        const nb = Number(b.match(/slide(\d+)/i)?.[1] ?? 0);
        return na - nb;
      });
    const segments: PageSegment[] = [];
    const toc: ExtractionOutput['toc'] = [];
    for (let i = 0; i < slideFiles.length; i++) {
      const xml = await zip.files[slideFiles[i]].async('string');
      const text = stripXmlTags(xml);
      if (!text) continue;
      const slideNum = i + 1;
      const firstLine = text.split('\n')[0]?.slice(0, 90) ?? `شريحة ${slideNum}`;
      segments.push({
        text,
        volumeNumber: input.volumeNumber ?? null,
        volumeLabel: input.volumeLabel ?? null,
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
      segments,
      toc: toc.slice(0, 80),
      totalPages: slideFiles.length || 1,
      requiresAiOcr: false,
      requiresAiTranscription: false,
    };
  }

  // 7) EPUB chapters via JSZip
  if (mime === 'application/epub+zip' || ext === 'epub') {
    const zip = await JSZip.loadAsync(input.buffer);
    const htmlFiles = Object.keys(zip.files)
      .filter((name) => /\.(xhtml|html|htm)$/i.test(name) && !name.includes('toc'))
      .sort();
    const segments: PageSegment[] = [];
    const toc: ExtractionOutput['toc'] = [];
    for (let i = 0; i < htmlFiles.length; i++) {
      const html = await zip.files[htmlFiles[i]].async('string');
      const text = stripXmlTags(html);
      if (text.length < 20) continue;
      const chNum = i + 1;
      segments.push({
        text,
        volumeNumber: input.volumeNumber ?? null,
        volumeLabel: input.volumeLabel ?? null,
        chapterTitle: `قسم ${chNum}`,
        pageNumberStart: chNum,
        pageNumberEnd: chNum,
        pdfPageIndex: null,
      });
      toc.push(...detectHeadingsFromText(text, chNum));
    }
    return {
      segments,
      toc: toc.slice(0, 80),
      totalPages: segments.length || 1,
      requiresAiOcr: false,
      requiresAiTranscription: false,
    };
  }

  // 8) Plain Text / Markdown / HTML fallback
  const decoded = input.buffer.toString('utf8');
  const cleaned = mime === 'text/html' || ext === 'html' ? stripXmlTags(decoded) : decoded.trim();
  const segments: PageSegment[] = cleaned
    ? [
        {
          text: cleaned,
          volumeNumber: input.volumeNumber ?? null,
          volumeLabel: input.volumeLabel ?? null,
          pageNumberStart: 1,
          pageNumberEnd: 1,
          pdfPageIndex: null,
        },
      ]
    : [];
  const toc = cleaned ? detectHeadingsFromText(cleaned, 1) : [];
  return {
    segments,
    toc: toc.slice(0, 60),
    totalPages: 1,
    requiresAiOcr: false,
    requiresAiTranscription: false,
  };
}
