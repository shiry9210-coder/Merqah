import type { AcademicLevelType, RelationType, SourceType, StanceType } from '../../shared/types.js';

export interface AcademicTemplateNode {
  key: string;
  parentKey: string | null;
  levelType: AcademicLevelType;
  title: string;
  titleEn: string;
  description: string;
  sortOrder: number;
}

export const STARTER_ACADEMIC_TEMPLATE: AcademicTemplateNode[] = [
  // Root Program 1: Islamic Sciences
  {
    key: 'prog_sharia',
    parentKey: null,
    levelType: 'institution',
    title: 'العلوم الشرعية',
    titleEn: 'Islamic Sciences',
    description: 'برنامج تأصيلي قابل للتعديل يضم العلوم الشرعية واللغوية المساندة.',
    sortOrder: 1,
  },
  {
    key: 'sh_aqidah',
    parentKey: 'prog_sharia',
    levelType: 'discipline',
    title: 'العقيدة وأصول الدين',
    titleEn: 'Creed & Theology',
    description: 'مسائل التوحيد وأصول الاعتقاد والفرق.',
    sortOrder: 1,
  },
  {
    key: 'sh_tafsir',
    parentKey: 'prog_sharia',
    levelType: 'discipline',
    title: 'التفسير وعلوم القرآن',
    titleEn: 'Quranic Exegesis & Sciences',
    description: 'مناهج المفسرين وأصول التفسير وأسباب النزول.',
    sortOrder: 2,
  },
  {
    key: 'sh_hadith',
    parentKey: 'prog_sharia',
    levelType: 'discipline',
    title: 'الحديث وعلومه',
    titleEn: 'Hadith & Its Sciences',
    description: 'مصطلح الحديث، الجرح والتعديل، وشروح السنة.',
    sortOrder: 3,
  },
  {
    key: 'sh_fiqh',
    parentKey: 'prog_sharia',
    levelType: 'discipline',
    title: 'الفقه وأصوله ومقاصده',
    titleEn: 'Jurisprudence, Usul & Maqasid',
    description: 'الأدلة الشرعية، القواعد الفقهية، والمقاصد الكلية.',
    sortOrder: 4,
  },
  {
    key: 'sh_fiqh_usul',
    parentKey: 'sh_fiqh',
    levelType: 'branch',
    title: 'أصول الفقه',
    titleEn: 'Principles of Jurisprudence (Usul al-Fiqh)',
    description: 'طرق الاستنباط، القياس، الاستحسان، والمصلحة المرسلة.',
    sortOrder: 1,
  },
  {
    key: 'sh_fiqh_maqasid',
    parentKey: 'sh_fiqh',
    levelType: 'branch',
    title: 'مقاصد الشريعة',
    titleEn: 'Objectives of Sharia (Maqasid)',
    description: 'الضروريات الخمس والمصالح المعتبرة ومراتبها.',
    sortOrder: 2,
  },
  {
    key: 'sh_lang',
    parentKey: 'prog_sharia',
    levelType: 'discipline',
    title: 'اللغة العربية وعلوم الآلة',
    titleEn: 'Arabic Language & Auxiliary Sciences',
    description: 'النحو والصرف والبلاغة وفقه اللغة.',
    sortOrder: 5,
  },

  // Root Program 2: General Academic Sciences
  {
    key: 'prog_academic',
    parentKey: null,
    levelType: 'institution',
    title: 'العلوم الأكاديمية العامة',
    titleEn: 'General Academic Sciences',
    description: 'مسار بحثي عام للتخصصات الجامعية والمنهجية العلمية.',
    sortOrder: 2,
  },
  {
    key: 'ac_methodology',
    parentKey: 'prog_academic',
    levelType: 'discipline',
    title: 'مناهج البحث ونظرية المعرفة',
    titleEn: 'Research Methodology & Epistemology',
    description: 'الاستقراء، الاستنباط، التحقق النقدي، وبناء الحجة العلمية.',
    sortOrder: 1,
  },
  {
    key: 'ac_cs',
    parentKey: 'prog_academic',
    levelType: 'discipline',
    title: 'علوم الحاسوب وهندسة المعرفة',
    titleEn: 'Computer Science & Knowledge Engineering',
    description: 'استرجاع المعلومات، التمثيل الدلالي، وقواعد البيانات.',
    sortOrder: 2,
  },
  {
    key: 'ac_history',
    parentKey: 'prog_academic',
    levelType: 'discipline',
    title: 'التاريخ والفكر الحضاري',
    titleEn: 'History & Civilizational Thought',
    description: 'تاريخ العلوم وتطور المدارس العلمية عبر العصور.',
    sortOrder: 3,
  },
];

export interface StarterSampleSource {
  key: string;
  title: string;
  author: string;
  publisher: string;
  publicationYear: string;
  sourceType: SourceType;
  volumeNumber: number | null;
  volumeLabel: string | null;
  academicKeys: string[];
  summary: string;
  pages: Array<{
    pageNumber: number;
    chapterTitle: string;
    text: string;
  }>;
}

export const STARTER_SAMPLE_SOURCES: StarterSampleSource[] = [
  {
    key: 'src_muwafaqat',
    title: 'الموافقات في أصول الشريعة — كتاب المقاصد (مختارات دراسية)',
    author: 'أبو إسحاق إبراهيم بن موسى الشاطبي',
    publisher: 'دار ابن عفان (نصوص مرجعية مختصرة)',
    publicationYear: '1997',
    sourceType: 'book',
    volumeNumber: 2,
    volumeLabel: 'المجلد الثاني',
    academicKeys: ['sh_fiqh_maqasid', 'sh_fiqh_usul'],
    summary: 'مختارات تأسيسية في بيان وضع الشريعة لتحقيق مصالح العباد، وترتيب الضروريات والحاجيات والتحسينيات، وأثر الاستقراء المعنوي في إثبات المقاصد الكلية.',
    pages: [
      {
        pageNumber: 17,
        chapterTitle: 'القسم الأول: قصد الشارع في وضع الشريعة ابتداءً',
        text: 'المسألة الأولى: تكاليف الشريعة ترجع إلى حفظ مقاصدها في الخلق، وهذه المقاصد لا تعدو ثلاثة أقسام: أحدها أن تكون ضرورية، والثاني أن تكون حاجية، والثالث أن تكون تحسينية. فأما الضرورية فمعناها أنها لا بد منها في قيام مصالح الدين والدنيا، بحيث إذا فقدت لم تجر مصالح الدنيا على استقامة، بل على فساد وتهارج وفوت حياة. ومجموع الضروريات خمسة وهي: حفظ الدين والنفس والنسل والمال والعقل.',
      },
      {
        pageNumber: 49,
        chapterTitle: 'طرق إثبات المقاصد بالاستقراء المعنوي',
        text: 'أدلة الشريعة إذا استُقرئت تضافرت على معنى واحد كلي، وإن كانت آحادها ظنية؛ لأن اجتماع الأدلة المتفرقة في أبواب شتى على مقصد واحد يفيد القطع المعنوي، كما يُفاد التواتر المعنوي من اجتماع أخبار متفرقة على معنى مشترك كشجاعة علي وجود حاتم. فالاستقراء التام أو شبه التام هو العمدة في تقرير القواعد الكلية والمقاصد الشرعية.',
      },
    ],
  },
  {
    key: 'src_mustasfa',
    title: 'المستصفى من علم الأصول — مباحث الاستصلاح والمصلحة المرسلة',
    author: 'أبو حامد محمد بن محمد الغزالي',
    publisher: 'المكتبة العلمية (نصوص مرجعية مختصرة)',
    publicationYear: '1993',
    sourceType: 'book',
    volumeNumber: 1,
    volumeLabel: 'المجلد الأول',
    academicKeys: ['sh_fiqh_usul', 'sh_fiqh_maqasid'],
    summary: 'تحرير مفهوم المصلحة المرسلة وضوابط الاحتجاج بها عند الغزالي، والتمييز الدقيق بين المصلحة المعتبرة والملغاة والمرسلة، واشتراط كونها ضرورية قطعية كلية.',
    pages: [
      {
        pageNumber: 172,
        chapterTitle: 'الأصل الرابع الموهوم: الاستصلاح',
        text: 'المصلحة في الأصل عبارة عن جلب منفعة أو دفع مضرة، ولكنّا نعني بالمصلحة المحافظة على مقصود الشرع، ومقصود الشرع من الخلق خمسة: أن يحفظ عليهم دينهم ونفسهم وعقلهم ونسلهم ومالهم. فكل ما يتضمن حفظ هذه الأصول الخمسة فهو مصلحة، وكل ما يفوّت هذه الأصول فهو مفسدة ودفعه مصلحة.',
      },
      {
        pageNumber: 174,
        chapterTitle: 'شروط العمل بالمصلحة المرسلة والاختلاف في الحاجي',
        text: 'لا يجوز التمسك بالمصلحة المرسلة بمجرد التوهم أو التحسين، بل يشترط لاعتبارها عند عدم الشاهد المعين أن تقع في رتبة الضروريات، وأن تكون قطعية لا مظنونة، وكلية تعم جماعة المسلمين لا خاصة بشخص بعينه. أما ما كان في رتبة الحاجيات أو التحسينات فلا يُقضى فيه بالرأي المجرد دون أصل قياسي معين؛ بخلاف من توسع في الأخذ بالمصالح الحاجية المرسلة.',
      },
    ],
  },
  {
    key: 'src_epistemology',
    title: 'مناهج الاستقراء وبناء اليقين العلمي بين الأصوليين والمناهج الحديثة',
    author: 'د. عبد الرحمن المحقق (مذكرة بحثية)',
    publisher: 'مذكرة منهجية جامعية',
    publicationYear: '2024',
    sourceType: 'article',
    volumeNumber: null,
    volumeLabel: null,
    academicKeys: ['ac_methodology', 'sh_fiqh_usul'],
    summary: 'دراسة مقارنة بين الاستقراء المعنوي عند الشاطبي وبناء الفرضيات الكلية في فلسفة العلم المعاصرة، مع بيان أوجه الاتفاق في تراكم القرائن وأوجه التمايز المنهجي.',
    pages: [
      {
        pageNumber: 4,
        chapterTitle: 'الاستقراء التراكمي وبناء القواعد الكلية',
        text: 'يتقاطع منهج الاستقراء المعنوي في أصول الفقه مع فكرة الاستدلال التراكمي في مناهج البحث الحديثة؛ فكلاهما يرى أن تعدد الشواهد المستقلة من مجالات متنوعة يرفع درجة الثقة المعرفية من الظن الفردي إلى قاعدة كلية متماسكة، غير أن المنهج التجريبي الحديث يبقي التعميمات قابلة للتكذيب والاختبار المستمر، بينما يستند الاستقراء الأصولي إلى نصوص محددة ومنضبطة.',
      },
    ],
  },
];

export interface StarterSampleKnowledge {
  topics: Array<{
    key: string;
    canonicalName: string;
    definition: string;
    groundedSummary: string;
    agreementsSummary: string;
    differencesSummary: string;
  }>;
  mentions: Array<{
    topicKey: string;
    sourceKey: string;
    pageNumber: number;
    subAxis: string;
    verbatimQuote: string;
    aiExplanation: string;
    stanceType: StanceType;
  }>;
  edges: Array<{
    fromTopicKey: string;
    toTopicKey: string;
    relationType: RelationType;
    confidenceScore: number;
    rationale: string;
    evidenceRefs: Array<{ sourceKey: string; pageNumber: number }>;
  }>;
  glossary: Array<{
    term: string;
    definitionText: string;
    sourceKey: string;
    pageNumber: number;
    topicKey: string;
  }>;
}

export const STARTER_SAMPLE_KNOWLEDGE: StarterSampleKnowledge = {
  topics: [
    {
      key: 't_maqasid',
      canonicalName: 'الضروريات الخمس ومقاصد الشريعة',
      definition: 'المصالح الكلية الخمس التي تقوم عليها حياة الدين والدنيا: حفظ الدين والنفس والعقل والنسل والمال.',
      groundedSummary: 'يتفق الشاطبي والغزالي على حصر المقاصد الضرورية في حفظ الدين والنفس والعقل والنسل والمال، وأن سائر التكاليف راجعة إلى صيانتها.',
      agreementsSummary: 'اتفاق صريح بين «الموافقات» (ج 2، ص 17) و«المستصفى» (ج 1، ص 172) على تعريف المصلحة بحفظ مقصود الشرع في الأصول الخمسة.',
      differencesSummary: 'يختلف التركيز المنهجي بين توسيع النظر الاستقرائي الكلي لدى الشاطبي وتقييد العمل بالمصلحة المرسلة بشروط الضرورة والقطعية والكلية لدى الغزالي.',
    },
    {
      key: 't_maslaha',
      canonicalName: 'ضوابط المصلحة المرسلة ومراتبها',
      definition: 'المصلحة التي لم يشهد لها نص معين بالاعتبار أو الإلغاء، مع الخلاف في شروط الاحتجاج بها في رتبة الحاجيات.',
      groundedSummary: 'اشترط الغزالي للاحتجاج بالمصلحة المرسلة دون أصل معين أن تكون ضرورية قطعية كلية، بينما أشار إلى خلاف من توسع في المصالح الحاجية.',
      agreementsSummary: 'اتفاق على عدم جواز التمسك بالمصلحة الموهومة أو المصادمة للنص القطعي.',
      differencesSummary: 'تباين ظاهري في نطاق العمل بالمصلحة المرسلة: هل يقتصر على الضروري القطعي الكلي كما قرر الغزالي، أم يمتد للحاجي المنضبط وفق مسلك التوسع الأصولي.',
    },
    {
      key: 't_istiqra',
      canonicalName: 'الاستقراء المعنوي وبناء الكليات',
      definition: 'تتبع الجزئيات والأدلة المتفرقة في أبواب متعددة لإثبات قاعدة كلية أو مقصد عام بقطع معنوي.',
      groundedSummary: 'يعد الاستقراء المعنوي عمدة إثبات المقاصد عند الشاطبي، ويقابل منهج الاستدلال التراكمي في مناهج البحث العلمية مع فروق في قابلية التكذيب.',
      agreementsSummary: 'اتفاق بين «الموافقات» والمذكرة المنهجية على أن تضافر الشواهد المستقلة يرفع القوة المعرفية فوق الدليل المفرد.',
      differencesSummary: 'الاستقراء التجريبي المعاصر يظل مفتوحًا للتكذيب المستمر، بينما يستقر الاستقراء الأصولي على نصوص محصورة.',
    },
  ],
  mentions: [
    {
      topicKey: 't_maqasid',
      sourceKey: 'src_muwafaqat',
      pageNumber: 17,
      subAxis: 'تقسيم المقاصد إلى ضروري وحاجي وتحسيني',
      verbatimQuote: 'تكاليف الشريعة ترجع إلى حفظ مقاصدها في الخلق، وهذه المقاصد لا تعدو ثلاثة أقسام: أحدها أن تكون ضرورية، والثاني أن تكون حاجية، والثالث أن تكون تحسينية... ومجموع الضروريات خمسة وهي: حفظ الدين والنفس والنسل والمال والعقل.',
      aiExplanation: 'يؤسس الشاطبي هرمية ثلاثية للمقاصد الشرعية ويجعل الضروريات الخمس قاعدة قيام مصالح الدين والدنيا.',
      stanceType: 'definition',
    },
    {
      topicKey: 't_maqasid',
      sourceKey: 'src_mustasfa',
      pageNumber: 172,
      subAxis: 'تحديد مقصود الشرع من المصلحة',
      verbatimQuote: 'ومقصود الشرع من الخلق خمسة: أن يحفظ عليهم دينهم ونفسهم وعقلهم ونسلهم ومالهم. فكل ما يتضمن حفظ هذه الأصول الخمسة فهو مصلحة، وكل ما يفوّت هذه الأصول فهو مفسدة ودفعه مصلحة.',
      aiExplanation: 'يربط الغزالي تعريف المصلحة مباشرة بحفظ الكليات الخمس، مما يطابق تقرير الشاطبي في المقصد العام.',
      stanceType: 'agreement',
    },
    {
      topicKey: 't_maslaha',
      sourceKey: 'src_mustasfa',
      pageNumber: 174,
      subAxis: 'شروط الاحتجاج بالمصلحة المرسلة',
      verbatimQuote: 'يشترط لاعتبارها عند عدم الشاهد المعين أن تقع في رتبة الضروريات، وأن تكون قطعية لا مظنونة، وكلية تعم جماعة المسلمين لا خاصة بشخص بعينه. أما ما كان في رتبة الحاجيات أو التحسينات فلا يُقضى فيه بالرأي المجرد دون أصل قياسي معين.',
      aiExplanation: 'يقيد الغزالي حجية المصلحة المرسلة بثلاثة شروط صارمة ويستبعد الحاجي المجرد دون أصل قياسي، مشيرًا لموضع الخلاف مع المتوسعين.',
      stanceType: 'divergence',
    },
    {
      topicKey: 't_istiqra',
      sourceKey: 'src_muwafaqat',
      pageNumber: 49,
      subAxis: 'إفادة الاستقراء للقطع المعنوي',
      verbatimQuote: 'أدلة الشريعة إذا استُقرئت تضافرت على معنى واحد كلي، وإن كانت آحادها ظنية؛ لأن اجتماع الأدلة المتفرقة في أبواب شتى على مقصد واحد يفيد القطع المعنوي.',
      aiExplanation: 'يبين الشاطبي كيف يرتقي مجموع الأدلة الظنية المتعددة عبر الاستقراء المعنوي إلى مرتبة القطع الكلي.',
      stanceType: 'evidence',
    },
    {
      topicKey: 't_istiqra',
      sourceKey: 'src_epistemology',
      pageNumber: 4,
      subAxis: 'المقارنة مع مناهج البحث الحديثة',
      verbatimQuote: 'يتقاطع منهج الاستقراء المعنوي في أصول الفقه مع فكرة الاستدلال التراكمي في مناهج البحث الحديثة؛ فكلاهما يرى أن تعدد الشواهد المستقلة من مجالات متنوعة يرفع درجة الثقة المعرفية من الظن الفردي إلى قاعدة كلية متماسكة.',
      aiExplanation: 'توضح الدراسة وجه التقاطع المنهجي بين تراكم القرائن عند الأصوليين وبناء النظريات العلمية الحديثة مع بيان حد التمايز.',
      stanceType: 'elaboration',
    },
  ],
  edges: [
    {
      fromTopicKey: 't_maqasid',
      toTopicKey: 't_maslaha',
      relationType: 'apparent_divergence',
      confidenceScore: 0.91,
      rationale: 'اتفاق في حصر الضروريات الخمس مع تباين ظاهري في مدى شمول المصلحة المرسلة لرتبة الحاجيات دون أصل قياسي خاص.',
      evidenceRefs: [
        { sourceKey: 'src_muwafaqat', pageNumber: 17 },
        { sourceKey: 'src_mustasfa', pageNumber: 174 },
      ],
    },
    {
      fromTopicKey: 't_maqasid',
      toTopicKey: 't_istiqra',
      relationType: 'related_topic',
      confidenceScore: 0.94,
      rationale: 'الاستقراء المعنوي هو المنهج المؤسس لإثبات المقاصد الكلية بقطع معنوي من مجموع الأدلة المتفرقة.',
      evidenceRefs: [
        { sourceKey: 'src_muwafaqat', pageNumber: 49 },
      ],
    },
    {
      fromTopicKey: 't_maslaha',
      toTopicKey: 't_istiqra',
      relationType: 'concept_similarity',
      confidenceScore: 0.82,
      rationale: 'كلا المفهومين يعالجان شروط الانتقال من الجزئيات إلى قواعد كلية منضبطة غير متوهمة.',
      evidenceRefs: [
        { sourceKey: 'src_mustasfa', pageNumber: 174 },
        { sourceKey: 'src_epistemology', pageNumber: 4 },
      ],
    },
  ],
  glossary: [
    {
      term: 'الضروريات الخمس',
      definitionText: 'المصالح التي لا بد منها في قيام مصالح الدين والدنيا: حفظ الدين والنفس والنسل والمال والعقل.',
      sourceKey: 'src_muwafaqat',
      pageNumber: 17,
      topicKey: 't_maqasid',
    },
    {
      term: 'الاستقراء المعنوي',
      definitionText: 'تتبع الأدلة المتفرقة في أبواب متعددة واجتماعها على معنى كلي واحد يفيد القطع المعنوي وإن كانت آحادها ظنية.',
      sourceKey: 'src_muwafaqat',
      pageNumber: 49,
      topicKey: 't_istiqra',
    },
    {
      term: 'المصلحة المرسلة',
      definitionText: 'ما يتضمن المحافظة على مقصود الشرع دون شاهد معين بالاعتبار أو الإلغاء، وبضوابط الضرورة والقطعية والكلية عند الغزالي.',
      sourceKey: 'src_mustasfa',
      pageNumber: 174,
      topicKey: 't_maslaha',
    },
  ],
};
