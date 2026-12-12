/**
 * Arabic PDF & text reconstruction, quality scoring, TOC classification,
 * printed page extraction, and review-gate evaluation utilities shared by
 * browser (pdfjs-dist) and server pipelines.
 */

export interface PositionedPdfItem {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
  hasEOL?: boolean;
  dir?: string;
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

export const STRICT_LITERAL_OCR_PROMPT =
  'انسخ النص الظاهر في الصورة كما هو بحرفيته التامة. ممنوع تصحيح الكلمات أو إعادة كتابتها أو تعديل صياغتها أو إكمال أي نص ناقص أو التخمين من السياق. أي كلمة غير واضحة أو غير مقروءة تُكتب بين علامتي [؟]. حافظ على السطور والفقرات وأرقام الصفحات المطبوعة كما تظهر في الصورة فقط دون اختراع أرقام صفحات.';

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

export const QUALITY_FLAG_LABELS: Record<'ar' | 'en', Record<ChunkQualityFlag, string>> = {
  ar: {
    detached_al: 'انفصال «ال» عن الكلمة',
    repeated_chars: 'حروف زائدة أو مكررة',
    glued_words: 'كلمات ملتصقة بدون مسافات',
    fragmented_letters: 'حروف مفككة متتابعة',
    low_known_words: 'نسبة الكلمات العربية المعروفة منخفضة',
    corrupted_encoding: 'تلف في ترميز الخط',
    reversed_direction: 'نص عربي معكوس الاتجاه',
    too_short: 'مقطع قصير جدًا',
    toc_like_content: 'محتوى شبيه بصفحة فهرس',
  },
  en: {
    detached_al: 'Detached "ال" prefix',
    repeated_chars: 'Extra / repeated letters',
    glued_words: 'Glued words without spaces',
    fragmented_letters: 'Fragmented single letters',
    low_known_words: 'Low recognized Arabic word ratio',
    corrupted_encoding: 'Corrupted font encoding',
    reversed_direction: 'Reversed Arabic text direction',
    too_short: 'Very short text',
    toc_like_content: 'TOC-like content inside body',
  },
};

export interface ArabicTextQualityResult {
  score: number; // 0..100
  isWeak: boolean; // score < 68
  flags: ChunkQualityFlag[];
  metrics: {
    arabicWordCount: number;
    knownArabicWordRatio: number;
    detachedAlCount: number;
    repeatedCharCount: number;
    gluedWordCount: number;
    fragmentedLetterRuns: number;
    badEncodingRatio: number;
    directionScore: number;
  };
}

export interface ParsedTocEntry {
  headingLevel: number;
  title: string;
  pageNumberStart: number | null;
  pdfPageIndex: number | null;
}

export interface PageKindClassification {
  kind: 'toc' | 'content';
  confidence: number;
  reasons: string[];
  parsedTocEntries: ParsedTocEntry[];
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

export const WEAK_QUALITY_THRESHOLD = 68;
export const MIN_AVG_QUALITY_FOR_APPROVAL = 72;
export const MAX_TOC_RATIO_FOR_APPROVAL = 0.35;

const ARABIC_CHAR_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const ARABIC_CHAR_GLOBAL_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g;
const ARABIC_LETTER_ONLY_RE = /^[\u0621-\u063A\u0641-\u064A\u0671]+$/;
const PRESENTATION_FORM_RE = /[\uFB50-\uFDFF\uFE70-\uFEFF]/;
const DIACRITIC_ONLY_RE = /^[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]+$/;

// High-frequency Arabic function words, scholarly, fiqh, usul, and academic vocabulary (unvocalized, normalized Alef)
const KNOWN_ARABIC_WORDS = new Set([
  // Function words, prepositions, particles, pronouns
  'في', 'من', 'علي', 'على', 'الي', 'إلى', 'الى', 'عن', 'ان', 'أن', 'إن', 'ما', 'لا', 'لم', 'لن',
  'قد', 'بل', 'او', 'أو', 'ثم', 'حتي', 'حتى', 'عند', 'بين', 'بعد', 'قبل', 'غير', 'كل', 'بعض',
  'جميع', 'اكثر', 'أكثر', 'اقل', 'أقل', 'مثل', 'نحو', 'كما', 'لان', 'لأن', 'حيث', 'اذ', 'إذ',
  'اذا', 'إذا', 'لو', 'لما', 'مع', 'له', 'لها', 'لهم', 'منه', 'منها', 'منهم', 'فيه', 'فيها',
  'فيهم', 'عليه', 'عليها', 'عليهم', 'اليه', 'إليه', 'اليها', 'إليها', 'به', 'بها', 'بهم',
  'عنه', 'عنها', 'عنهم', 'هو', 'هي', 'هم', 'هن', 'انت', 'أنت', 'نحن', 'انا', 'أنا', 'هذا',
  'هذه', 'هؤلاء', 'ذلك', 'تلك', 'اولئك', 'الذي', 'التي', 'الذين', 'اللاتي', 'وهو', 'وهي',
  'وهم', 'وقد', 'فان', 'فإن', 'وان', 'وإن', 'فمن', 'فما', 'فلا', 'ولا', 'ولم', 'ولن', 'وما',
  'ومن', 'وفي', 'وعلي', 'وعلى', 'والي', 'وإلى', 'وعن', 'اي', 'أي', 'اما', 'أما', 'إما', 'الا',
  'إلا', 'سوي', 'سوى', 'دون', 'فوق', 'تحت', 'امام', 'أمام', 'خلف', 'حول', 'خلال', 'ضد', 'نفس',
  'ذات', 'كان', 'كانت', 'كانوا', 'يكون', 'تكون', 'ليس', 'ليست', 'صار', 'اصبح', 'أصبح', 'ظل',
  'زال', 'بات', 'نعم', 'بلي', 'بلى', 'اجل', 'أجل', 'كلا', 'لعل', 'ليت', 'لكن', 'ولكن', 'كي',
  'لكي', 'بما', 'مما', 'عما', 'فيما', 'كيف', 'متي', 'متى', 'اين', 'أين', 'كم', 'ايضا', 'أيضا',
  'جدا', 'فقط', 'هنا', 'هناك', 'الآن', 'الان', 'اليوم', 'حين', 'وقت', 'زمن', 'مرة', 'مرات',
  // Core verbs & scholarly discourse
  'قال', 'يقول', 'قول', 'قوله', 'قيل', 'ذكر', 'يذكر', 'ذكرت', 'روي', 'روى', 'يروي', 'ثبت',
  'يثبت', 'صح', 'يصح', 'وجب', 'يجب', 'جاز', 'يجوز', 'حرم', 'يحرم', 'كره', 'يكره', 'ندب',
  'سن', 'يسن', 'شرع', 'يشرع', 'دل', 'يدل', 'دلت', 'ورد', 'يرد', 'جاء', 'يجيء', 'اتفق', 'اختلف',
  'ذهب', 'اختار', 'رجح', 'نقل', 'حكي', 'حكى', 'اشترط', 'بين', 'يبين', 'وضح', 'يوضح', 'شرح',
  'يشرح', 'فسر', 'يفسر', 'اعلم', 'علم', 'يعلم', 'عرف', 'يعرف', 'فهم', 'يفهم', 'نظر', 'ينظر',
  'اراد', 'أراد', 'يريد', 'قصد', 'يقصد', 'عمل', 'يعمل', 'فعل', 'يفعل', 'ترك', 'يترك', 'اخذ',
  'أخذ', 'ياخذ', 'اعطي', 'أعطى', 'جعل', 'يجعل', 'وضع', 'يضع', 'رفع', 'يرفع', 'سقط', 'يسقط',
  'لزم', 'يلزم', 'بطل', 'يبطل', 'فسد', 'يفسد', 'انما', 'إنما', 'يعني', 'المراد', 'المقصود',
  // Islamic, classical & modern academic nouns
  'الله', 'تعالي', 'تعالى', 'سبحانه', 'عز', 'وجل', 'رسول', 'النبي', 'صلي', 'صلى', 'وسلم',
  'رضي', 'رحمه', 'الكتاب', 'السنة', 'القران', 'القرآن', 'الحديث', 'الاجماع', 'الإجماع', 'القياس',
  'باب', 'فصل', 'كتاب', 'مبحث', 'مطلب', 'مسالة', 'مسألة', 'فرع', 'تنبيه', 'فائدة', 'خاتمة',
  'مقدمة', 'تمهيد', 'قسم', 'جزء', 'مجلد', 'صفحة', 'عنوان', 'فهرس', 'محتويات', 'ملخص', 'نتائج',
  'الشريعة', 'الفقه', 'الاصول', 'الأصول', 'العقيدة', 'التفسير', 'التوحيد', 'الاخلاق', 'الأخلاق',
  'العلم', 'العلماء', 'الفقهاء', 'المذهب', 'المنهاج', 'الشرح', 'المتن', 'الحاشية', 'التحقيق',
  'الاستهداء', 'الامام', 'الإمام', 'الشيخ', 'المصنف', 'المؤلف', 'الشارح', 'القاضي', 'الحافظ',
  'الحكم', 'الاحكام', 'الأحكام', 'الدليل', 'الادلة', 'الأدلة', 'الاصل', 'الأصل', 'القول',
  'الاقوال', 'الأقوال', 'الوجه', 'الاوجه', 'الشرط', 'الشروط', 'الركن', 'الاركان', 'الأركان',
  'السبب', 'الاسباب', 'الأسباب', 'المانع', 'الموانع', 'الواجب', 'الفرض', 'المستحب', 'المندوب',
  'المباح', 'المكروه', 'الحرام', 'المحرم', 'الصحيح', 'الفاسد', 'الباطل', 'الظاهر', 'الاصح',
  'الأصح', 'المعتمد', 'الراجح', 'المرجوح', 'الخلاف', 'الاتفاق', 'الجمهور', 'الشافعي', 'النووي',
  'احمد', 'أحمد', 'مالك', 'حنيفة', 'القاعدة', 'القواعد', 'الضابط', 'الضوابط', 'التعريف',
  'المعني', 'المعنى', 'اللغة', 'الاصطلاح', 'البيان', 'التوضيح', 'الاستدلال', 'الترجيح', 'الجمع',
  'الفرق', 'المثال', 'الامثلة', 'الأمثلة', 'النسخ', 'التخصيص', 'التقييد', 'العام', 'الخاص',
  'المطلق', 'المقيد', 'المجمل', 'المبين', 'الناسخ', 'المنسوخ', 'المقاصد', 'المصلحة', 'المفسدة',
  'الضرورة', 'الحاجة', 'الطهارة', 'الوضوء', 'الغسل', 'التيمم', 'الصلاة', 'الزكاة', 'الصيام',
  'الصوم', 'الحج', 'العمرة', 'البيع', 'الربا', 'النكاح', 'الطلاق', 'العدة', 'النفقة', 'الميراث',
  'الوصية', 'الوقف', 'الجنايات', 'الحدود', 'القضاء', 'الشهادات', 'الايمان', 'الإيمان', 'النذر',
  'الحمد', 'لله', 'رب', 'العالمين', 'بسم', 'الرحمن', 'الرحيم', 'الصلاة', 'السلام', 'الناس',
  'الانسان', 'الإنسان', 'المسلم', 'المسلمين', 'المؤمن', 'المؤمنين', 'القلب', 'النفس', 'العقل',
  'الحق', 'العدل', 'الرحمة', 'الخير', 'الشر', 'الدنيا', 'الآخرة', 'الاخرة', 'العبادة', 'الطاعة',
  'المعصية', 'التوبة', 'الدعاء', 'الذكر', 'الاول', 'الأول', 'الثاني', 'الثالث', 'الرابع',
  'الخامس', 'السادس', 'السابع', 'الثامن', 'التاسع', 'العاشر', 'واحد', 'اثنين', 'ثلاثة', 'اربعة',
  'خمسة', 'ستة', 'سبعة', 'ثمانية', 'تسعة', 'عشرة', 'بحث', 'دراسة', 'منهج', 'مفهوم', 'نظرية',
  'تحليل', 'تطبيق', 'مقارنة', 'اهمية', 'أهمية', 'هدف', 'اهداف', 'أهداف', 'مشكلة', 'حل', 'طريقة',
]);

const COMMON_DIRECTION_WORDS = new Set([
  'في', 'من', 'على', 'إلى', 'الى', 'عن', 'أن', 'إن', 'ان', 'هذا', 'هذه', 'التي', 'الذي',
  'الله', 'قال', 'باب', 'فصل', 'كتاب', 'وهو', 'وهي', 'كما', 'بين', 'عند', 'قبل', 'بعد',
  'كان', 'تكون', 'يكون', 'ذلك', 'تلك', 'وقد', 'فإن', 'فان', 'لأن', 'لان', 'عليه', 'عليها',
  'منه', 'منها', 'إليه', 'فيه', 'فيها', 'الكتاب', 'المسألة', 'الشريعة', 'الفقه', 'العلم',
  'الحكم', 'الدليل', 'الأصل', 'القول', 'الشيخ', 'الإمام', 'المذهب', 'المنهاج', 'الشرح',
  'فهرس', 'الفهرس', 'الموضوعات', 'المحتويات', 'مقاصد', 'الشرائع',
]);

const COMMON_REVERSED_WORDS = new Set(
  Array.from(COMMON_DIRECTION_WORDS).map((w) => Array.from(w).reverse().join(''))
);

export function toWesternDigits(input: string): string {
  return input
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
}

function stripDiacriticsSimple(s: string): string {
  return s.replace(/[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED\u0640]/g, '');
}

function normalizeForLexicon(word: string): string {
  return stripDiacriticsSimple(normalizeArabicPresentationForms(word))
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي');
}

function isKnownArabicWord(rawWord: string): boolean {
  const clean = stripDiacriticsSimple(rawWord);
  if (KNOWN_ARABIC_WORDS.has(clean)) return true;
  const norm = normalizeForLexicon(rawWord);
  if (KNOWN_ARABIC_WORDS.has(norm)) return true;

  // Strip common proclitics (و، ف، ب، ك، ل) and check again
  if (clean.length >= 4 && /^[وفبكل]/.test(clean)) {
    const rest = clean.slice(1);
    const restNorm = norm.slice(1);
    if (KNOWN_ARABIC_WORDS.has(rest) || KNOWN_ARABIC_WORDS.has(restNorm)) return true;
    // Strip "وال" / "فال" / "بال" / "كال" / "لل"
    if (rest.startsWith('ال') && rest.length >= 4) {
      const bare = rest.slice(2);
      const bareNorm = restNorm.slice(2);
      if (KNOWN_ARABIC_WORDS.has(bare) || KNOWN_ARABIC_WORDS.has(bareNorm)) return true;
    }
  }
  if (clean.startsWith('ال') && clean.length >= 4) {
    const bare = clean.slice(2);
    const bareNorm = norm.slice(2);
    if (KNOWN_ARABIC_WORDS.has(bare) || KNOWN_ARABIC_WORDS.has(bareNorm)) return true;
  }
  // Strip common pronominal suffixes (ه، ها، هم، كم، نا، ون، ين، ات)
  const suffixStripped = clean.replace(/(?:هما|هم|هن|كم|نا|ها|ون|ين|ات|ه)$/, '');
  if (suffixStripped.length >= 3 && suffixStripped !== clean) {
    const sNorm = normalizeForLexicon(suffixStripped);
    if (KNOWN_ARABIC_WORDS.has(suffixStripped) || KNOWN_ARABIC_WORDS.has(sNorm)) return true;
    if (suffixStripped.startsWith('ال') && suffixStripped.length >= 5) {
      const sBare = suffixStripped.slice(2);
      if (KNOWN_ARABIC_WORDS.has(sBare) || KNOWN_ARABIC_WORDS.has(normalizeForLexicon(sBare))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Normalizes Arabic Presentation Forms (FB50-FDFF, FE70-FEFF) to standard logical Arabic
 * characters while preserving regular punctuation, digits, and line breaks.
 */
export function normalizeArabicPresentationForms(text: string): string {
  if (!text) return '';
  return text
    .replace(/[\uFB50-\uFDFF\uFE70-\uFEFF]+/g, (seq) => seq.normalize('NFKC'))
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '');
}

/**
 * Reverses an Arabic visual-order string into logical reading order while keeping
 * embedded LTR runs (Latin words & Western/Arabic-Indic numbers) readable left-to-right.
 */
export function reverseVisualArabicLine(line: string): string {
  const clusters: string[] = [];
  for (const ch of Array.from(line)) {
    if (DIACRITIC_ONLY_RE.test(ch) && clusters.length > 0) {
      clusters[clusters.length - 1] += ch;
    } else {
      clusters.push(ch);
    }
  }
  const mirrored = clusters
    .reverse()
    .map((c) => {
      if (c === '(') return ')';
      if (c === ')') return '(';
      if (c === '[') return ']';
      if (c === ']') return '[';
      if (c === '{') return '}';
      if (c === '}') return '{';
      if (c === '«') return '»';
      if (c === '»') return '«';
      return c;
    })
    .join('');

  return mirrored.replace(/[A-Za-z0-9\u0660-\u0669]+(?:[.,:/_-][A-Za-z0-9\u0660-\u0669]+)*/g, (run) =>
    Array.from(run).reverse().join('')
  );
}

/**
 * Scores a chunk of Arabic text to determine whether it is in normal logical order (> 0)
 * or visually reversed (< 0).
 */
export function scoreArabicDirection(text: string): number {
  const normalized = normalizeArabicPresentationForms(text);
  const rawWords = normalized
    .split(/[\s،.؟؛:()\[\]«»"'\-—/\\]+/)
    .filter((w) => ARABIC_CHAR_RE.test(w));
  if (rawWords.length === 0) return 0;

  let normalScore = 0;
  let reversedScore = 0;

  for (const rawWord of rawWords) {
    const hasTanweenFathAtEnd = /لً[اأإ]?$|لًا$/.test(rawWord);
    const w = stripDiacriticsSimple(rawWord);
    if (w.length < 2) continue;

    if (w.startsWith('ة') && w.length >= 2) reversedScore += 4;
    if (w.endsWith('ة') && w.length >= 2) normalScore += 2;
    if (w.startsWith('ى') && w.length >= 2) reversedScore += 3;
    if (w.endsWith('ى') && w.length >= 3) normalScore += 1.5;

    if (w.startsWith('ال') && w.length >= 4) {
      normalScore += isKnownArabicWord(w) ? 2.5 : 0.5;
    }
    if (w.endsWith('لا') && w.length >= 4 && !hasTanweenFathAtEnd) {
      const rev = Array.from(w).reverse().join('');
      if (COMMON_DIRECTION_WORDS.has(rev) || isKnownArabicWord(rev)) {
        reversedScore += 3.5;
      }
    }

    if (COMMON_DIRECTION_WORDS.has(w)) normalScore += 3;
    if (COMMON_REVERSED_WORDS.has(w)) reversedScore += 3;
  }

  return normalScore - reversedScore;
}

/**
 * Reconstructs clean, properly ordered lines from pdfjs-dist TextContent items
 * using actual X/Y page geometry so Arabic words are NEVER split into spaced letters
 * and RTL visual lines are assembled right-to-left.
 */
export function reconstructArabicPdfPage(items: PositionedPdfItem[]): string {
  const valid = items.filter((it) => it.str && it.str.length > 0);
  if (valid.length === 0) return '';

  interface LineBucket {
    y: number;
    avgHeight: number;
    items: PositionedPdfItem[];
  }
  const lines: LineBucket[] = [];

  for (const item of valid) {
    const h = Math.max(6, Math.abs(item.height || 10));
    const tolerance = Math.max(3, h * 0.48);
    let target = lines.find((l) => Math.abs(l.y - item.y) <= tolerance);
    if (!target) {
      target = { y: item.y, avgHeight: h, items: [] };
      lines.push(target);
    }
    target.items.push(item);
  }

  lines.sort((a, b) => b.y - a.y);

  const builtLines: string[] = [];

  for (const line of lines) {
    const rawCombined = line.items.map((i) => i.str).join('');
    const arabicMatches = rawCombined.match(ARABIC_CHAR_GLOBAL_RE)?.length ?? 0;
    const isArabicLine =
      arabicMatches >= 2 || (arabicMatches >= 1 && arabicMatches >= rawCombined.trim().length * 0.3);

    const sortedRtl = [...line.items].sort((a, b) => {
      const aRight = a.x + Math.max(0, a.width);
      const bRight = b.x + Math.max(0, b.width);
      if (Math.abs(bRight - aRight) > 0.5) return bRight - aRight;
      return b.x - a.x;
    });

    const sortedLtr = [...line.items].sort((a, b) => a.x - b.x);

    const joinLineItems = (ordered: PositionedPdfItem[], rtl: boolean): string => {
      let out = '';
      let prev: PositionedPdfItem | null = null;
      for (const cur of ordered) {
        const curText = cur.str;
        if (!curText) continue;

        if (prev) {
          const prevClean = prev.str;
          const curTrimmedStart = curText.startsWith(' ');
          const prevTrimmedEnd = prevClean.endsWith(' ');
          const isDiacritic = DIACRITIC_ONLY_RE.test(curText.trim());
          const prevIsDetachedAl = /(?:^|\s)[وبفك]?ال$/.test(normalizeArabicPresentationForms(prevClean));

          const gap = rtl
            ? prev.x - (cur.x + Math.max(0, cur.width))
            : cur.x - (prev.x + Math.max(0, prev.width));
          const charWidth = Math.max(
            2.4,
            cur.width > 0 && curText.length > 0 ? cur.width / curText.length : line.avgHeight * 0.44
          );

          // Avoid splitting "ال" from its noun on minor kerning jitter; insert space only on real word gap
          const spaceThreshold = prevIsDetachedAl ? charWidth * 0.72 : charWidth * 0.42;
          if (!isDiacritic && !curTrimmedStart && !prevTrimmedEnd && gap > spaceThreshold) {
            out += ' ';
          }
        }
        out += curText;
        prev = cur;
      }
      return out.replace(/[ \t]{2,}/g, ' ').trim();
    };

    if (!isArabicLine) {
      const ltrLine = normalizeArabicPresentationForms(joinLineItems(sortedLtr, false));
      if (ltrLine) builtLines.push(ltrLine);
      continue;
    }

    const hasPresentationForms = PRESENTATION_FORM_RE.test(rawCombined);
    const rtlCandidate = normalizeArabicPresentationForms(joinLineItems(sortedRtl, true));
    const rtlReversed = reverseVisualArabicLine(rtlCandidate);
    const streamCandidate = normalizeArabicPresentationForms(
      line.items
        .map((i) => i.str)
        .join('')
        .replace(/[ \t]{2,}/g, ' ')
        .trim()
    );
    const streamReversed = reverseVisualArabicLine(streamCandidate);

    const rtlScore = scoreArabicDirection(rtlCandidate);
    const streamScore = scoreArabicDirection(streamCandidate);
    const originalLooksReversed = Math.max(rtlScore, streamScore) < 0;

    const candidates = hasPresentationForms
      ? [
          { text: rtlCandidate, score: rtlScore },
          { text: rtlReversed, score: scoreArabicDirection(rtlReversed) },
          { text: streamCandidate, score: streamScore },
          { text: streamReversed, score: scoreArabicDirection(streamReversed) },
        ]
      : originalLooksReversed
        ? [
            { text: rtlCandidate, score: rtlScore + 2.5 },
            { text: streamCandidate, score: streamScore + 2.0 },
            { text: rtlReversed, score: scoreArabicDirection(rtlReversed) },
            { text: streamReversed, score: scoreArabicDirection(streamReversed) },
          ]
        : [
            // Never flip a logical non-Presentation-Form Arabic line whose own direction score is >= 0
            { text: rtlCandidate, score: rtlScore + 0.5 },
            { text: streamCandidate, score: streamScore },
          ];

    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0]?.text ?? rtlCandidate;
    if (best) builtLines.push(best);
  }

  let pageText = builtLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();

  if (scoreArabicDirection(pageText) < -4) {
    const flipped = pageText
      .split('\n')
      .map((l) => (ARABIC_CHAR_RE.test(l) ? reverseVisualArabicLine(l) : l))
      .join('\n');
    if (scoreArabicDirection(flipped) > scoreArabicDirection(pageText)) {
      pageText = flipped;
    }
  }

  return pageText;
}

/**
 * Classifies a page as Table of Contents ('toc') vs body content ('content')
 * by detecting leader dots, TOC headers, lines ending with page numbers,
 * and sequential/monotonic page numbering.
 */
export function classifyPageKind(
  text: string,
  pdfPageIndex: number | null,
  totalPages: number | null = null
): PageKindClassification {
  const normalized = toWesternDigits(normalizeArabicPresentationForms(text));
  const rawLines = normalized
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (rawLines.length === 0) {
    return { kind: 'content', confidence: 0, reasons: [], parsedTocEntries: [] };
  }

  const tocHeaderRe =
    /(?:^|\s)(?:فهرس(?:\s+(?:الموضوعات|المحتويات|الكتاب|الأبواب|الفصول|المسائل|الآيات|الأحاديث))?|الفهرس(?:\s+العام)?|المحتويات|جدول\s+المحتويات|محتويات\s+الكتاب|كشاف\s+الموضوعات|table\s+of\s+contents|contents)(?:\s|$|:)/i;
  const topLines = rawLines.slice(0, 4);
  const hasTocHeader = topLines.some((l) => l.length <= 70 && tocHeaderRe.test(l));

  const leaderDotRe = /(?:\.{3,}|…{2,}|(?:\.\s+){3,}|-{4,}|_{4,}|ـ{5,})/;
  const lineWithTrailingNumRe = /^(.{3,115}?)(?:\s*(?:\.{2,}|…+|-{2,}|_{2,}|ـ{3,})\s*|\s+(?:ص\.?\s*)?)(\d{1,4})$/;
  const lineWithLeadingNumRe = /^(\d{1,4})(?:\s*(?:\.{2,}|…+|-{2,}|_{2,}|ـ{3,})\s*|\s+)(.{3,115})$/;

  let leaderDotLines = 0;
  let numberedEntryLines = 0;
  const extractedPageNums: number[] = [];
  const parsedTocEntries: ParsedTocEntry[] = [];

  // Also check single-line flattened TOCs (common in older extractions where newlines were collapsed)
  const flattenedDotMatches = normalized.match(/(?:\.{3,}|…{2,}|(?:\.\s+){3,})\s*\d{1,4}/g) ?? [];

  for (const line of rawLines) {
    if (leaderDotRe.test(line)) {
      leaderDotLines += 1;
    }

    let titleCandidate: string | null = null;
    let numCandidate: number | null = null;

    const trail = lineWithTrailingNumRe.exec(line);
    if (trail) {
      titleCandidate = trail[1];
      numCandidate = Number(trail[2]);
    } else {
      const lead = lineWithLeadingNumRe.exec(line);
      // Avoid confusing numbered list items ("1- المسألة الأولى") with TOC entries unless leader dots exist
      if (lead && (leaderDotRe.test(line) || hasTocHeader)) {
        numCandidate = Number(lead[1]);
        titleCandidate = lead[2];
      }
    }

    if (
      titleCandidate &&
      numCandidate !== null &&
      numCandidate >= 1 &&
      numCandidate <= Math.max(9999, (totalPages ?? 9999) + 500)
    ) {
      const cleanTitle = titleCandidate
        .replace(/(?:\.{2,}|…+|-{2,}|_{2,}|ـ{3,})/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (cleanTitle.length >= 3 && !/^\d+$/.test(cleanTitle)) {
        numberedEntryLines += 1;
        extractedPageNums.push(numCandidate);
        const headingLevel = /^(كتاب|الباب|القسم|المجلد|الجزء|Chapter|Part)\b/i.test(cleanTitle)
          ? 1
          : /^(فصل|الفصل|المبحث|المطلب|Section)\b/i.test(cleanTitle)
            ? 2
            : 3;
        parsedTocEntries.push({
          headingLevel,
          title: cleanTitle.slice(0, 220),
          pageNumberStart: numCandidate,
          pdfPageIndex,
        });
      }
    }
  }

  // Also handle column-separated OCR TOC pages (e.g. "فهرس الموضوعات" + heading lines + standalone ascending page numbers)
  const maxPageNum = Math.max(9999, (totalPages ?? 9999) + 500);
  const standaloneNums: number[] = [];
  const standaloneHeadingCandidates: string[] = [];
  for (const line of rawLines) {
    if (/^\d{1,4}$/.test(line)) {
      const n = Number(line);
      if (n >= 1 && n <= maxPageNum) standaloneNums.push(n);
    } else if (!tocHeaderRe.test(line) && line.length >= 4 && line.length <= 120 && !/[.؟!]$/.test(line)) {
      standaloneHeadingCandidates.push(line);
    }
  }
  let standaloneNonDec = 0;
  for (let i = 1; i < standaloneNums.length; i++) {
    const diff = standaloneNums[i] - standaloneNums[i - 1];
    if (diff >= 0 && diff <= 120) standaloneNonDec += 1;
  }
  const hasColumnSeparatedToc =
    hasTocHeader &&
    standaloneNums.length >= 4 &&
    standaloneHeadingCandidates.length >= 3 &&
    standaloneNonDec / Math.max(1, standaloneNums.length - 1) >= 0.7;

  if (hasColumnSeparatedToc && parsedTocEntries.length === 0) {
    const count = Math.min(standaloneHeadingCandidates.length, standaloneNums.length);
    for (let i = 0; i < count; i++) {
      const cleanTitle = standaloneHeadingCandidates[i];
      const headingLevel = /^(كتاب|الباب|القسم|المجلد|الجزء|Chapter|Part)\b/i.test(cleanTitle)
        ? 1
        : /^(فصل|الفصل|المبحث|المطلب|Section)\b/i.test(cleanTitle)
          ? 2
          : 3;
      parsedTocEntries.push({
        headingLevel,
        title: cleanTitle.slice(0, 220),
        pageNumberStart: standaloneNums[i],
        pdfPageIndex,
      });
    }
  }

  // Check monotonic / sequential page numbers (classic TOC signature)
  let nonDecreasingPairs = 0;
  let totalPairs = 0;
  for (let i = 1; i < extractedPageNums.length; i++) {
    const diff = extractedPageNums[i] - extractedPageNums[i - 1];
    totalPairs += 1;
    if (diff >= 0 && diff <= 120) {
      nonDecreasingPairs += 1;
    }
  }
  const monotonicRatio = totalPairs > 0 ? nonDecreasingPairs / totalPairs : 0;
  const isMonotonic = extractedPageNums.length >= 4 && monotonicRatio >= 0.65;

  const meaningfulLines = Math.max(1, rawLines.filter((l) => l.length >= 4).length);
  const numberedLineRatio = numberedEntryLines / meaningfulLines;

  const reasons: string[] = [];
  let score = 0;

  if (hasTocHeader) {
    score += 0.4;
    reasons.push('toc_header');
  }
  if (hasColumnSeparatedToc) {
    score += 0.5;
    reasons.push('column_separated_sequential_numbers');
  }
  if (leaderDotLines >= 3 || flattenedDotMatches.length >= 3) {
    score += 0.55;
    reasons.push('leader_dots');
  } else if (leaderDotLines >= 2) {
    score += 0.3;
    reasons.push('leader_dots');
  }
  if (isMonotonic) {
    score += 0.45;
    reasons.push('sequential_page_numbers');
  }
  if (numberedEntryLines >= 5 && numberedLineRatio >= 0.45) {
    score += 0.35;
    reasons.push('high_numbered_line_ratio');
  } else if (numberedEntryLines >= 3 && numberedLineRatio >= 0.5) {
    score += 0.25;
    reasons.push('numbered_entries');
  }

  const isToc =
    leaderDotLines >= 3 ||
    flattenedDotMatches.length >= 3 ||
    hasColumnSeparatedToc ||
    (hasTocHeader && numberedEntryLines >= 3) ||
    (isMonotonic && numberedLineRatio >= 0.4) ||
    (numberedEntryLines >= 6 && numberedLineRatio >= 0.55) ||
    score >= 0.7;

  return {
    kind: isToc ? 'toc' : 'content',
    confidence: Math.min(1, Number(score.toFixed(2))),
    reasons,
    parsedTocEntries: isToc ? parsedTocEntries.slice(0, 80) : [],
  };
}

export function isTocLikeChunkText(text: string): boolean {
  return classifyPageKind(text, null, null).kind === 'toc';
}

/**
 * Strictly extracts a printed page number from the top or bottom margin lines
 * of a page ONLY. Returns `null` when no genuine printed page number is detected —
 * NEVER falls back to the PDF file page index.
 */
export function extractPrintedPageNumber(
  pageText: string,
  totalPages: number | null = null
): number | null {
  if (!pageText || !pageText.trim()) return null;
  const normalized = toWesternDigits(normalizeArabicPresentationForms(pageText));
  const lines = normalized
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;

  const marginLines =
    lines.length <= 4 ? lines : [...lines.slice(0, 2), ...lines.slice(-2)];

  const standalonePageRe =
    /^[\s\-–—()\[\]«»*·•]*(?:ص(?:فحة)?\.?\s*)?(\d{1,4})[\s\-–—()\[\]«»*·•]*$/;
  const edgeHeaderNumRe =
    /^(?:(\d{1,4})\s{2,}.{3,70}|.{3,70}\s{2,}(\d{1,4}))$/;
  const yearHintRe = /(?:هـ|هجر|ميلاد|سنة|طبعة|ط\s*\d|م\s*$|\b19\d{2}\b|\b20\d{2}\b)/;

  const maxReasonablePage = totalPages ? Math.max(totalPages + 400, totalPages * 3) : 9999;

  // Prefer bottom margin first (most Arabic books print page numbers at bottom center), then top margin
  const orderedMargins = [...marginLines.slice(-2).reverse(), ...marginLines.slice(0, 2)];

  for (const line of orderedMargins) {
    if (yearHintRe.test(line)) continue;
    const standalone = standalonePageRe.exec(line);
    if (standalone) {
      const n = Number(standalone[1]);
      if (n >= 1 && n <= maxReasonablePage) {
        // Avoid misreading standalone Hijri/Gregorian year on a title page
        if (totalPages && totalPages < 500 && ((n >= 1350 && n <= 1499) || (n >= 1900 && n <= 2099))) {
          continue;
        }
        return n;
      }
    }
    const edge = edgeHeaderNumRe.exec(line);
    if (edge) {
      const n = Number(edge[1] || edge[2]);
      if (n >= 1 && n <= maxReasonablePage) {
        if (totalPages && totalPages < 500 && ((n >= 1350 && n <= 1499) || (n >= 1900 && n <= 2099))) {
          continue;
        }
        return n;
      }
    }
  }

  return null;
}

/**
 * Comprehensive Arabic text quality analyzer (0..100).
 * Detects:
 * - Detached "ال " definite articles ("ال حمد", "ال فقه")
 * - Extra / repeated letters ("ااال", "الحمددد", "فيي", "منن", "الال")
 * - Glued words without spaces ("بابالطهارةوالمياه", "المدرسةالعلمية")
 * - Fragmented single-letter runs ("ا ل م ن ه ا ج")
 * - Low ratio of recognized Arabic words
 * - Corrupted font ToUnicode CMap (PUA, replacement glyphs, Latin-1 mojibake)
 * - Reversed Arabic reading direction
 * - TOC-like lines embedded in body chunks
 */
export function scoreArabicTextQuality(
  text: string,
  filename = ''
): ArabicTextQualityResult {
  const normalized = normalizeArabicPresentationForms(text || '');
  const compact = normalized.replace(/\s+/g, '');

  if (compact.length < 30) {
    return {
      score: 15,
      isWeak: true,
      flags: ['too_short'],
      metrics: {
        arabicWordCount: 0,
        knownArabicWordRatio: 0,
        detachedAlCount: 0,
        repeatedCharCount: 0,
        gluedWordCount: 0,
        fragmentedLetterRuns: 0,
        badEncodingRatio: 0,
        directionScore: 0,
      },
    };
  }

  const flags = new Set<ChunkQualityFlag>();
  let score = 100;

  // 1) Corrupted font encoding / mojibake checks
  const totalChars = compact.length;
  const puaCount = (compact.match(/[\uE000-\uF8FF]/g) ?? []).length;
  const replCount = (compact.match(/\uFFFD/g) ?? []).length;
  const controlCount = (compact.match(/[\u0000-\u0008\u000E-\u001F\u007F-\u009F]/g) ?? []).length;
  const latinMojibakeCount = (compact.match(/[\u00A1-\u00FF]/g) ?? []).length;
  const arabicChars = (compact.match(/[\u0600-\u06FF]/g) ?? []).length;
  const asciiAlpha = (compact.match(/[A-Za-z]/g) ?? []).length;

  const badEncodingRatio = (puaCount + replCount + controlCount) / totalChars;
  const latinMojibakeRatio = latinMojibakeCount / totalChars;
  const meaningfulRatio = (arabicChars + asciiAlpha) / totalChars;
  const filenameIsArabic = ARABIC_CHAR_RE.test(filename);

  if (
    badEncodingRatio > 0.05 ||
    (latinMojibakeRatio > 0.14 && arabicChars / totalChars < 0.2) ||
    (meaningfulRatio < 0.28 && totalChars > 60) ||
    (filenameIsArabic && arabicChars < 10 && latinMojibakeCount > 10)
  ) {
    flags.add('corrupted_encoding');
    score -= 60;
  }

  // Extract pure Arabic words (diacritics stripped for structural analysis)
  const stripped = stripDiacriticsSimple(normalized);
  const rawTokens = stripped
    .split(/[\s،.؟؛:()\[\]«»"'\-—/\\|!@#$%^&*+=~`<>]+/)
    .filter(Boolean);
  const arabicWords = rawTokens.filter((w) => ARABIC_LETTER_ONLY_RE.test(w));
  const arabicWordCount = arabicWords.length;

  let detachedAlCount = 0;
  let repeatedCharCount = 0;
  let gluedWordCount = 0;
  let fragmentedLetterRuns = 0;
  let knownCount = 0;
  const directionScore = arabicWordCount >= 4 ? scoreArabicDirection(normalized) : 0;

  // If this is primarily an Arabic document/chunk, run Arabic linguistic integrity checks
  if (arabicChars >= 15 || filenameIsArabic) {
    // 2) Detached definite article "ال " (excludes "آل " which uses Alef Madda)
    const detachedMatches = stripped.match(/(?:^|[\s،؛:()«»])(?:[وبفك]?ال)(?=\s+[\u0621-\u064A]{2,})/g) ?? [];
    detachedAlCount = detachedMatches.length;
    if (detachedAlCount >= 1) {
      const detachedRate = detachedAlCount / Math.max(1, arabicWordCount);
      if (detachedAlCount >= 2 || detachedRate >= 0.04) {
        flags.add('detached_al');
        score -= Math.min(42, detachedAlCount * 11 + Math.round(detachedRate * 120));
      } else {
        score -= 6;
      }
    }

    // 3) Repeated / extra characters (3+ identical Arabic letters, double Alef "اا", doubled "الال", double ة/ى/ء)
    for (const w of arabicWords) {
      if (
        /([\u0621-\u064A])\1{2,}/.test(w) ||
        /اا/.test(w) ||
        /^الال/.test(w) ||
        /ةة|ىى|ءء|فيي$|منن$|علىى$|اليي$|اللله/.test(w)
      ) {
        repeatedCharCount += 1;
      }
    }
    if (repeatedCharCount >= 1) {
      const repRate = repeatedCharCount / Math.max(1, arabicWordCount);
      if (repeatedCharCount >= 2 || repRate >= 0.04) {
        flags.add('repeated_chars');
        score -= Math.min(42, repeatedCharCount * 12 + Math.round(repRate * 110));
      } else {
        score -= 7;
      }
    }

    // 4) Glued words (overlong words >= 14 letters, OR impossible internal ة / ى / ء before another Arabic letter)
    for (const w of arabicWords) {
      const hasImpossibleInternalBreak =
        /[ةى][\u0621-\u064A]/.test(w) || // Taa Marbuta or Alef Maksura NEVER occurs mid-word in Arabic!
        (w.length >= 14) ||
        (w.length >= 11 && /(?:فيال|منال|علىال|الىال|عنال|قالال|بابال|فصلال)/.test(w));
      if (hasImpossibleInternalBreak) {
        gluedWordCount += 1;
      }
    }
    if (gluedWordCount >= 1) {
      const gluedRate = gluedWordCount / Math.max(1, arabicWordCount);
      if (gluedWordCount >= 2 || gluedRate >= 0.04) {
        flags.add('glued_words');
        score -= Math.min(38, gluedWordCount * 10 + Math.round(gluedRate * 110));
      } else {
        score -= 6;
      }
    }

    // 5) Fragmented single-letter runs ("ا ل م ن ه ا ج" or "م ك ت ب ة")
    const fragMatches = stripped.match(/(?:^|\s)[\u0621-\u064A](?:\s+[\u0621-\u064A]){2,}(?=\s|$)/g) ?? [];
    fragmentedLetterRuns = fragMatches.length;
    if (fragmentedLetterRuns >= 1) {
      flags.add('fragmented_letters');
      score -= Math.min(48, fragmentedLetterRuns * 18);
    }

    // 6) Recognized Arabic word ratio
    for (const w of arabicWords) {
      if (isKnownArabicWord(w)) {
        knownCount += 1;
      }
    }
    const knownRatio = arabicWordCount > 0 ? knownCount / arabicWordCount : 0;
    if (arabicWordCount >= 12) {
      if (knownRatio < 0.1) {
        flags.add('low_known_words');
        score -= 36;
      } else if (knownRatio < 0.16) {
        flags.add('low_known_words');
        score -= 22;
      } else if (knownRatio < 0.22 && flags.size > 0) {
        flags.add('low_known_words');
        score -= 12;
      }
    }

    // 7) Reversed visual Arabic direction
    if (directionScore < -3) {
      flags.add('reversed_direction');
      score -= 38;
    }

    // 8) TOC-like content leaked into chunk
    if (isTocLikeChunkText(normalized)) {
      flags.add('toc_like_content');
      score -= 26;
    }
  }

  const finalScore = Math.max(0, Math.min(100, Math.round(score)));
  const knownArabicWordRatio =
    arabicWordCount > 0 ? Number((knownCount / arabicWordCount).toFixed(3)) : 0;

  return {
    score: finalScore,
    isWeak: finalScore < WEAK_QUALITY_THRESHOLD,
    flags: Array.from(flags),
    metrics: {
      arabicWordCount,
      knownArabicWordRatio,
      detachedAlCount,
      repeatedCharCount,
      gluedWordCount,
      fragmentedLetterRuns,
      badEncodingRatio: Number(badEncodingRatio.toFixed(3)),
      directionScore: Number(directionScore.toFixed(1)),
    },
  };
}

/**
 * Legacy-compatible wrapper returning whether text is readable or needs OCR.
 */
export function assessExtractedTextQuality(
  text: string,
  filename = ''
): { readable: boolean; score: number; flags: ChunkQualityFlag[]; reason?: 'empty' | 'corrupted_font_encoding' | 'weak_arabic_text' } {
  const result = scoreArabicTextQuality(text, filename);
  if (result.flags.includes('too_short')) {
    return { readable: false, score: result.score, flags: result.flags, reason: 'empty' };
  }
  if (result.flags.includes('corrupted_encoding')) {
    return { readable: false, score: result.score, flags: result.flags, reason: 'corrupted_font_encoding' };
  }
  if (result.isWeak) {
    return { readable: false, score: result.score, flags: result.flags, reason: 'weak_arabic_text' };
  }
  return { readable: true, score: result.score, flags: result.flags };
}

/**
 * Evaluates source-level approval readiness (Review Gate).
 * Blocks report approval when low-quality chunks exist or TOC ratio is excessive,
 * returning explicit Arabic and English reasons.
 */
export function evaluateSourceReviewGate(input: {
  chunks: Array<{
    originalText: string;
    qualityScore?: number | null;
    qualityFlags?: ChunkQualityFlag[] | null;
    extractionMethod?: ChunkExtractionMethod | null;
  }>;
  extractionMeta?: SourceExtractionMeta | null;
  totalPages?: number | null;
}): SourceReviewGate {
  const chunks = input.chunks ?? [];
  const meta = input.extractionMeta ?? {};
  const tocPagesCount = Math.max(0, meta.tocPagesCount ?? 0);
  const ocrPagesCount = Math.max(0, meta.ocrPagesCount ?? 0);

  let sumScore = 0;
  let minScore = 100;
  let lowQualityChunksCount = 0;
  let tocLikeChunksCount = 0;
  const flagCounts = new Map<ChunkQualityFlag, number>();

  for (const ch of chunks) {
    const computed =
      typeof ch.qualityScore === 'number' && Array.isArray(ch.qualityFlags)
        ? { score: ch.qualityScore, flags: ch.qualityFlags }
        : scoreArabicTextQuality(ch.originalText);

    const isTocChunk =
      computed.flags.includes('toc_like_content') || isTocLikeChunkText(ch.originalText);
    if (isTocChunk) {
      tocLikeChunksCount += 1;
    }

    sumScore += computed.score;
    if (computed.score < minScore) minScore = computed.score;
    if (computed.score < WEAK_QUALITY_THRESHOLD) {
      lowQualityChunksCount += 1;
    }
    for (const f of computed.flags) {
      flagCounts.set(f, (flagCounts.get(f) ?? 0) + 1);
    }
  }

  const avgQualityScore = chunks.length > 0 ? Math.round(sumScore / chunks.length) : 0;
  if (chunks.length === 0) minScore = 0;

  const contentPagesEst = Math.max(meta.contentPagesCount ?? 0, chunks.length);
  const totalPagesConsidered = Math.max(
    meta.totalExtractedPages ?? 0,
    input.totalPages ?? 0,
    tocPagesCount + contentPagesEst
  );

  const pageLevelTocRatio =
    totalPagesConsidered > 0 ? tocPagesCount / totalPagesConsidered : 0;
  const chunkLevelTocRatio =
    chunks.length > 0 ? tocLikeChunksCount / chunks.length : 0;
  const tocRatio = Number(Math.max(pageLevelTocRatio, chunkLevelTocRatio).toFixed(3));

  const topFlags = Array.from(flagCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([flag]) => flag);

  const blockReasonsAr: string[] = [];
  const blockReasonsEn: string[] = [];

  if (chunks.length === 0) {
    blockReasonsAr.push('لا توجد مقاطع محتوى صالحة للاعتماد (جميع الصفحات فارغة أو صُنّفت كفهرس).');
    blockReasonsEn.push('No valid content chunks available for approval (pages are empty or classified as TOC).');
  }

  if (lowQualityChunksCount > 0) {
    const defectSummaryAr = topFlags.map((f) => QUALITY_FLAG_LABELS.ar[f]).join('، ');
    const defectSummaryEn = topFlags.map((f) => QUALITY_FLAG_LABELS.en[f]).join(', ');
    blockReasonsAr.push(
      `يوجد ${lowQualityChunksCount} مقطع بجودة نص ضعيفة (أقل من ${WEAK_QUALITY_THRESHOLD}%)` +
        (defectSummaryAr ? ` بسبب: ${defectSummaryAr}` : '') +
        ' — يلزم إعادة الاستخراج عبر OCR على صور الصفحات قبل الاعتماد.'
    );
    blockReasonsEn.push(
      `${lowQualityChunksCount} chunk(s) have weak text quality (below ${WEAK_QUALITY_THRESHOLD}%)` +
        (defectSummaryEn ? ` due to: ${defectSummaryEn}` : '') +
        ' — re-extract via page-image OCR before approval.'
    );
  }

  if (chunks.length > 0 && avgQualityScore < MIN_AVG_QUALITY_FOR_APPROVAL) {
    blockReasonsAr.push(
      `متوسط جودة النص المستخرج منخفض (${avgQualityScore}%، والحد الأدنى للاعتماد ${MIN_AVG_QUALITY_FOR_APPROVAL}%).`
    );
    blockReasonsEn.push(
      `Average extracted text quality is too low (${avgQualityScore}%, minimum required is ${MIN_AVG_QUALITY_FOR_APPROVAL}%).`
    );
  }

  if (tocLikeChunksCount > 0) {
    blockReasonsAr.push(
      `يوجد ${tocLikeChunksCount} مقطع من صفحات الفهرس مُدرج بالخطأ داخل المحتوى؛ يجب استبعاد صفحات الفهرس من المقاطع.`
    );
    blockReasonsEn.push(
      `${tocLikeChunksCount} table-of-contents chunk(s) leaked into body content; TOC pages must be excluded.`
    );
  }

  if (tocRatio >= MAX_TOC_RATIO_FOR_APPROVAL && (tocPagesCount >= 2 || tocLikeChunksCount >= 1)) {
    const pct = Math.round(tocRatio * 100);
    blockReasonsAr.push(
      `نسبة صفحات الفهرس مرتفعة جدًا (${pct}% من الصفحات، والحد المسموح أقل من ${Math.round(MAX_TOC_RATIO_FOR_APPROVAL * 100)}%) مما يشير إلى نقص المحتوى الفعلي أو خلل في الملف.`
    );
    blockReasonsEn.push(
      `TOC page ratio is too high (${pct}% of pages, threshold is below ${Math.round(MAX_TOC_RATIO_FOR_APPROVAL * 100)}%).`
    );
  }

  return {
    canApprove: blockReasonsAr.length === 0,
    avgQualityScore,
    minQualityScore: minScore,
    lowQualityChunksCount,
    tocLikeChunksCount,
    tocPagesCount,
    totalPagesConsidered,
    tocRatio,
    ocrPagesCount,
    blockReasonsAr,
    blockReasonsEn,
  };
}

/**
 * Compares a PDF's original text layer against OCR-transcribed text word-by-word (LCS diff)
 * and returns a structured list of differences (changed, added, removed) for human review.
 */
export function compareOcrWithPdfTextLayer(
  pdfLayerText: string,
  ocrText: string,
  maxDiffs = 80
): OcrWordDiffItem[] {
  const tokenize = (s: string) =>
    normalizeArabicPresentationForms(s || '')
      .split(/\s+/)
      .map((w) => w.trim())
      .filter(Boolean);

  const a = tokenize(pdfLayerText).slice(0, 260);
  const b = tokenize(ocrText).slice(0, 260);
  const m = a.length;
  const n = b.length;

  // DP LCS table
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const rawOps: Array<{ kind: 'removed' | 'added'; word: string }> = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      rawOps.push({ kind: 'removed', word: a[i++] });
    } else {
      rawOps.push({ kind: 'added', word: b[j++] });
    }
  }
  while (i < m) rawOps.push({ kind: 'removed', word: a[i++] });
  while (j < n) rawOps.push({ kind: 'added', word: b[j++] });

  // Pair adjacent removed+added into 'changed' entries for clean human-readable diff list
  const diffs: OcrWordDiffItem[] = [];
  for (let k = 0; k < rawOps.length && diffs.length < maxDiffs; k++) {
    const cur = rawOps[k];
    const next = rawOps[k + 1];
    if (cur.kind === 'removed' && next?.kind === 'added') {
      diffs.push({ kind: 'changed', pdfWord: cur.word, ocrWord: next.word });
      k++;
    } else if (cur.kind === 'removed') {
      diffs.push({ kind: 'removed', pdfWord: cur.word, ocrWord: null });
    } else {
      diffs.push({ kind: 'added', pdfWord: null, ocrWord: cur.word });
    }
  }
  return diffs;
}
