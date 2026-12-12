import type {
  AcademicLevelType,
  AuditAction,
  IngestionJobStatus,
  IngestionStage,
  Locale,
  RelationType,
  SourceType,
  StanceType,
  UsageCertainty,
} from '../shared/types';

export const SOURCE_TYPE_LABELS: Record<Locale, Record<SourceType, string>> = {
  ar: {
    book: 'كتاب',
    volume: 'مجلد',
    article: 'مقالة وبحث',
    slides: 'عرض تقديمي',
    document: 'مستند ومذكرة',
    image_scan: 'صفحة مصورة',
    audio_lecture: 'محاضرة صوتية',
    video_link: 'رابط مرئي',
    manual_entry: 'إدخال نصي',
  },
  en: {
    book: 'Book',
    volume: 'Volume',
    article: 'Article',
    slides: 'Slides',
    document: 'Document',
    image_scan: 'Image Scan',
    audio_lecture: 'Audio Lecture',
    video_link: 'Video Link',
    manual_entry: 'Manual Text',
  },
};

export const LEVEL_TYPE_LABELS: Record<Locale, Record<AcademicLevelType, string>> = {
  ar: {
    institution: 'برنامج / مؤسسة',
    discipline: 'علم / تخصص',
    branch: 'فرع / مسار',
    year: 'سنة دراسية',
    stage: 'مرحلة',
    course: 'مقرر دراسي',
    unit: 'وحدة / باب',
    topic: 'موضوع فرعي',
  },
  en: {
    institution: 'Program / Institution',
    discipline: 'Discipline',
    branch: 'Branch',
    year: 'Academic Year',
    stage: 'Stage',
    course: 'Course',
    unit: 'Unit',
    topic: 'Subtopic',
  },
};

export const STANCE_LABELS: Record<Locale, Record<StanceType, string>> = {
  ar: {
    definition: 'تعريف وتأصيل',
    agreement: 'اتفاق وتوافق',
    elaboration: 'تفصيل وشرح',
    divergence: 'اختلاف وتباين',
    evidence: 'دليل وشاهد',
    neutral: 'عرض محايد',
  },
  en: {
    definition: 'Definition',
    agreement: 'Agreement',
    elaboration: 'Elaboration',
    divergence: 'Divergence',
    evidence: 'Evidence',
    neutral: 'Neutral',
  },
};

export const RELATION_LABELS: Record<Locale, Record<RelationType, string>> = {
  ar: {
    topic_match: 'تطابق موضوعي',
    concept_similarity: 'تشابه مفهومي',
    related_topic: 'ارتباط معرفي',
    apparent_divergence: 'اختلاف ظاهري',
  },
  en: {
    topic_match: 'Topic Match',
    concept_similarity: 'Concept Similarity',
    related_topic: 'Related Topic',
    apparent_divergence: 'Apparent Divergence',
  },
};

export const JOB_STATUS_LABELS: Record<Locale, Record<IngestionJobStatus, string>> = {
  ar: {
    queued: 'في الانتظار',
    running: 'قيد المعالجة',
    paused_quota: 'متوقف — بلوغ الحصة',
    paused_user: 'متوقف يدويًا',
    paused_privacy: 'متوقف — حماية الخصوصية',
    needs_reconciliation: 'بانتظار المصالحة',
    completed: 'مكتمل',
    failed: 'فشل',
  },
  en: {
    queued: 'Queued',
    running: 'Running',
    paused_quota: 'Paused (Quota)',
    paused_user: 'Paused by User',
    paused_privacy: 'Paused (Privacy)',
    needs_reconciliation: 'Needs Reconciliation',
    completed: 'Completed',
    failed: 'Failed',
  },
};

export const STAGE_LABELS: Record<Locale, Record<IngestionStage, string>> = {
  ar: {
    extract: 'استخراج النص',
    chunk: 'تقطيع وتوثيق المواضع',
    embed: 'تضمين دلالي (768 بُعدًا)',
    analyze: 'تحليل علمي مقترح',
    link_graph: 'ربط الشبكة المعرفية',
    done: 'مكتمل',
  },
  en: {
    extract: 'Extraction',
    chunk: 'Chunking & Locators',
    embed: '768-dim Embedding',
    analyze: 'Scholarly Analysis',
    link_graph: 'Graph Linking',
    done: 'Done',
  },
};

export const CERTAINTY_LABELS: Record<Locale, Record<UsageCertainty, string>> = {
  ar: {
    confirmed_provider: 'مؤكد من المزود',
    confirmed_count_api: 'مؤكد عبر countTokens',
    estimated_local: 'تقدير محلي',
    unknown_timeout: 'انقطاع غير مؤكد',
    provider_rejected_unconfirmed_zero: 'مرفوض 429 (غير مؤكد الصفري)',
    confirmed_zero_unbilled: 'صفري مؤكد قبل الإرسال',
  },
  en: {
    confirmed_provider: 'Confirmed by Provider',
    confirmed_count_api: 'Confirmed via countTokens',
    estimated_local: 'Local Estimate',
    unknown_timeout: 'Timeout (Uncertain)',
    provider_rejected_unconfirmed_zero: 'Rejected 429 (Unconfirmed Zero)',
    confirmed_zero_unbilled: 'Confirmed Zero (Unbilled)',
  },
};

export const AUDIT_ACTION_LABELS: Record<Locale, Record<AuditAction, string>> = {
  ar: {
    create: 'إنشاء',
    update: 'تعديل',
    delete: 'حذف',
    approve_ai: 'اعتماد تحليل AI',
    reject_ai: 'رفض اقتراح AI',
    reconcile_timeout: 'مصالحة انقطاع',
    privacy_block: 'حظر خصوصية',
    export: 'تصدير نسخة احتياطية',
    import: 'استيراد وتهيئة',
  },
  en: {
    create: 'Create',
    update: 'Update',
    delete: 'Delete',
    approve_ai: 'Approve AI',
    reject_ai: 'Reject AI',
    reconcile_timeout: 'Reconcile Timeout',
    privacy_block: 'Privacy Block',
    export: 'Backup Export',
    import: 'Import / Seed',
  },
};

export const UI_TEXT = {
  ar: {
    appName: 'مِرقاة',
    appSubtitle: 'النواة المعرفية والمكتبة العلمية الذكية',
    nav: {
      dashboard: 'لوحة التحكم',
      library: 'المكتبة والمصادر',
      hierarchy: 'الهيكل الأكاديمي',
      search: 'البحث الذكي الهجين',
      knowledge: 'الموضوعات والشبكة',
      queue: 'طابور المعالجة',
      usage: 'استهلاكي وحصتي',
    },
    addSource: 'إضافة مصدر',
    signOut: 'تسجيل الخروج',
    lightMode: 'الوضع الورقي',
    darkMode: 'الوضع الليلي',
  },
  en: {
    appName: 'Mirqah',
    appSubtitle: 'Academic Knowledge Core & Smart Library',
    nav: {
      dashboard: 'Dashboard',
      library: 'Library & Sources',
      hierarchy: 'Academic Tree',
      search: 'Hybrid Search',
      knowledge: 'Topics & Graph',
      queue: 'Ingestion Queue',
      usage: 'Usage & Quotas',
    },
    addSource: 'Add Source',
    signOut: 'Sign Out',
    lightMode: 'Ivory Mode',
    darkMode: 'Charcoal Mode',
  },
} as const;
