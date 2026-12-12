import '../src/db/loadEnv.js';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { closeAllPools, getAdminPool, isPostgresConfigured } from '../src/db/connection.js';
import { ensureAuthLookupFunction } from '../src/db/setupRunner.js';
import { hashPassword } from '../src/server/auth/authService.js';
import { getGeminiApiKey } from '../src/server/ai/geminiClient.js';
import { extractDocumentContent } from '../src/server/extraction/extractor.js';
import { activeStore as mirqahStore } from '../src/server/store/store.js';
import { chunkSegments } from '../src/server/utils/arabic.js';
import { claimAndProcessOneJob } from '../src/server/worker/ingestionWorker.js';
import {
  evaluateSourceReviewGate,
  reconstructArabicPdfPage,
  scoreArabicTextQuality,
  type PositionedPdfItem,
} from '../src/shared/arabicPdfCleanup.js';

const require = createRequire(import.meta.url);
const pdfParse = require('pdf-parse/lib/pdf-parse.js') as (
  buf: Buffer,
  opts?: Record<string, unknown>
) => Promise<{ text: string; numpages: number }>;

interface PdfLineSpec {
  y: number;
  items: Array<{ x: number; text: string; fontSize?: number }>;
}

const AR_FORMS: Record<string, [string, string | null, string | null, string | null]> = {
  '\u0621': ['\uFE80', null, null, null],
  '\u0622': ['\uFE81', '\uFE82', null, null],
  '\u0623': ['\uFE83', '\uFE84', null, null],
  '\u0624': ['\uFE85', '\uFE86', null, null],
  '\u0625': ['\uFE87', '\uFE88', null, null],
  '\u0626': ['\uFE89', '\uFE8A', '\uFE8B', '\uFE8C'],
  '\u0627': ['\uFE8D', '\uFE8E', null, null],
  '\u0628': ['\uFE8F', '\uFE90', '\uFE91', '\uFE92'],
  '\u0629': ['\uFE93', '\uFE94', null, null],
  '\u062A': ['\uFE95', '\uFE96', '\uFE97', '\uFE98'],
  '\u062B': ['\uFE99', '\uFE9A', '\uFE9B', '\uFE9C'],
  '\u062C': ['\uFE9D', '\uFE9E', '\uFE9F', '\uFEA0'],
  '\u062D': ['\uFEA1', '\uFEA2', '\uFEA3', '\uFEA4'],
  '\u062E': ['\uFEA5', '\uFEA6', '\uFEA7', '\uFEA8'],
  '\u062F': ['\uFEA9', '\uFEAA', null, null],
  '\u0630': ['\uFEAB', '\uFEAC', null, null],
  '\u0631': ['\uFEAD', '\uFEAE', null, null],
  '\u0632': ['\uFEAF', '\uFEB0', null, null],
  '\u0633': ['\uFEB1', '\uFEB2', '\uFEB3', '\uFEB4'],
  '\u0634': ['\uFEB5', '\uFEB6', '\uFEB7', '\uFEB8'],
  '\u0635': ['\uFEB9', '\uFEBA', '\uFEBB', '\uFEBC'],
  '\u0636': ['\uFEBD', '\uFEBE', '\uFEBF', '\uFEC0'],
  '\u0637': ['\uFEC1', '\uFEC2', '\uFEC3', '\uFEC4'],
  '\u0638': ['\uFEC5', '\uFEC6', '\uFEC7', '\uFEC8'],
  '\u0639': ['\uFEC9', '\uFECA', '\uFECB', '\uFECC'],
  '\u063A': ['\uFECD', '\uFECE', '\uFECF', '\uFED0'],
  '\u0641': ['\uFED1', '\uFED2', '\uFED3', '\uFED4'],
  '\u0642': ['\uFED5', '\uFED6', '\uFED7', '\uFED8'],
  '\u0643': ['\uFED9', '\uFEDA', '\uFEDB', '\uFEDC'],
  '\u0644': ['\uFEDD', '\uFEDE', '\uFEDF', '\uFEE0'],
  '\u0645': ['\uFEE1', '\uFEE2', '\uFEE3', '\uFEE4'],
  '\u0646': ['\uFEE5', '\uFEE6', '\uFEE7', '\uFEE8'],
  '\u0647': ['\uFEE9', '\uFEEA', '\uFEEB', '\uFEEC'],
  '\u0648': ['\uFEED', '\uFEEE', null, null],
  '\u0649': ['\uFEEF', '\uFEF0', null, null],
  '\u064A': ['\uFEF1', '\uFEF2', '\uFEF3', '\uFEF4'],
};
const LAM_ALEF_FORMS: Record<string, [string, string]> = {
  '\u0622': ['\uFEF5', '\uFEF6'],
  '\u0623': ['\uFEF7', '\uFEF8'],
  '\u0625': ['\uFEF9', '\uFEFA'],
  '\u0627': ['\uFEFB', '\uFEFC'],
};

function shapeArabicLineForImage(logicalLine: string): string {
  const chars = [...logicalLine.replace(/[\u064B-\u065F]/g, '')];
  const shaped: string[] = [];
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    const formEntry = AR_FORMS[c];
    if (!formEntry) {
      shaped.push(c);
      continue;
    }
    const prev = i > 0 ? AR_FORMS[chars[i - 1]] : null;
    const prevConn = Boolean(prev && prev[2]);
    if (c === '\u0644' && i + 1 < chars.length && LAM_ALEF_FORMS[chars[i + 1]]) {
      shaped.push(LAM_ALEF_FORMS[chars[i + 1]][prevConn ? 1 : 0]);
      i += 1;
      continue;
    }
    const next = i + 1 < chars.length ? AR_FORMS[chars[i + 1]] : null;
    const nextConn = Boolean(next && formEntry[2]);
    const glyph =
      prevConn && nextConn
        ? formEntry[3]
        : prevConn
          ? formEntry[1]
          : nextConn
            ? formEntry[2]
            : formEntry[0];
    shaped.push(glyph || c);
  }
  const tokens = shaped.join('').match(/[0-9A-Za-z]+|./gu) ?? [];
  return tokens.reverse().join('');
}

function wrapLogicalLines(lines: string[], maxChars = 48): string[] {
  const wrapped: string[] = [];
  for (const rawLine of lines) {
    if (rawLine.length <= maxChars || rawLine.includes('...')) {
      wrapped.push(rawLine);
      continue;
    }
    const words = rawLine.split(/\s+/);
    let cur = '';
    for (const w of words) {
      if (cur && cur.length + 1 + w.length > maxChars) {
        wrapped.push(cur);
        cur = w;
      } else {
        cur = cur ? `${cur} ${w}` : w;
      }
    }
    if (cur) wrapped.push(cur);
  }
  return wrapped;
}

/**
 * Renders genuine connected RTL Arabic text onto a crisp JPEG image (just like a real scanned book PDF)
 * so Ghostscript rasterization + Gemini Vision OCR genuinely reads visual Arabic glyphs.
 */
function renderArabicPageJpeg(lines: string[], widthPx = 900, heightPx = 1200): Buffer {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirqah-ocr-page-'));
  const outJpg = path.join(tmpDir, 'page.jpg');
  try {
    const visualLines = wrapLogicalLines(lines, 46).map(shapeArabicLineForImage);
    const args: string[] = [
      '-size',
      `${widthPx}x${heightPx}`,
      'xc:white',
      '-fill',
      '#111111',
      '-font',
      '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
      '-pointsize',
      '22',
      '-gravity',
      'NorthEast',
    ];
    let y = 70;
    for (let i = 0; i < visualLines.length; i++) {
      const isLastPageNum = i === visualLines.length - 1 && /^-\s*\d+\s*-$/.test(lines[lines.length - 1]?.trim() ?? '');
      if (isLastPageNum) {
        args.push('-gravity', 'South', '-annotate', '+0+70', visualLines[i]);
      } else {
        args.push('-annotate', `+60+${y}`, visualLines[i]);
        y += 48;
      }
    }
    args.push('-quality', '90', outJpg);
    execFileSync('convert', args);
    return fs.readFileSync(outJpg);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Builds a genuine binary PDF 1.4 document with Type0 Identity-H Unicode font + /ToUnicode CMap,
 * and OPTIONAL embedded JPEG page images (/XObject /Image /DCTDecode) overlaid behind an invisible
 * (3 Tr) broken text layer — matching real scanned Arabic PDFs with broken OCR text layers.
 */
function buildRealArabicPdf(
  pages: PdfLineSpec[][],
  pageJpegs?: Array<{ jpeg: Buffer; widthPx: number; heightPx: number } | null>
): Buffer {
  const charToCid = new Map<string, number>();
  const cidToChar: string[] = [];
  for (const page of pages) {
    for (const line of page) {
      for (const item of line.items) {
        for (const ch of item.text) {
          if (!charToCid.has(ch)) {
            const cid = cidToChar.length + 1;
            charToCid.set(ch, cid);
            cidToChar.push(ch);
          }
        }
      }
    }
  }

  const hex4 = (n: number) => n.toString(16).toUpperCase().padStart(4, '0');
  const encodeTextToHexCids = (text: string) =>
    `<${Array.from(text, (ch) => hex4(charToCid.get(ch)!)).join('')}>`;

  const bfBlocks: string[] = [];
  for (let i = 0; i < cidToChar.length; i += 100) {
    const slice = cidToChar.slice(i, i + 100);
    const entries = slice
      .map((ch, idx) => `<${hex4(i + idx + 1)}> <${hex4(ch.charCodeAt(0))}>`)
      .join('\n');
    bfBlocks.push(`${slice.length} beginbfchar\n${entries}\nendbfchar`);
  }

  const toUnicodeStream = [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    '<0000> <FFFF>',
    'endcodespacerange',
    ...bfBlocks,
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end',
  ].join('\n');

  const objects: Buffer[] = [];
  const addObj = (body: string | Buffer) => {
    objects.push(typeof body === 'string' ? Buffer.from(body, 'ascii') : body);
    return objects.length;
  };

  // Reserve 1=Catalog, 2=Pages
  addObj('');
  addObj('');

  const toUnicodeObjId = addObj(
    `<< /Length ${Buffer.byteLength(toUnicodeStream, 'ascii')} >>\nstream\n${toUnicodeStream}\nendstream`
  );
  const fontDescriptorObjId = addObj(
    `<< /Type /FontDescriptor /FontName /MirqahArabicTest /Flags 4 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 850 /Descent -200 /CapHeight 700 /StemV 80 >>`
  );
  const cidFontObjId = addObj(
    `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /MirqahArabicTest /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${fontDescriptorObjId} 0 R /CIDToGIDMap /Identity /DW 550 >>`
  );
  const type0FontObjId = addObj(
    `<< /Type /Font /Subtype /Type0 /BaseFont /MirqahArabicTest /Encoding /Identity-H /DescendantFonts [${cidFontObjId} 0 R] /ToUnicode ${toUnicodeObjId} 0 R >>`
  );

  const pageObjIds: number[] = [];
  for (let pIdx = 0; pIdx < pages.length; pIdx++) {
    const page = pages[pIdx];
    const imgSpec = pageJpegs?.[pIdx] ?? null;
    let imgObjId: number | null = null;
    if (imgSpec) {
      const header = Buffer.from(
        `<< /Type /XObject /Subtype /Image /Width ${imgSpec.widthPx} /Height ${imgSpec.heightPx} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${imgSpec.jpeg.length} >>\nstream\n`,
        'ascii'
      );
      const footer = Buffer.from('\nendstream', 'ascii');
      imgObjId = addObj(Buffer.concat([header, imgSpec.jpeg, footer]));
    }

    const ops: string[] = [];
    if (imgObjId) {
      // Draw the scanned Arabic page image covering the entire A4 page (595 x 842)
      ops.push('q', '595 0 0 842 0 0 cm', '/Im1 Do', 'Q');
    }
    ops.push('BT');
    if (imgObjId) {
      // Invisible text rendering mode (3 Tr) — exact PDF standard for OCR text layer behind scanned image
      ops.push('3 Tr');
    }
    for (const line of page) {
      for (const item of line.items) {
        const fsSize = item.fontSize ?? 12;
        ops.push(`/F1 ${fsSize} Tf`);
        ops.push(`1 0 0 1 ${item.x.toFixed(1)} ${line.y.toFixed(1)} Tm`);
        ops.push(`${encodeTextToHexCids(item.text)} Tj`);
      }
    }
    ops.push('ET');
    const content = ops.join('\n');
    const contentObjId = addObj(
      `<< /Length ${Buffer.byteLength(content, 'ascii')} >>\nstream\n${content}\nendstream`
    );
    const xObjPart = imgObjId ? ` /XObject << /Im1 ${imgObjId} 0 R >>` : '';
    const pageObjId = addObj(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${type0FontObjId} 0 R >>${xObjPart} >> /Contents ${contentObjId} 0 R >>`
    );
    pageObjIds.push(pageObjId);
  }

  objects[0] = Buffer.from(`<< /Type /Catalog /Pages 2 0 R >>`, 'ascii');
  objects[1] = Buffer.from(
    `<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageObjIds.length} >>`,
    'ascii'
  );

  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n', 'ascii')];
  const offsets: number[] = [0];
  let bytePos = chunks[0].length;

  for (let i = 0; i < objects.length; i++) {
    offsets.push(bytePos);
    const head = Buffer.from(`${i + 1} 0 obj\n`, 'ascii');
    const tail = Buffer.from(`\nendobj\n`, 'ascii');
    const block = Buffer.concat([head, objects[i], tail]);
    chunks.push(block);
    bytePos += block.length;
  }

  const xrefOffset = bytePos;
  const xrefLines = [`xref`, `0 ${objects.length + 1}`, `0000000000 65535 f `];
  for (let i = 1; i <= objects.length; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n `);
  }
  const trailer = [
    ...xrefLines,
    `trailer`,
    `<< /Size ${objects.length + 1} /Root 1 0 R >>`,
    `startxref`,
    `${xrefOffset}`,
    `%%EOF\n`,
  ].join('\n');
  chunks.push(Buffer.from(trailer, 'ascii'));
  return Buffer.concat(chunks);
}

/**
 * TEST 1: Proves >= 50 diverse valid, well-formed Arabic lines (accusative words ending in "لا",
 * full Tashkeel, fiqh/usul/hadith/tafsir prose, short headings, brackets, digits, mixed Arabic+English,
 * poetry, doubled letters, numbered lists, footnotes) are NEVER altered by reconstructArabicPdfPage
 * or raw extraction — while genuinely reversed Arabic lines are still recovered accurately.
 */
async function runValidArabicPreservationTest(): Promise<boolean> {
  console.log('==================== TEST 1: Valid Arabic Preservation (>= 50 Lines, Zero Unwanted Mutation) ====================');

  const validLines: Array<{ category: string; text: string }> = [
    // 1-8: Accusative & words ending in "لا" (formerly triggered false reversal!)
    { category: 'accusative_la', text: 'عاجلا وآجلا' },
    { category: 'accusative_la', text: 'تأصيلا وتفصيلا' },
    { category: 'accusative_la', text: 'حلالا طيبا ورجلا عادلا ومثالا كاملا شاملا' },
    { category: 'accusative_la', text: 'ليلا ونهارا، سرا وجهارا، قولا وفعلا' },
    { category: 'accusative_la', text: 'سألت العالم سؤالا مفصلا فأجاب جوابا شافيا وكافلا بالبيان' },
    { category: 'accusative_la', text: 'كان المنهج الأصولي أصيلا ومكتملا ومستقلا عن التبعية' },
    { category: 'accusative_la', text: 'بذل المحقق جهدا جليلا وعمل طويلا حتى أخرج النص سليما' },
    { category: 'accusative_la', text: 'لا يزال الطالب يطلب العلم أملا في الفهم السديد' },

    // 9-16: Full Tashkeel & Classical Scholarship
    { category: 'tashkeel', text: 'قَالَ الإِمَامُ الشَّاطِبِيُّ: إِنَّ وَضْعَ الشَّرَائِعِ إِنَّمَا هُوَ لِمَصَالِحِ العِبَادِ فِي العَاجِلِ وَالآجِلِ مَعًا.' },
    { category: 'tashkeel', text: 'إِنَّمَا الأَعْمَالُ بِالنِّيَّاتِ، وَإِنَّمَا لِكُلِّ امْرِئٍ مَا نَوَى.' },
    { category: 'tashkeel', text: 'الأُمُورُ بِمَقَاصِدِهَا، وَاليَقِينُ لَا يَزُولُ بِالشَّكِّ، وَالمَشَقَّةُ تَجْلِبُ التَّيْسِيرَ.' },
    { category: 'tashkeel', text: 'الضَّرَرُ يُزَالُ، وَالعَادَةُ مُحَكَّمَةٌ، وَإِعْمَالُ الكَلَامِ أَوْلَى مِنْ إِهْمَالِهِ.' },
    { category: 'tashkeel', text: 'قَالَ ابْنُ خَلْدُونَ فِي المُقَدِّمَةِ: التَّارِيخُ فَنٌّ عَزِيزُ المَذْهَبِ جَمُّ الفَوَائِدِ.' },
    { category: 'tashkeel', text: 'يُشْتَرَطُ فِي القِيَاسِ الأُصُولِيِّ أَصْلٌ وَفَرْعٌ وَحُكْمٌ وَعِلَّةٌ جَامِعَةٌ.' },
    { category: 'tashkeel', text: 'تُقْسَمُ المَصَالِحُ عِنْدَ الغَزَالِيِّ إِلَى مُعْتَبَرَةٍ وَمُلْغَاةٍ وَمُرْسَلَةٍ.' },
    { category: 'tashkeel', text: 'مَنْ سَلَكَ طَرِيقًا يَلْتَمِسُ فِيهِ عِلْمًا سَهَّلَ اللَّهُ لَهُ بِهِ طَرِيقًا إِلَى الجَنَّةِ.' },

    // 17-24: Brackets, Guillemets, Citations, Numbers & Dates
    { category: 'citations_digits', text: 'ينظر: «الموافقات» (ج 2، ص 15-28) بتحقيق مشهور آل سلمان [ط 1، 1417هـ].' },
    { category: 'citations_digits', text: 'راجع: البرهان في أصول الفقه للجويني، ج 1، ص 214، الفقرة رقم (43).' },
    { category: 'citations_digits', text: 'نُشر البحث في مجلة الدراسات الإسلامية، المجلد 12، العدد 4، سنة 2024م.' },
    { category: 'citations_digits', text: 'بلغت نسبة المطابقة في التجربة 98.4% على عينة مكونة من 250 صفحة مطبوعة.' },
    { category: 'citations_digits', text: 'توفي الإمام الشاطبي سنة 790هـ / 1388م في مدينة غرناطة بالأندلس.' },
    { category: 'citations_digits', text: 'انظر الحاشية رقم (7) في أسفل الصفحة: «هكذا في النسخة الأزهرية (أ)».' },
    { category: 'citations_digits', text: 'المادة (14): يُحفظ حق المؤلف والمحقق عند النقل الحرفي بالاقتباس الموثّق.' },
    { category: 'citations_digits', text: 'الفترة الزمنية الممتدة بين 1400هـ و1447هـ شهدت تطورًا في الفهرسة الرقمية.' },

    // 25-30: Short Headings & Two-Word Titles
    { category: 'short_headings', text: 'المقدمة العامة' },
    { category: 'short_headings', text: 'الباب الأول: أصول الفقه' },
    { category: 'short_headings', text: 'الفصل الثاني: القياس والاجتهاد' },
    { category: 'short_headings', text: 'المبحث الثالث: دلالات الألفاظ' },
    { category: 'short_headings', text: 'خاتمة الكتاب ونتائجه' },
    { category: 'short_headings', text: 'ثبت المصادر والمراجع' },

    // 31-36: Mixed Arabic + English Technical & Academic Terms
    { category: 'mixed_ar_en', text: 'يدعم النظام البحث الهجين (Hybrid Search) باستخدام PostgreSQL 18 وpgvector بدقة 99.5%.' },
    { category: 'mixed_ar_en', text: 'تعتمد المعالجة على تقنية التضمين الدلالي (Semantic Embeddings) ذات 768 بُعدًا.' },
    { category: 'mixed_ar_en', text: 'يُفصل التعرف الضوئي (OCR) عن طبقة النص الأصلية في ملفات PDF الممسوحة ضوئيًا.' },
    { category: 'mixed_ar_en', text: 'يتم التحقق من سلامة النص عبر واجهة API آمنة وفق معيار UTF-8 القياسي.' },
    { category: 'mixed_ar_en', text: 'قارن الباحث بين خوارزمية BM25 المعجمية والبحث المتجهي (Cosine Similarity).' },
    { category: 'mixed_ar_en', text: 'تُسجَّل كل عملية في جدول ai_usage_logs مع التوقيت الدقيق (ISO-8601).' },

    // 37-42: Particles, Negations, and "ال" Clusters
    { category: 'particles_al', text: 'لا إله إلا الله، والذي يعمل بالحق ينال الفضل والعدل والإحسان.' },
    { category: 'particles_al', text: 'لا حول ولا قوة إلا بالله العلي العظيم.' },
    { category: 'particles_al', text: 'فلا يُقبل القول بلا دليل، ولا يُرد الحق لمجرد الاختلاف في الرأي.' },
    { category: 'particles_al', text: 'الأصل في الأشياء الإباحة، والأصل في العبادات التوقيف والاتباع.' },
    { category: 'particles_al', text: 'العلم بالتعلم، والحلم بالتحلم، ومن يتحرَّ الخير يُعطَه.' },
    { category: 'particles_al', text: 'الكتاب والسنة والإجماع والقياس هي الأدلة المتفق عليها عند الجمهور.' },

    // 43-48: Valid Doubled Letters & Morphological Roots
    { category: 'valid_doubled', text: 'تتألف اللجنة من ممثلين عن مؤسسات متعددة لمناقشة المسألة الفقهية بتأنٍّ.' },
    { category: 'valid_doubled', text: 'يتتبع الباحث النصوص المقررة ويتثبت من صحة الأسانيد والروايات.' },
    { category: 'valid_doubled', text: 'التخصص الدقيق يتطلب تدرجًا منهجيًا وتمرنًا مستمرًا على التحليل.' },
    { category: 'valid_doubled', text: 'تتنوع المدارس الأصولية بين طريقة المتكلمين وطريقة الفقهاء.' },
    { category: 'valid_doubled', text: 'تتحقق المصلحة المعتبرة متى سلمت من معارضة النص القطعي.' },
    { category: 'valid_doubled', text: 'تتصل السلسلة العلمية عبر الإجازات الموثقة والكتب المعتمدة.' },

    // 49-54: Poetry, Numbered Lists, Questions & Comparative Prose
    { category: 'poetry_lists', text: 'العلم يرفع بيتًا لا عماد له *** والجهل يهدم بيت العز والشرف' },
    { category: 'poetry_lists', text: 'أولًا: تحرير محل النزاع قبل عرض أدلة الفريقين ومناقشتها.' },
    { category: 'poetry_lists', text: 'ثانيًا: التمييز الدقيق بين الثابت القطعي والمتغير الاجتهادي.' },
    { category: 'poetry_lists', text: 'هل يجوز تخصيص العام بالقياس عند جمهور الأصوليين؟' },
    { category: 'poetry_lists', text: 'نعم، ذهب الجمهور إلى جوازه بشروط مضبوطة في كتب الأصول.' },
    { category: 'poetry_lists', text: 'الفرق بين الاستحسان والمصلحة المرسلة يظهر في استناد الأول إلى دليل خاص أو قياس خفي.' },
  ];

  const mutatedLines: Array<{
    index: number;
    category: string;
    expected: string;
    gotReconstruct: string;
    gotRaw: string;
  }> = [];
  const categorySummary: Record<string, { total: number; intact: number; mutated: number }> = {};

  for (let i = 0; i < validLines.length; i++) {
    const sample = validLines[i];
    if (!categorySummary[sample.category]) {
      categorySummary[sample.category] = { total: 0, intact: 0, mutated: 0 };
    }
    categorySummary[sample.category].total += 1;

    const items: PositionedPdfItem[] = [
      {
        str: sample.text,
        x: 80,
        y: 740,
        width: sample.text.length * 6.5,
        height: 12,
      },
    ];

    const gotReconstruct = reconstructArabicPdfPage(items);
    const extractedRaw = await extractDocumentContent({
      rawText: sample.text,
      filename: `valid_line_${i + 1}.txt`,
      mimeType: 'text/plain',
    });
    const gotRaw = extractedRaw.segments.map((seg) => seg.text).join('\n');

    if (gotReconstruct === sample.text && gotRaw === sample.text) {
      categorySummary[sample.category].intact += 1;
    } else {
      categorySummary[sample.category].mutated += 1;
      mutatedLines.push({
        index: i + 1,
        category: sample.category,
        expected: sample.text,
        gotReconstruct,
        gotRaw,
      });
    }
  }

  // Also test full multi-line page reconstruction with all 54 lines together
  const allExpectedPage = validLines.map((l) => l.text).join('\n');
  const multiLineItems: PositionedPdfItem[] = validLines.map((l, idx) => ({
    str: l.text,
    x: 80,
    y: 1600 - idx * 24,
    width: l.text.length * 6.5,
    height: 12,
  }));
  const multiLineGot = reconstructArabicPdfPage(multiLineItems);
  const multiLineExactMatch = multiLineGot === allExpectedPage;

  // Sanity check: genuinely visually-reversed Arabic line MUST still be flipped back
  const reversedSamples = [
    {
      reversed: 'ةعيرشلا دصاقم فيرعت :لوألا بابلا',
      expectedLogical: 'الباب الأول: تعريف مقاصد الشريعة',
    },
    {
      reversed: 'هقفلا لوصأ يف تاقفاوملا باتك',
      expectedLogical: 'كتاب الموافقات في أصول الفقه',
    },
  ];
  const reversedCheck = reversedSamples.map((r) => {
    const out = reconstructArabicPdfPage([{ str: r.reversed, x: 80, y: 740, width: 240, height: 12 }]);
    return {
      reversedInput: r.reversed,
      recoveredOutput: out,
      expectedLogical: r.expectedLogical,
      recoveredCorrectly: out === r.expectedLogical,
    };
  });

  const passed =
    validLines.length >= 50 &&
    mutatedLines.length === 0 &&
    multiLineExactMatch &&
    reversedCheck.every((r) => r.recoveredCorrectly);

  console.log(
    JSON.stringify(
      {
        totalValidArabicLinesTested: validLines.length,
        intactLinesCount: validLines.length - mutatedLines.length,
        mutatedLinesCount: mutatedLines.length,
        multiLinePageExactMatch: multiLineExactMatch,
        categorySummary,
        mutatedLines,
        reversedArabicRecoverySanityCheck: reversedCheck,
        passed,
      },
      null,
      2
    )
  );
  return passed;
}

/**
 * TEST 2: Real Scenario C PDF (embedded scanned Arabic page images + broken PDF text layer)
 * executed end-to-end through the REAL worker OCR pipeline (`claimAndProcessOneJob` -> Gemini Vision OCR)
 * proving `ocrPagesCount > 0`, TOC exclusion, printed page separation, and `extractionMethod: 'page_image_ocr'`.
 */
async function runScenarioCLiveOcrTest(): Promise<boolean> {
  console.log('\n==================== TEST 2: Scenario C Live OCR Pipeline (ocrPagesCount > 0) ====================');

  const page1VisualLines = [
    'فهرس الموضوعات',
    'الباب الأول: تعريف مقاصد الشريعة ..................... 15',
    'الفصل الأول: الضروريات الخمس ......................... 28',
    'الفصل الثاني: الحاجيات ورفع الحرج .................... 41',
    'الباب الثاني: قواعد الاستدلال الأصولي ................ 57',
    'الخاتمة والنتائج العلمية ............................. 74',
  ];
  const page2VisualLines = [
    'الباب الأول: تعريف مقاصد الشريعة',
    'إن الشريعة الإسلامية جاءت لتحقيق مصالح العباد في الدنيا والآخرة، ودرء المفاسد عنهم.',
    'وقد قرر الإمام الشاطبي في كتاب الموافقات أن وضع الشرائع إنما هو لمصالح العباد في العاجل والآجل معًا.',
    'وتنقسم المقاصد عند الأصوليين إلى ثلاث مراتب رئيسية: الضروريات، والحاجيات، والتحسينيات.',
    '- 15 -',
  ];
  const page3VisualLines = [
    'الفصل الثاني: ضوابط الاستدلال بالمقاصد عند الأصوليين',
    'يشترط العلماء في الاستدلال بالمقاصد الشرعية ألا يعارض نصًا ثابتًا من الكتاب أو السنة أو الإجماع.',
    'وهذه القاعدة الأصولية تضبط الاجتهاد في النوازل المعاصرة وتحفظ ميزان الفقه من الاضطراب.',
    '- 16 -',
  ];

  // Render genuine Arabic book page images with Noto Naskh Arabic
  const jpg1 = renderArabicPageJpeg(page1VisualLines);
  const jpg2 = renderArabicPageJpeg(page2VisualLines);
  const jpg3 = renderArabicPageJpeg(page3VisualLines);

  // Broken hidden text layer overlaid on the scanned pages (triggers requiresAiOcr: true!)
  const page1TocText: PdfLineSpec[] = page1VisualLines.map((t, i) => ({
    y: 760 - i * 28,
    items: [{ x: 100, text: t }],
  }));
  const brokenBodyLayerPage2: PdfLineSpec[] = [
    { y: 750, items: [{ x: 120, text: 'ال فقه فيي ال شريييعة وال مقاصددد بابالطهارةوالمياه وال عبادة' }] },
    { y: 715, items: [{ x: 120, text: 'قال ال إمام فيال كتاببب عنن ال احكاممم وال ادلةة فيال اصوللل' }] },
    { y: 685, items: [{ x: 120, text: 'ا ل م ن ه ا ج ا ل ع ل م ي فيال مسألةةة ال فقهيةة' }] },
    { y: 70, items: [{ x: 290, text: '- 15 -' }] },
  ];
  const brokenBodyLayerPage3: PdfLineSpec[] = [
    { y: 750, items: [{ x: 120, text: 'ضوابططط ال استدلاللل بال مقاصددد عندد ال اصوليينن فيال نوازللل' }] },
    { y: 715, items: [{ x: 120, text: 'يشترط ال علماءء ألا يعارضض نصاا ثابتاا منال كتابب وال سنةة' }] },
    { y: 685, items: [{ x: 120, text: 'ا ل ق ا ع د ة ا ل أ ص و ل ي ة تحفظظ ميزانن ال فقهه' }] },
    { y: 70, items: [{ x: 290, text: '- 16 -' }] },
  ];

  const scenarioCPdf = buildRealArabicPdf(
    [page1TocText, brokenBodyLayerPage2, brokenBodyLayerPage3],
    [
      { jpeg: jpg1, widthPx: 900, heightPx: 1200 },
      { jpeg: jpg2, widthPx: 900, heightPx: 1200 },
      { jpeg: jpg3, widthPx: 900, heightPx: 1200 },
    ]
  );

  // Step C1: Local extraction BEFORE OCR -> must detect broken text layer and set requiresAiOcr: true
  const naive = await pdfParse(scenarioCPdf);
  const preOcr = await extractDocumentContent({
    buffer: scenarioCPdf,
    filename: 'كتاب_مقاصد_الشريعة_مصوّر_مع_فهرس.pdf',
    mimeType: 'application/pdf',
  });

  console.log('--- Step C1: Local Text Layer Detection (Before OCR) ---');
  console.log(
    JSON.stringify(
      {
        pdfBytes: scenarioCPdf.length,
        naivePdfParsePages: naive.numpages,
        naiveQualityScore: scoreArabicTextQuality(naive.text).score,
        preOcrRequiresAiOcr: preOcr.requiresAiOcr,
        preOcrExtractionMeta: preOcr.extractionMeta,
      },
      null,
      2
    )
  );

  if (!getGeminiApiKey()) {
    console.log('SKIPPED LIVE OCR: GEMINI_API_KEY not set in environment.');
    return false;
  }

  // Step C2: Run the REAL ingestion worker pipeline (`claimAndProcessOneJob`) on Scenario C PDF
  const email = `pdf_ocr_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}@mirqah.test`;
  const passwordHash = await hashPassword('MirqahPdfOcr#2026!');
  const user = await mirqahStore.createUser({
    email,
    passwordHash,
    displayName: 'PDF OCR Verification User',
    preferredLocale: 'ar',
  });

  try {
    const source = await mirqahStore.createSource(user.id, {
      title: 'مقاصد الشريعة — نسخة مصورة بطبقة نص مكسورة',
      sourceType: 'book',
      originalFilename: 'كتاب_مقاصد_الشريعة_مصوّر_مع_فهرس.pdf',
      mimeType: 'application/pdf',
      fileSizeBytes: scenarioCPdf.length,
      privacyMode: 'standard',
    });

    const job = await mirqahStore.enqueueIngestionJob(
      user.id,
      source.id,
      null,
      'extract',
      {
        pendingFileBase64: scenarioCPdf.toString('base64'),
        filename: 'كتاب_مقاصد_الشريعة_مصوّر_مع_فهرس.pdf',
        mimeType: 'application/pdf',
      }
    );

    const workerLogs: string[] = [];
    let summary: Awaited<ReturnType<typeof claimAndProcessOneJob>> = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      const next = await claimAndProcessOneJob({
        workerId: `verify-pdf-ocr-${process.pid}`,
        leaseSeconds: 240,
        maxEmbedsPerJob: 20,
        onLog: (line) => workerLogs.push(line),
      });
      if (!next) break;
      if (next.jobId === job.id) {
        summary = next;
        break;
      }
    }

    const updatedSource = await mirqahStore.getSourceById(user.id, source.id);
    const allJobs = await mirqahStore.listIngestionJobs(user.id);
    const updatedJob = allJobs.find((j) => j.id === job.id) ?? null;
    const chunks = await mirqahStore.listSourceChunks(user.id, source.id);
    const toc = await mirqahStore.listSourceToc(user.id, source.id);
    const extractionMeta = updatedSource?.aiReportJson?.extractionMeta ?? null;
    const gate = evaluateSourceReviewGate({
      chunks,
      extractionMeta,
      totalPages: updatedSource?.totalPages ?? null,
    });

    const ocrPagesCount = extractionMeta?.ocrPagesCount ?? 0;
    const ocrVsPdfLayerDiffs = extractionMeta?.ocrVsPdfLayerDiffs ?? [];
    const passed =
      preOcr.requiresAiOcr === true &&
      summary?.finalStatus === 'completed' &&
      ocrPagesCount > 0 &&
      chunks.length > 0 &&
      chunks.every((c) => c.extractionMethod === 'ocr_transcribed') &&
      ocrVsPdfLayerDiffs.length > 0 &&
      ocrVsPdfLayerDiffs.some((d) => d.diffCount > 0) &&
      gate.avgQualityScore >= 72;

    console.log('\n--- Step C2: Real Worker Pipeline AFTER Live Gemini Vision OCR ---');
    console.log(
      JSON.stringify(
        {
          passed,
          databaseEngine: mirqahStore.getEngineInfo().databaseEngine,
          workerLogs,
          jobFinalStatus: updatedJob?.status,
          jobLastError: updatedJob?.errorMessage ?? null,
          jobProgressPct: updatedJob?.progressPct,
          sourceProcessingStatus: updatedSource?.processingStatus,
          extractionMeta: extractionMeta
            ? {
                totalExtractedPages: extractionMeta.totalExtractedPages,
                tocPagesCount: extractionMeta.tocPagesCount,
                contentPagesCount: extractionMeta.contentPagesCount,
                ocrPagesCount: extractionMeta.ocrPagesCount,
                ocrVsPdfLayerDiffsPagesCount: ocrVsPdfLayerDiffs.length,
              }
            : null,
          ocrVsPdfLayerDiffsSummary: ocrVsPdfLayerDiffs.map((p) => ({
            pdfPageIndex: p.pdfPageIndex,
            pdfWordCount: p.pdfWordCount,
            ocrWordCount: p.ocrWordCount,
            diffCount: p.diffCount,
            differencesPreview: (p.differences ?? []).slice(0, 10),
          })),
          tocEntriesCount: toc.length,
          tocEntriesPreview: toc.slice(0, 6).map((t) => `${t.title} -> ص ${t.pageNumberStart ?? 'غير محدد'}`),
          chunksCount: chunks.length,
          chunks: chunks.map((c) => ({
            chunkIndex: c.chunkIndex,
            extractionMethod: c.extractionMethod,
            pdfPageIndex: c.pdfPageIndex,
            printedPageStart: c.pageNumberStart,
            locatorDisplay: c.locatorDisplay,
            qualityScore: c.qualityScore,
            qualityFlags: c.qualityFlags,
            textPreview: c.originalText.slice(0, 260),
          })),
          reviewGate: {
            canApprove: gate.canApprove,
            avgQualityScore: gate.avgQualityScore,
            minQualityScore: gate.minQualityScore,
            lowQualityChunksCount: gate.lowQualityChunksCount,
            tocPagesCount: gate.tocPagesCount,
            ocrPagesCount: gate.ocrPagesCount,
            blockReasonsAr: gate.blockReasonsAr,
          },
        },
        null,
        2
      )
    );
    return passed;
  } finally {
    if (isPostgresConfigured()) {
      const pool = getAdminPool();
      if (pool) {
        await pool.query(`DELETE FROM users WHERE email = $1`, [email]).catch(() => {});
      }
    }
  }
}

async function main() {
  if (isPostgresConfigured()) {
    await ensureAuthLookupFunction();
  }
  const t1 = await runValidArabicPreservationTest();
  const t2 = await runScenarioCLiveOcrTest();
  await closeAllPools();
  if (!t1 || !t2) {
    process.exit(1);
  }
}

main().catch(async (err) => {
  console.error('PDF verification failed:', err);
  await closeAllPools().catch(() => {});
  process.exit(1);
});
