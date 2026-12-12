import JSZip from 'jszip';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { SourceType } from '../shared/types';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export interface ExtractedPageSegment {
  text: string;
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

function detectHeadings(text: string, pageNum: number | null, pdfPageIndex: number | null): ExtractedTocEntry[] {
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
        pageNumberStart: pageNum,
        pdfPageIndex,
      });
      continue;
    }
    if (/^(الباب|الفصل|المبحث|المسألة|المطلب|القسم|الدرس|الوحدة|Chapter|Section)\s+/i.test(line)) {
      headings.push({
        headingLevel: /^(الباب|القسم|Chapter)/i.test(line) ? 1 : 2,
        title: line,
        pageNumberStart: pageNum,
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
  // Deterministic lightweight hash fallback (non-cryptographic, only for insecure HTTP)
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

export async function extractFileInBrowser(
  file: File,
  options: {
    volumeNumber?: number | null;
    volumeLabel?: string | null;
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

  // 3) PDF -> Client-side page-by-page extraction via pdfjs-dist (supports 50MB-100MB+ PDFs!)
  if (mime === 'application/pdf' || ext === 'pdf') {
    try {
      const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer) });
      const pdf = await loadingTask.promise;
      const numPages = pdf.numPages;
      const segments: ExtractedPageSegment[] = [];
      const toc: ExtractedTocEntry[] = [];
      let totalChars = 0;

      for (let p = 1; p <= numPages; p++) {
        if (p === 1 || p % 5 === 0 || p === numPages) {
          onProgress?.(
            options.isAr
              ? `جاري استخراج نص الكتاب على جهازك (صفحة ${p} من ${numPages})...`
              : `Extracting PDF text locally (page ${p} of ${numPages})...`
          );
        }
        const page = await pdf.getPage(p);
        const content = await page.getTextContent();
        const pageText = (content.items as Array<{ str?: string; hasEOL?: boolean }>)
          .map((item) => (item.str ?? '') + (item.hasEOL ? '\n' : ' '))
          .join('')
          .replace(/[ \t]+/g, ' ')
          .replace(/\n{3,}/g, '\n\n')
          .trim();

        if (pageText.length > 0) {
          totalChars += pageText.length;
          const printedMatch = /^(?:ص\s*)?(\d{1,4})\b/.exec(pageText);
          const printedNum = printedMatch ? Number(printedMatch[1]) : p;
          segments.push({
            text: pageText,
            volumeNumber: options.volumeNumber ?? null,
            volumeLabel: options.volumeLabel ?? null,
            pageNumberStart: printedNum > 0 && printedNum < 10000 ? printedNum : p,
            pageNumberEnd: printedNum > 0 && printedNum < 10000 ? printedNum : p,
            pdfPageIndex: p,
          });
          if (toc.length < 80) {
            toc.push(...detectHeadings(pageText, printedNum > 0 && printedNum < 10000 ? printedNum : p, p));
          }
        }
      }

      // Scanned image-only PDF (no embedded text layer)
      if (totalChars < 40) {
        if (file.size <= 3.8 * 1024 * 1024) {
          return { kind: 'binary_upload', file, reason: 'scanned_pdf' };
        }
        return {
          kind: 'error',
          messageAr: `هذا الملف (${numPages} صفحة) هو PDF مصوّر بالصور بدون طبقة نصية وحجمه ${(file.size / (1024 * 1024)).toFixed(1)} ميجابايت. الكتب النصية تعمل بأي حجم، أما الملفات المصوّرة بالكامل فتحتاج أن يكون الملف أقل من 4 ميجابايت للرفع المباشر للتعرف الضوئي (OCR) أو تقسيمه لأجزاء.`,
          messageEn: `This ${numPages}-page PDF is a scanned image-only file (${(file.size / (1024 * 1024)).toFixed(1)} MB) without selectable text. Text PDFs of any size work directly; image-only scans must be under 4 MB per upload for cloud OCR.`,
        };
      }

      return {
        kind: 'extracted',
        segments,
        toc: toc.slice(0, 80),
        totalPages: numPages,
        sha256Hash,
        sourceType: 'book',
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
    };
  }

  // 5) PPTX slides via JSZip (strips heavy slide images/videos in browser!)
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
    };
  }

  // 7) Plain text / Markdown / HTML
  const decoded = new TextDecoder('utf-8').decode(arrayBuffer);
  const cleaned = mime === 'text/html' || ext === 'html' ? stripXmlTags(decoded) : decoded.trim();
  const pages = cleaned.split(/\n---+\n|\f/).map((p) => p.trim()).filter(Boolean);
  const segments: ExtractedPageSegment[] = (pages.length ? pages : cleaned ? [cleaned] : []).map((text, idx) => ({
    text,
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
  };
}

/**
 * Splits extracted segments into compact JSON batches (~500K chars / < 1.5 MB UTF-8 each)
 * so even massive 1,000+ page books never hit Vercel's 4.5 MB serverless body limit.
 */
export function splitSegmentsIntoPayloadBatches(
  segments: ExtractedPageSegment[],
  maxCharsPerBatch = 450_000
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
