import React, { useEffect, useRef, useState } from 'react';
import { Play, Pause, RotateCcw, RefreshCw, ShieldAlert, Trash2 } from 'lucide-react';
import { apiRequest } from '../lib/api';
import { JOB_STATUS_LABELS, STAGE_LABELS } from '../i18n/messages';
import type { IngestionJob, Locale } from '../shared/types';

interface QueueViewProps {
  locale: Locale;
  onOpenSource: (sourceId: string) => void;
  onRefreshGlobal: () => Promise<void>;
}

export const QueueView: React.FC<QueueViewProps> = ({
  locale,
  onOpenSource,
  onRefreshGlobal,
}) => {
  const isAr = locale === 'ar';
  const [jobs, setJobs] = useState<IngestionJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [runningWorker, setRunningWorker] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDeleteSourceId, setConfirmDeleteSourceId] = useState<string | null>(null);
  const [deletingSourceId, setDeletingSourceId] = useState<string | null>(null);
  const autoWorkerBusyRef = useRef(false);

  const loadJobs = async () => {
    setLoading(true);
    try {
      const res = await apiRequest<{ jobs: IngestionJob[] }>('/api/jobs');
      setJobs(res.jobs);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر تحميل الطابور');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadJobs();
  }, []);

  useEffect(() => {
    const hasActive = jobs.some((j) => j.status === 'queued' || j.status === 'running');
    if (!hasActive) return;

    // On serverless hosts (Vercel), kick off queued jobs automatically while user watches the queue
    const hasQueued = jobs.some((j) => j.status === 'queued');
    if (hasQueued && !autoWorkerBusyRef.current) {
      autoWorkerBusyRef.current = true;
      void apiRequest('/api/jobs/run', { method: 'POST' })
        .catch(() => {})
        .finally(() => {
          autoWorkerBusyRef.current = false;
        });
    }

    const timer = setInterval(() => {
      void apiRequest<{ jobs: IngestionJob[] }>('/api/jobs')
        .then((res) => {
          setJobs(res.jobs);
          const stillQueued = res.jobs.some((j) => j.status === 'queued');
          if (stillQueued && !autoWorkerBusyRef.current) {
            autoWorkerBusyRef.current = true;
            void apiRequest('/api/jobs/run', { method: 'POST' })
              .catch(() => {})
              .finally(() => {
                autoWorkerBusyRef.current = false;
              });
          }
          const stillActive = res.jobs.some((j) => j.status === 'queued' || j.status === 'running');
          if (!stillActive) {
            void onRefreshGlobal();
          }
        })
        .catch(() => {});
    }, 3500);
    return () => clearInterval(timer);
  }, [jobs, onRefreshGlobal]);

  const handleControl = async (jobId: string, action: 'pause' | 'resume' | 'retry') => {
    setError(null);
    try {
      await apiRequest(`/api/jobs/${jobId}/${action}`, { method: 'POST' });
      await loadJobs();
      await onRefreshGlobal();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر تنفيذ الإجراء');
    }
  };

  const handleDeleteSourceFromQueue = async (sourceId: string) => {
    setDeletingSourceId(sourceId);
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/api/library/sources/${sourceId}`, { method: 'DELETE' });
      setConfirmDeleteSourceId(null);
      setNotice(isAr ? 'تم حذف المصدر ومهمة معالجته بنجاح.' : 'Source and its job deleted cleanly.');
      await loadJobs();
      await onRefreshGlobal();
    } catch (err) {
      setError(err instanceof Error ? err.message : isAr ? 'تعذر حذف المصدر' : 'Delete failed');
    } finally {
      setDeletingSourceId(null);
    }
  };

  const handleTriggerWorker = async () => {
    setRunningWorker(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ processed: number }>('/api/jobs/run', { method: 'POST' });
      await loadJobs();
      await onRefreshGlobal();
      if (res.processed === 0) {
        setNotice(
          isAr
            ? 'لا توجد مهام في الانتظار حاليًا. إذا كانت هناك مهمة متوقفة عند 0% من رفع قديم، اضغطي «إيقاف مؤقت» ثم «استئناف» أو احذفي المصدر وأعيدي رفعه.'
            : 'No queued jobs ready right now. If an older job is stuck at 0%, pause and resume it or re-upload the source.'
        );
      } else {
        setNotice(
          isAr
            ? `تمت معالجة ${res.processed} مهمة بنجاح.`
            : `Processed ${res.processed} job(s).`
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر تشغيل المعالج');
    } finally {
      setRunningWorker(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-2xl font-bold text-[var(--ink-primary)]">
            {isAr ? 'طابور المعالجة الخلفية القابل للاستئناف' : 'Resumable Ingestion Queue'}
          </h2>
          <p className="text-xs text-[var(--ink-secondary)]">
            {isAr
              ? 'مراحل حتمية محفوظة النقاط: استخراج ← تقطيع ← تضمين 768d ← تحليل علمي ← ربط الشبكة'
              : 'Checkpointed stages: extract → chunk → embed (768d) → analyze → link_graph'}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadJobs()}
            className="px-3 py-1.5 text-xs rounded-md border border-[var(--border-subtle)] hover:bg-[var(--bg-subtle)] flex items-center gap-1.5 cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            {isAr ? 'تحديث' : 'Refresh'}
          </button>
          <button
            type="button"
            disabled={runningWorker}
            onClick={() => void handleTriggerWorker()}
            className="px-3.5 py-1.5 text-xs font-medium rounded-md bg-[var(--accent-emerald)] hover:bg-[var(--accent-emerald-hover)] text-white disabled:opacity-60 flex items-center gap-1.5 cursor-pointer"
          >
            <Play className="w-3.5 h-3.5" />
            {runningWorker
              ? isAr
                ? 'جاري التشغيل...'
                : 'Running...'
              : isAr
                ? 'تشغيل دورة معالجة الآن'
                : 'Process Pending Jobs'}
          </button>
        </div>
      </div>

      {notice && (
        <div className="p-3 rounded-md bg-[var(--accent-emerald-soft)] text-xs text-[var(--accent-emerald)]">
          {notice}
        </div>
      )}

      {error && (
        <div className="p-3 rounded-md bg-[var(--status-danger-soft)] text-sm text-[var(--status-danger)]">
          {error}
        </div>
      )}

      <section className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg overflow-hidden">
        {loading ? (
          <div className="p-8 text-center text-sm text-[var(--ink-muted)]">
            {isAr ? 'جاري تحميل المهام...' : 'Loading jobs...'}
          </div>
        ) : jobs.length === 0 ? (
          <div className="p-10 text-center text-sm text-[var(--ink-muted)]">
            {isAr
              ? 'لا توجد مهام معالجة مسجلة حاليًا. ستظهر كل دفعة رفع أو إدخال نصي هنا تلقائيًا.'
              : 'No ingestion jobs recorded yet.'}
          </div>
        ) : (
          <div className="divide-y divide-[var(--border-subtle)]">
            {jobs.map((job) => (
              <div key={job.id} className="p-5 space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <button
                      type="button"
                      onClick={() => onOpenSource(job.sourceId)}
                      className="text-sm font-semibold text-[var(--accent-emerald)] hover:underline cursor-pointer"
                    >
                      {job.sourceTitle}
                    </button>
                    <div className="text-xs text-[var(--ink-secondary)] mt-0.5 flex flex-wrap gap-x-2">
                      <span className="font-medium text-[var(--ink-primary)]">
                        {JOB_STATUS_LABELS[locale][job.status]}
                      </span>
                      <span>·</span>
                      <span>{STAGE_LABELS[locale][job.currentStage]}</span>
                      <span>·</span>
                      <span className="font-mono-num">
                        {isAr ? `محاولات: ${job.retryCount}` : `Retries: ${job.retryCount}`}
                      </span>
                      {job.recoveryCount > 0 && (
                        <>
                          <span>·</span>
                          <span className="font-mono-num">
                            {isAr ? `استعادة: ${job.recoveryCount}` : `Recovered: ${job.recoveryCount}`}
                          </span>
                        </>
                      )}
                      {job.privacyMode === 'local_only_no_ai' && (
                        <>
                          <span>·</span>
                          <span className="text-[var(--accent-gold)] inline-flex items-center gap-1">
                            <ShieldAlert className="w-3 h-3" />
                            {isAr ? 'محلي فقط' : 'Local Only'}
                          </span>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {(job.status === 'queued' || job.status === 'running') && (
                      <button
                        type="button"
                        onClick={() => void handleControl(job.id, 'pause')}
                        className="px-2.5 py-1 text-xs rounded border border-[var(--border-subtle)] hover:bg-[var(--bg-subtle)] flex items-center gap-1 cursor-pointer"
                      >
                        <Pause className="w-3 h-3" />
                        {isAr ? 'إيقاف مؤقت' : 'Pause'}
                      </button>
                    )}
                    {(job.status === 'paused_user' ||
                      job.status === 'paused_quota' ||
                      job.status === 'paused_privacy') && (
                      <button
                        type="button"
                        onClick={() => void handleControl(job.id, 'resume')}
                        className="px-2.5 py-1 text-xs rounded bg-[var(--accent-emerald)] text-white flex items-center gap-1 cursor-pointer"
                      >
                        <Play className="w-3 h-3" />
                        {isAr ? 'استئناف' : 'Resume'}
                      </button>
                    )}
                    {(job.status === 'failed' || job.status === 'completed') && (
                      <button
                        type="button"
                        onClick={() => void handleControl(job.id, 'retry')}
                        className="px-2.5 py-1 text-xs rounded border border-[var(--border-subtle)] hover:bg-[var(--bg-subtle)] flex items-center gap-1 cursor-pointer"
                      >
                        <RotateCcw className="w-3 h-3" />
                        {isAr ? 'إعادة معالجة' : 'Re-run'}
                      </button>
                    )}
                    {confirmDeleteSourceId === job.sourceId ? (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={deletingSourceId === job.sourceId}
                          onClick={() => void handleDeleteSourceFromQueue(job.sourceId)}
                          className="px-2.5 py-1 text-xs rounded bg-[var(--status-danger)] text-white disabled:opacity-60 cursor-pointer"
                        >
                          {deletingSourceId === job.sourceId
                            ? isAr
                              ? 'جاري الحذف...'
                              : 'Deleting...'
                            : isAr
                              ? 'تأكيد الحذف'
                              : 'Confirm'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteSourceId(null)}
                          className="px-2 py-1 text-xs rounded border border-[var(--border-subtle)] cursor-pointer"
                        >
                          {isAr ? 'تراجع' : 'Cancel'}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteSourceId(job.sourceId)}
                        className="px-2.5 py-1 text-xs rounded border border-[var(--status-danger)]/35 text-[var(--status-danger)] hover:bg-[var(--status-danger-soft)] flex items-center gap-1 cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                        {isAr ? 'حذف' : 'Delete'}
                      </button>
                    )}
                  </div>
                </div>

                <div className="space-y-1">
                  <div className="h-1.5 rounded-full bg-[var(--bg-subtle)] overflow-hidden">
                    <div
                      className="h-full bg-[var(--accent-emerald)] transition-all"
                      style={{ width: `${job.progressPct}%` }}
                    />
                  </div>
                  <div className="flex justify-between text-[11px] font-mono-num text-[var(--ink-muted)]">
                    <span>{job.progressPct}%</span>
                    <span>{new Date(job.updatedAt).toLocaleString(isAr ? 'ar-SA' : 'en-US')}</span>
                  </div>
                </div>

                {job.errorMessage && (
                  <p className="text-xs text-[var(--status-warn)] bg-[var(--status-warn-soft)] px-3 py-2 rounded">
                    {job.errorMessage}
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};
