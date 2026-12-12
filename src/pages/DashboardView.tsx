import React from 'react';
import {
  BookOpen,
  FileText,
  Network,
  Layers,
  Clock,
  CheckCircle2,
  ArrowUpLeft,
  Sparkles,
} from 'lucide-react';
import { JOB_STATUS_LABELS, SOURCE_TYPE_LABELS, STAGE_LABELS } from '../i18n/messages';
import type { IngestionJob, Locale, SourceRecord, TopicRecord } from '../shared/types';

export interface DashboardData {
  stats: {
    totalSources: number;
    totalChunks: number;
    totalTopics: number;
    totalEdges: number;
    activeJobsCount: number;
    awaitingReviewCount: number;
  };
  recentSources: SourceRecord[];
  topTopics: TopicRecord[];
  activeJobs: IngestionJob[];
  quotaSnapshot: {
    dailyRequestsUsed: number;
    dailyRequestLimit: number;
    dailyTokensUsed: number;
    dailyTokenLimit: number;
    uncertainHoldCount: number;
  };
}

interface DashboardViewProps {
  locale: Locale;
  data: DashboardData | null;
  loading: boolean;
  onOpenAddSource: () => void;
  onOpenSource: (sourceId: string) => void;
  onOpenTopic: (topicId: string) => void;
  onNavigate: (tab: 'library' | 'knowledge' | 'queue' | 'usage' | 'search') => void;
  onSeedSample: () => Promise<void>;
}

export const DashboardView: React.FC<DashboardViewProps> = ({
  locale,
  data,
  loading,
  onOpenAddSource,
  onOpenSource,
  onOpenTopic,
  onNavigate,
  onSeedSample,
}) => {
  const isAr = locale === 'ar';

  if (loading || !data) {
    return (
      <div className="space-y-6 animate-pulse">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map((i) => (
            <div key={i} className="h-24 rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-subtle)]" />
          ))}
        </div>
        <div className="h-64 rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-subtle)]" />
      </div>
    );
  }

  const quota = data.quotaSnapshot ?? {
    dailyRequestsUsed: 0,
    dailyRequestLimit: 0,
    dailyTokensUsed: 0,
    dailyTokenLimit: 0,
    uncertainHoldCount: 0,
  };
  const recentSources = data.recentSources ?? [];
  const topTopics = data.topTopics ?? [];
  const activeJobs = data.activeJobs ?? [];

  const kpis = [
    {
      label: isAr ? 'المصادر المفهرسة' : 'Indexed Sources',
      value: data.stats?.totalSources ?? 0,
      sub: isAr
        ? `${data.stats?.awaitingReviewCount ?? 0} بانتظار المراجعة`
        : `${data.stats?.awaitingReviewCount ?? 0} awaiting review`,
      icon: BookOpen,
      onClick: () => onNavigate('library'),
    },
    {
      label: isAr ? 'المقاطع الموثقة' : 'Documented Chunks',
      value: data.stats?.totalChunks ?? 0,
      sub: isAr ? 'موثقة بالصفحة والموضع' : 'Exact page/time locators',
      icon: FileText,
      onClick: () => onNavigate('search'),
    },
    {
      label: isAr ? 'الموضوعات والعلاقات' : 'Topics & Edges',
      value: data.stats?.totalTopics ?? 0,
      sub: isAr
        ? `${data.stats?.totalEdges ?? 0} علاقة موثقة بدليل`
        : `${data.stats?.totalEdges ?? 0} evidence-backed edges`,
      icon: Network,
      onClick: () => onNavigate('knowledge'),
    },
    {
      label: isAr ? 'استهلاك AI اليوم' : 'AI Requests Today',
      value: `${quota.dailyRequestsUsed}/${quota.dailyRequestLimit}`,
      sub: `${quota.dailyTokensUsed.toLocaleString()} ${isAr ? 'رمز' : 'tokens'}`,
      icon: Layers,
      onClick: () => onNavigate('usage'),
    },
  ];

  return (
    <div className="space-y-7">
      {/* Empty Workspace Onboarding Banner */}
      {data.stats.totalSources === 0 && (
        <div className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-xl p-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <h2 className="font-display text-2xl font-bold text-[var(--ink-primary)]">
              {isAr ? 'مكتبتك المعرفية جاهزة للبدء' : 'Your Knowledge Library is Ready'}
            </h2>
            <p className="text-sm text-[var(--ink-secondary)]">
              {isAr
                ? 'ابدأ برفع أول كتاب أو محاضرة أو مذكرة، أو أضف النصوص المرجعية التأسيسية لتجربة البحث الهجين والشبكة المعرفية.'
                : 'Upload your first book, lecture, or document, or load the starter scholarly corpus to inspect hybrid search and the graph.'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={onOpenAddSource}
              className="px-4 py-2 text-sm font-medium rounded-md bg-[var(--accent-emerald)] hover:bg-[var(--accent-emerald-hover)] text-white cursor-pointer"
            >
              {isAr ? 'إضافة أول مصدر' : 'Add First Source'}
            </button>
            <button
              type="button"
              onClick={() => void onSeedSample()}
              className="px-4 py-2 text-sm font-medium rounded-md border border-[var(--border-strong)] text-[var(--ink-primary)] hover:bg-[var(--bg-subtle)] flex items-center gap-1.5 cursor-pointer"
            >
              <Sparkles className="w-4 h-4 text-[var(--accent-gold)]" />
              {isAr ? 'تحميل 3 نصوص تأسيسية للتجربة' : 'Load 3 Starter Texts'}
            </button>
          </div>
        </div>
      )}

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {kpis.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.label}
              type="button"
              onClick={item.onClick}
              className="text-start bg-[var(--bg-surface)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] rounded-lg p-4 transition-colors cursor-pointer"
            >
              <div className="flex items-center justify-between text-[var(--ink-secondary)] mb-2">
                <span className="text-xs font-medium">{item.label}</span>
                <Icon className="w-4 h-4 text-[var(--accent-emerald)]" />
              </div>
              <div className="font-mono-num text-2xl font-semibold text-[var(--ink-primary)]">
                {item.value}
              </div>
              <div className="text-xs text-[var(--ink-muted)] mt-1">{item.sub}</div>
            </button>
          );
        })}
      </div>

      {/* Main Two-Column Executive Overview */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Recent Sources */}
        <section className="lg:col-span-7 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg">
          <div className="px-5 py-4 border-b border-[var(--border-subtle)] flex items-center justify-between">
            <h3 className="font-display text-xl font-bold text-[var(--ink-primary)]">
              {isAr ? 'أحدث المصادر المضافة' : 'Recent Sources'}
            </h3>
            <button
              type="button"
              onClick={() => onNavigate('library')}
              className="text-xs text-[var(--accent-emerald)] hover:underline flex items-center gap-1 cursor-pointer"
            >
              {isAr ? 'عرض المكتبة الكاملة' : 'Open Library'}
              <ArrowUpLeft className="w-3.5 h-3.5" />
            </button>
          </div>

          {recentSources.length === 0 ? (
            <div className="p-8 text-center text-sm text-[var(--ink-muted)]">
              {isAr ? 'لا توجد مصادر بعد.' : 'No sources yet.'}
            </div>
          ) : (
            <div className="divide-y divide-[var(--border-subtle)]">
              {recentSources.map((src) => (
                <button
                  key={src.id}
                  type="button"
                  onClick={() => onOpenSource(src.id)}
                  className="w-full text-start px-5 py-3.5 hover:bg-[var(--bg-subtle)]/60 transition-colors flex items-start justify-between gap-4 cursor-pointer"
                >
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-[var(--ink-primary)] truncate">
                      {src.title}
                    </div>
                    <div className="text-xs text-[var(--ink-secondary)] mt-0.5 flex flex-wrap items-center gap-x-2">
                      <span>{SOURCE_TYPE_LABELS[locale][src.sourceType]}</span>
                      {src.author && (
                        <>
                          <span>·</span>
                          <span>{src.author}</span>
                        </>
                      )}
                      {src.volumeNumber && (
                        <>
                          <span>·</span>
                          <span className="font-mono-num">
                            {isAr ? `ج ${src.volumeNumber}` : `Vol. ${src.volumeNumber}`}
                          </span>
                        </>
                      )}
                      {src.privacyMode === 'local_only_no_ai' && (
                        <>
                          <span>·</span>
                          <span className="text-[var(--accent-gold)] font-medium">
                            {isAr ? 'محلي فقط' : 'Local Only'}
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                  <div className="shrink-0 text-end">
                    <div className="text-xs font-medium text-[var(--accent-emerald)]">
                      {src.reviewStatus === 'approved'
                        ? isAr
                          ? 'معتمد'
                          : 'Approved'
                        : src.processingStatus === 'needs_review'
                          ? isAr
                            ? 'بانتظار المراجعة'
                            : 'Needs Review'
                          : src.processingStatus}
                    </div>
                    <div className="text-[11px] font-mono-num text-[var(--ink-muted)] mt-0.5">
                      {src.chunkCount ?? 0} {isAr ? 'مقطع' : 'chunks'}
                    </div>
                  </div>
                </button>
              ))}
            </div>
          )}
        </section>

        {/* Right Column: Top Topics + Active Queue */}
        <div className="lg:col-span-5 space-y-6">
          <section className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg">
            <div className="px-5 py-4 border-b border-[var(--border-subtle)] flex items-center justify-between">
              <h3 className="font-display text-xl font-bold text-[var(--ink-primary)]">
                {isAr ? 'أبرز الموضوعات المعرفية' : 'Core Knowledge Topics'}
              </h3>
              <button
                type="button"
                onClick={() => onNavigate('knowledge')}
                className="text-xs text-[var(--accent-emerald)] hover:underline cursor-pointer"
              >
                {isAr ? 'الشبكة المعرفية' : 'Open Graph'}
              </button>
            </div>
            {topTopics.length === 0 ? (
              <div className="p-6 text-center text-sm text-[var(--ink-muted)]">
                {isAr ? 'ستظهر الموضوعات هنا بعد تحليل المصادر.' : 'Topics will appear after indexing.'}
              </div>
            ) : (
              <div className="divide-y divide-[var(--border-subtle)]">
                {topTopics.map((topic) => (
                  <button
                    key={topic.id}
                    type="button"
                    onClick={() => onOpenTopic(topic.id)}
                    className="w-full text-start px-5 py-3 hover:bg-[var(--bg-subtle)]/60 transition-colors flex items-center justify-between gap-3 cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-[var(--ink-primary)] truncate">
                        {topic.canonicalName}
                      </div>
                      {topic.definition && (
                        <div className="text-xs text-[var(--ink-secondary)] truncate mt-0.5">
                          {topic.definition}
                        </div>
                      )}
                    </div>
                    <div className="shrink-0 text-xs font-mono-num text-[var(--accent-gold)]">
                      {topic.sourceCount ?? 0} {isAr ? 'مصدر' : 'src'} · {topic.mentionCount ?? 0}{' '}
                      {isAr ? 'موضع' : 'ref'}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </section>

          <section className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg">
            <div className="px-5 py-4 border-b border-[var(--border-subtle)] flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Clock className="w-4 h-4 text-[var(--accent-emerald)]" />
                <h3 className="font-display text-xl font-bold text-[var(--ink-primary)]">
                  {isAr ? 'طابور المعالجة النشط' : 'Active Ingestion Queue'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('queue')}
                className="text-xs text-[var(--accent-emerald)] hover:underline cursor-pointer"
              >
                {isAr ? 'إدارة الطابور' : 'Manage'}
              </button>
            </div>
            {activeJobs.length === 0 ? (
              <div className="px-5 py-5 flex items-center gap-2.5 text-xs text-[var(--ink-secondary)]">
                <CheckCircle2 className="w-4 h-4 text-[var(--accent-emerald)] shrink-0" />
                <span>
                  {isAr
                    ? 'جميع مهام الفهرسة مكتملة ولا توجد مهام عالقة في الطابور.'
                    : 'All ingestion jobs are complete.'}
                </span>
              </div>
            ) : (
              <div className="divide-y divide-[var(--border-subtle)]">
                {activeJobs.map((job) => (
                  <div key={job.id} className="px-5 py-3 space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-[var(--ink-primary)] truncate">
                        {job.sourceTitle}
                      </span>
                      <span className="font-mono-num text-[var(--ink-secondary)] shrink-0">
                        {job.progressPct}%
                      </span>
                    </div>
                    <div className="h-1.5 rounded-full bg-[var(--bg-subtle)] overflow-hidden">
                      <div
                        className="h-full bg-[var(--accent-emerald)] transition-all"
                        style={{ width: `${job.progressPct}%` }}
                      />
                    </div>
                    <div className="text-[11px] text-[var(--ink-muted)]">
                      {JOB_STATUS_LABELS[locale][job.status]} · {STAGE_LABELS[locale][job.currentStage]}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
};
