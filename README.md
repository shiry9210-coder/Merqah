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

6. شغّل اختبارات القبول الخمسة (التزامن والذرية، مهلة `uncertain_hold` والمصالحة، HTTP 429، قفل العامل `lease_token`، وعزل `local_only_no_ai`) مع تنظيف تلقائي لحسابات الاختبار:
   ```bash
   npm run verify:m3
   ```

7. ابنِ التطبيق وشغّله:
   ```bash
   npm run build
   npm run start:prod
   ```
   (وفي بيئة التطوير المحلية: `npm run dev`)

