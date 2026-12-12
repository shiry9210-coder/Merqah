import React, { useState } from 'react';
import { BookOpen, ShieldCheck, Network, Search } from 'lucide-react';
import { apiRequest, setAuthToken } from '../lib/api';
import type { Locale, UserProfile } from '../shared/types';

interface AuthScreenProps {
  locale: Locale;
  onToggleLocale: () => void;
  onAuthenticated: (user: UserProfile) => void;
}

export const AuthScreen: React.FC<AuthScreenProps> = ({
  locale,
  onToggleLocale,
  onAuthenticated,
}) => {
  const [mode, setMode] = useState<'register' | 'login'>('register');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [seedSampleCorpus, setSeedSampleCorpus] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isAr = locale === 'ar';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const endpoint = mode === 'register' ? '/api/auth/register' : '/api/auth/login';
      const payload =
        mode === 'register'
          ? { email, password, displayName, preferredLocale: locale, seedSampleCorpus }
          : { email, password };
      const res = await apiRequest<{ token: string; user: UserProfile }>(endpoint, {
        method: 'POST',
        body: payload,
      });
      setAuthToken(res.token);
      onAuthenticated(res.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر إتمام الطلب');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[var(--bg-canvas)] text-[var(--ink-primary)] flex flex-col">
      <header className="w-full max-w-6xl mx-auto px-6 py-5 flex items-center justify-between border-b border-[var(--border-subtle)]">
        <div className="flex items-baseline gap-3">
          <span className="font-display text-3xl font-bold text-[var(--accent-emerald)] tracking-tight">
            {isAr ? 'مِرقاة' : 'Mirqah'}
          </span>
          <span className="text-xs text-[var(--ink-secondary)]">
            {isAr ? 'النواة المعرفية والمكتبة العلمية الذكية' : 'Academic Knowledge Core & Smart Library'}
          </span>
        </div>
        <button
          type="button"
          onClick={onToggleLocale}
          className="text-sm text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] border border-[var(--border-subtle)] px-3 py-1.5 rounded-md transition-colors cursor-pointer"
        >
          {isAr ? 'English' : 'العربية'}
        </button>
      </header>

      <main className="flex-1 max-w-6xl w-full mx-auto px-6 py-10 grid grid-cols-1 lg:grid-cols-12 gap-10 items-center">
        {/* Editorial Intro Column */}
        <section className="lg:col-span-7 space-y-6">
          <div className="space-y-3">
            <p className="text-xs uppercase tracking-widest text-[var(--accent-gold)] font-medium">
              {isAr ? 'المرحلة الأولى · النواة المعرفية' : 'Phase 1 · Knowledge Core'}
            </p>
            <h1 className="font-display text-4xl sm:text-5xl font-bold leading-snug text-[var(--ink-primary)]">
              {isAr
                ? 'حوّل مكتبتك العلمية إلى شبكة معرفية موثّقة بالصفحة والمصدر'
                : 'Turn your academic library into an evidence-grounded knowledge network'}
            </h1>
            <p className="text-base text-[var(--ink-secondary)] max-w-2xl leading-relaxed">
              {isAr
                ? 'مِرقاة منصة بحثية مستقلة لكل طالب علم وباحث: تنظيم هرمي مرن متعدد البرامج، فهرسة واستخراج دقيق بأرقام الصفحات والمجلدات، بحث هجين بالمعنى والنص العربي، وصفحات موضوعية تفصل بدقة بين الاقتباس الحرفي والشرح التحليلي.'
                : 'An isolated scholarly workspace with flexible multi-program trees, exact page/timestamp indexing, Arabic-normalized hybrid search, standalone topic pages separating verbatim quotes from AI synthesis, and per-user AI usage metering.'}
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2">
            <div className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg p-4 space-y-1.5">
              <div className="flex items-center gap-2 text-[var(--accent-emerald)]">
                <BookOpen className="w-4 h-4" />
                <h3 className="text-sm font-semibold">
                  {isAr ? 'توثيق حرفي دون اختلاق' : 'Exact Citation Provenance'}
                </h3>
              </div>
              <p className="text-xs text-[var(--ink-secondary)] leading-relaxed">
                {isAr
                  ? 'حفظ رقم المجلد، الصفحة المطبوعة، رقم صفحة PDF، والتوقيت الزمني مع فصل واضح بين النص الأصلي والشرح.'
                  : 'Preserves volume, printed page, PDF page index, and timestamps with strict separation of verbatim text.'}
              </p>
            </div>

            <div className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg p-4 space-y-1.5">
              <div className="flex items-center gap-2 text-[var(--accent-emerald)]">
                <Network className="w-4 h-4" />
                <h3 className="text-sm font-semibold">
                  {isAr ? 'شبكة موضوعات موثقة بالأدلة' : 'Evidence-Backed Knowledge Graph'}
                </h3>
              </div>
              <p className="text-xs text-[var(--ink-secondary)] leading-relaxed">
                {isAr
                  ? 'كل علاقة معرفية أو تباين ظاهري مرتبطة بمقطع حقيقي قابل للتحقق والمراجعة اليدوية.'
                  : 'Every topic edge and apparent divergence requires traceable chunk evidence and supports safe deletion previews.'}
              </p>
            </div>

            <div className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg p-4 space-y-1.5">
              <div className="flex items-center gap-2 text-[var(--accent-emerald)]">
                <Search className="w-4 h-4" />
                <h3 className="text-sm font-semibold">
                  {isAr ? 'بحث هجين وتجميع موضوعي' : 'Hybrid RRF Search & Grouping'}
                </h3>
              </div>
              <p className="text-xs text-[var(--ink-secondary)] leading-relaxed">
                {isAr
                  ? 'تطبيع عربي للنصوص مع بحث دلالي بـ 768 بُعدًا وتجميع نتائج الموضوع الواحد عبر جميع مصادرك.'
                  : 'Arabic normalization fused with 768-dim semantic embeddings and thematic cross-source grouping.'}
              </p>
            </div>

            <div className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg p-4 space-y-1.5">
              <div className="flex items-center gap-2 text-[var(--accent-emerald)]">
                <ShieldCheck className="w-4 h-4" />
                <h3 className="text-sm font-semibold">
                  {isAr ? 'عزل كامل وحصص مستقلة للـ AI' : 'Tenant Isolation & AI Metering'}
                </h3>
              </div>
              <p className="text-xs text-[var(--ink-secondary)] leading-relaxed">
                {isAr
                  ? 'جلسة موثّقة من الخادم، وضع «محلي فقط بدون ذكاء اصطناعي»، وتتبع مستقل لاستهلاك التوكنز والحصص.'
                  : 'Server-verified sessions, local-only no-AI override, independent per-user quota reservations, and audit logs.'}
              </p>
            </div>
          </div>
        </section>

        {/* Auth Form Card */}
        <section className="lg:col-span-5">
          <div className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-xl p-6 sm:p-7 space-y-5">
            <div className="flex border-b border-[var(--border-subtle)]">
              <button
                type="button"
                onClick={() => {
                  setMode('register');
                  setError(null);
                }}
                className={`flex-1 pb-3 text-sm font-medium border-b-2 transition-colors cursor-pointer ${
                  mode === 'register'
                    ? 'border-[var(--accent-emerald)] text-[var(--accent-emerald)]'
                    : 'border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                }`}
              >
                {isAr ? 'إنشاء مكتبة جديدة' : 'Create Workspace'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode('login');
                  setError(null);
                }}
                className={`flex-1 pb-3 text-sm font-medium border-b-2 transition-colors cursor-pointer ${
                  mode === 'login'
                    ? 'border-[var(--accent-emerald)] text-[var(--accent-emerald)]'
                    : 'border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                }`}
              >
                {isAr ? 'تسجيل الدخول' : 'Sign In'}
              </button>
            </div>

            {error && (
              <div className="p-3 rounded-md bg-[var(--status-danger-soft)] border border-[var(--status-danger)]/30 text-sm text-[var(--status-danger)]">
                {error}
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-4">
              {mode === 'register' && (
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-[var(--ink-secondary)]">
                    {isAr ? 'الاسم الكامل أو اسم الباحث' : 'Scholar / Researcher Name'}
                  </label>
                  <input
                    type="text"
                    required
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder={isAr ? 'مثال: د. سالم العتيبي' : 'e.g., Dr. Salem Al-Otaibi'}
                    className="w-full px-3.5 py-2.5 text-sm rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)] focus:outline-none focus:border-[var(--accent-emerald)]"
                  />
                </div>
              )}

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-[var(--ink-secondary)]">
                  {isAr ? 'البريد الإلكتروني' : 'Email Address'}
                </label>
                <input
                  type="email"
                  required
                  dir="ltr"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="researcher@example.edu"
                  className="w-full px-3.5 py-2.5 text-sm rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)] focus:outline-none focus:border-[var(--accent-emerald)]"
                />
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-[var(--ink-secondary)]">
                  {isAr ? 'كلمة المرور (8 أحرف فأكثر)' : 'Password (min 8 chars)'}
                </label>
                <input
                  type="password"
                  required
                  minLength={mode === 'register' ? 8 : 1}
                  dir="ltr"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full px-3.5 py-2.5 text-sm rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)] focus:outline-none focus:border-[var(--accent-emerald)]"
                />
              </div>

              {mode === 'register' && (
                <label className="flex items-start gap-2.5 p-3 rounded-md bg-[var(--bg-subtle)] border border-[var(--border-subtle)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={seedSampleCorpus}
                    onChange={(e) => setSeedSampleCorpus(e.target.checked)}
                    className="mt-1 accent-[var(--accent-emerald)]"
                  />
                  <span className="text-xs text-[var(--ink-secondary)] leading-relaxed">
                    {isAr
                      ? 'تضمين 3 نصوص مرجعية تأسيسية (الموافقات، المستصفى، منهج الاستقراء) لتجربة البحث الهجين والشبكة المعرفية فورًا — مع إمكانية حذفها في أي وقت.'
                      : 'Include 3 starter scholarly texts (Al-Muwafaqat, Al-Mustasfa, Inductive Methodology) to explore Hybrid Search and the Knowledge Graph immediately.'}
                  </span>
                </label>
              )}

              <button
                type="submit"
                disabled={loading}
                className="w-full py-2.5 px-4 rounded-md text-sm font-medium bg-[var(--accent-emerald)] hover:bg-[var(--accent-emerald-hover)] text-white transition-colors disabled:opacity-60 cursor-pointer"
              >
                {loading
                  ? isAr
                    ? 'جاري التحقق...'
                    : 'Authenticating...'
                  : mode === 'register'
                    ? isAr
                      ? 'إنشاء المكتبة والبدء'
                      : 'Create Workspace'
                    : isAr
                      ? 'دخول إلى مكتبتي'
                      : 'Sign In to Workspace'}
              </button>
            </form>

            <p className="text-[11px] text-[var(--ink-muted)] leading-relaxed border-t border-[var(--border-subtle)] pt-3">
              {isAr
                ? 'تُحفظ جلسة الدخول في ذاكرة المتصفح فقط وتُتحقق تشفيريًا على الخادم لكل طلب. كل حساب معزول بالكامل في مكتبته وحصته من الذكاء الاصطناعي.'
                : 'Session tokens are kept strictly in browser memory and cryptographically verified server-side on every request.'}
            </p>
          </div>
        </section>
      </main>
    </div>
  );
};
