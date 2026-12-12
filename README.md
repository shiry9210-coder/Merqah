# مِرقاة (Mirqah) — النواة المعرفية ونظام تتبع استهلاك الذكاء الاصطناعي

منصة أكاديمية وبحثية عربية (RTL) لإدارة المكتبة العلمية والبحث الهجين والشبكة المعرفية الموثّقة بالأدلة، مع نظام مستقل لتتبع استهلاك الذكاء الاصطناعي وحصص المستخدمين.

## المتطلبات الأساسية للتشغيل والنشر الخارجي
- **Node.js 22+**
- **Neon PostgreSQL 16** (الباقة المجانية تدعم `pgvector >= 0.8.0` دون بطاقة أو فوترة)
- مفتاح **Gemini API** عبر متغير البيئة `GEMINI_API_KEY` (يُقرأ على الخادم فقط ولا يُكتب في الكود أبدًا)

> لا يعتمد المشروع على Cloud SQL أو Cloud Run أو أي خدمة مدفوعة على Google Cloud، وهو جاهز للتصدير والنشر على أي استضافة Node.js (مثل Render أو Railway أو Fly.io أو خادم VPS).

## ملفات المحطة الأولى (قاعدة البيانات والأدوار)
- `db/sql/00_bootstrap_admin.sql`: تفعيل `pgcrypto` و`vector (>= 0.8.0)` و`btree_gin` وإنشاء الأدوار الـ 6 ذات الصلاحيات الدنيا (`NOBYPASSRLS` + `NOINHERIT` + `WITH INHERIT FALSE, SET TRUE`).
- `db/sql/01_schema_and_policies.sql`: جداول المرحلة الأولى الـ 28 + `system_config`، الدوال، الـ Triggers، وسياسات `FORCE ROW LEVEL SECURITY`.
- `db/sql/02_seed_reference.sql`: البيانات المرجعية لملف التضمين النشط `gemini-embedding-2` (768 بُعدًا) وأسعار النماذج.
- `db/sql/03_verify_fixes.sql`: حزمة اختبارات التحقق الـ 7 (آمنة وتنتهي جميعها بـ `ROLLBACK`).
- `src/db/schema.ts` و`src/db/connection.ts` و`drizzle.config.ts`: تعريفات Drizzle ORM واتصال Neon مع فرض `SET LOCAL ROLE` و`app.current_user_id` داخل كل معاملة.

## خطوات التهيئة والتشغيل بعد التصدير
1. انسخ ملف البيئة وأضف قيمك المحلية (دون رفعه إلى Git):
   ```bash
   cp .env.example .env
   ```
   ثم اضبط داخل `.env`:
   - `DATABASE_URL` (رابط اتصال Neon المباشر `sslmode=require`)
   - `GEMINI_API_KEY` (مفتاح Gemini على الخادم فقط)

2. ثبّت الحزم:
   ```bash
   npm install
   ```

3. نفّذ قاعدة البيانات والأدوار والبيانات المرجعية على Neon:
   ```bash
   npm run db:setup
   ```

4. شغّل اختبارات التحقق الـ 7 على PostgreSQL 16 (لا تترك أي بيانات اختبار):
   ```bash
   npm run db:verify
   ```

5. تحقّق من صحة الاتصال والجداول والأدوار و`FORCE RLS`:
   ```bash
   npm run db:health
   ```

6. شغّل اختبارات القبول الخمسة واختبارات عدّاد التوكنز والمهل (1–4) مع تنظيف تلقائي لحسابات الاختبار:
   ```bash
   npm run verify:m3
   npm run verify:metering
   ```

7. ابنِ التطبيق وشغّله:
   ```bash
   npm run build
   npm run start:prod
   ```
   (وفي بيئة التطوير المحلية: `npm run dev`)

## العامل المستقل للمعالجة الخلفية (`worker.ts`) والنشر على Vercel

عند النشر على **Vercel**، تقتصر طلبات الواجهة (`/api/library/sources/upload` و`import-extracted` و`manual`) على حفظ البيانات وإدراج المهمة في جدول `ingestion_jobs` والرد فورًا بحالة `"queued"` دون تنفيذ أي معالجة طويلة داخل طلب HTTP.

أما المعالجة الطويلة (استخراج النص، التعرف الضوئي OCR، تفريغ الصوت، التضمين 768d، والتحليل العلمي وبناء الشبكة المعرفية) فتعمل عبر عملية مستقلة ومستمرة في `worker.ts` تسحب المهام ذريًا من PostgreSQL عبر دالة `claim_next_ingestion_job` مع تجديد دوري لقفل المهمة (`renew_ingestion_job_lease`).

### تشغيل العامل المستقل
- التشغيل المستمر (في خادم VPS أو Render Background Worker أو Railway أو محليًا بجانب قاعدة Neon):
  ```bash
  npm run worker
  ```
- تشغيل دورة تصريف واحدة ثم الخروج (للاختبار أو المهام المجدولة):
  ```bash
  npx tsx worker.ts --once
  ```
- المتغيرات الاختيارية للعامل (تُضبط في البيئة نفسها التي تحتوي على `DATABASE_URL` و`GEMINI_API_KEY`):
  - `WORKER_ID`: معرّف العامل في سجل القفل (افتراضيًا `mirqah-worker-<host>-<pid>`).
  - `WORKER_POLL_INTERVAL_MS`: فترة الاستعلام عند فراغ الطابور بالملي ثانية (افتراضيًا `2000`).
  - `WORKER_LEASE_SECONDS`: مدة قفل المهمة بالثواني مع تجديد تلقائي كل ثلث المدة (افتراضيًا `240`).
  - `WORKER_MAX_EMBEDS_PER_JOB`: أقصى عدد مقاطع تُضمَّن في الجولة الواحدة (افتراضيًا `200`).

### الحدود الزمنية المحددة لكل عملية ذكاء اصطناعي (`AI_OPERATION_TIMEOUT_MS`)
| العملية (`operationType`) | الحد الزمني | تتجاوز 60 ثانية؟ | مكان التنفيذ |
|---|---:|---|---|
| `embed` (تضمين دلالي 768d) | 20 ثانية | لا | داخل `worker.ts` (أو البحث الدلالي السريع) |
| `classify` (تصنيف خفيف) | 30 ثانية | لا | `worker.ts` |
| `search_synthesis` (توليف البحث) | 35 ثانية | لا | API / `worker.ts` |
| `ocr` (صفحة مصوّرة واحدة) | 45 ثانية | لا | `/api/library/sources/ocr-page` |
| `summarize` (تلخيص علمي) | 50 ثانية | لا | `worker.ts` |
| `graph_link` (تحليل علمي وبناء الشبكة) | **120 ثانية** | **نعم (>60ث)** | **`worker.ts` المستقل فقط** (مع تجديد القفل `renew_ingestion_job_lease`) |
| `extract` (OCR لملف مصوّر كامل) | **90 ثانية** | **نعم (>60ث)** | **`worker.ts` المستقل فقط** (مع تجديد القفل `renew_ingestion_job_lease`) |
| `transcribe` (تفريغ محاضرة صوتية) | **180 ثانية** | **نعم (>60ث)** | **`worker.ts` المستقل فقط** (مع تجديد القفل `renew_ingestion_job_lease`) |

كل استدعاء إلى `@google/genai` (`generateContent` و`embedContent` و`countTokens`) يتلقّى `abortSignal` فعليًا لإيقاف الطلب عند انتهاء المهلة.

### حدود معدل الطلبات في الدقيقة (RPM)
- `AI_PLATFORM_RPM_LIMIT` (افتراضيًا `12` طلب/دقيقة): حد عام مشترك لجميع المستخدمين على مفتاح المنصة `GEMINI_API_KEY`، مضبوط أقل من سقف باقة Gemini المجانية (`15` طلب/دقيقة) مع تسجيل كل رفض في `ai_usage_logs` و`audit_logs` (`platform_rpm_limit_exceeded`).
- `AI_USER_RPM_LIMIT` (افتراضيًا `10` طلب/دقيقة): حد مستقل لكل مستخدم على حدة لحماية المنصة من إساءة الاستخدام مع تسجيل الرفض (`user_rpm_limit_exceeded`).


