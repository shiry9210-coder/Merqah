import React, { useEffect, useState } from 'react';
import { ShieldCheck, AlertTriangle, Activity, History, Database } from 'lucide-react';
import { apiRequest } from '../lib/api';
import { AUDIT_ACTION_LABELS, CERTAINTY_LABELS } from '../i18n/messages';
import type { AuditLogRecord, Locale, UsageDashboardPayload } from '../shared/types';

interface UsageAndAuditViewProps {
  locale: Locale;
}

export const UsageAndAuditView: React.FC<UsageAndAuditViewProps> = ({ locale }) => {
  const isAr = locale === 'ar';
  const [data, setData] = useState<UsageDashboardPayload | null>(null);
  const [auditLogs, setAuditLogs] = useState<AuditLogRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [togglingPrivacy, setTogglingPrivacy] = useState(false);
  const [reconcileNotes, setReconcileNotes] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const [uRes, aRes] = await Promise.all([
        apiRequest<UsageDashboardPayload>('/api/usage/dashboard'),
        apiRequest<{ logs: AuditLogRecord[] }>('/api/audit-logs'),
      ]);
      setData(uRes);
      setAuditLogs(aRes.logs);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const handleToggleAllowCloudAi = async () => {
    if (!data) return;
    setTogglingPrivacy(true);
    try {
      await apiRequest('/api/usage/privacy', {
        method: 'PATCH',
        body: { allowCloudAi: !data.providerSettings.allowCloudAi },
      });
      await load();
    } finally {
      setTogglingPrivacy(false);
    }
  };

  const handleReconcile = async (
    operationId: string,
    resolution: 'reconciled_consumed' | 'reconciled_released',
    resumeOperation: boolean
  ) => {
    const note = reconcileNotes[operationId]?.trim();
    if (!note || note.length < 4) {
      setFeedback(isAr ? 'يرجى كتابة ملاحظة توثيق للمصالحة أولًا.' : 'Please provide a reconciliation note.');
      return;
    }
    await apiRequest('/api/usage/reconcile', {
      method: 'POST',
      body: { operationId, resolution, reconciliationNote: note, resumeOperation },
    });
    setFeedback(isAr ? 'تمت المصالحة الإدارية وتوثيقها في سجل التدقيق.' : 'Reconciliation recorded in audit logs.');
    await load();
  };

  if (loading || !data) {
    return (
      <div className="p-8 text-center text-sm text-[var(--ink-muted)]">
        {isAr ? 'جاري تحميل بيانات الاستهلاك والحصص...' : 'Loading usage & quotas...'}
      </div>
    );
  }

  const pct = (used: number, limit: number) =>
    limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;

  const meters = [
    {
      label: isAr ? 'الطلبات اليومية (UTC)' : 'Daily Requests (UTC)',
      used: data.windowUtc.dailyRequestsUsed,
      limit: data.quota.dailyRequestLimit,
      unit: isAr ? 'طلب' : 'req',
    },
    {
      label: isAr ? 'الطلبات الشهرية (UTC)' : 'Monthly Requests (UTC)',
      used: data.windowUtc.monthlyRequestsUsed,
      limit: data.quota.monthlyRequestLimit,
      unit: isAr ? 'طلب' : 'req',
    },
    {
      label: isAr ? 'التوكنز اليومية' : 'Daily Tokens',
      used: data.windowUtc.dailyTokensUsed,
      limit: data.quota.dailyTokenLimit,
      unit: isAr ? 'رمز' : 'tok',
    },
    {
      label: isAr ? 'التوكنز الشهرية' : 'Monthly Tokens',
      used: data.windowUtc.monthlyTokensUsed,
      limit: data.quota.monthlyTokenLimit,
      unit: isAr ? 'رمز' : 'tok',
    },
  ];

  return (
    <div className="space-y-6">
      {feedback && (
        <div className="p-3 rounded-md bg-[var(--accent-emerald-soft)] text-sm text-[var(--accent-emerald)]">
          {feedback}
        </div>
      )}

      {/* Privacy & Platform Provider Governance Card (Locked Platform Gemini, ZERO BYOK UI) */}
      <section className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg p-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-sm font-semibold text-[var(--ink-primary)]">
            <ShieldCheck className="w-4 h-4 text-[var(--accent-emerald)]" />
            {isAr ? 'حوكمة مزود الذكاء الاصطناعي والخصوصية (المرحلة الأولى)' : 'AI Provider & Privacy Governance'}
          </div>
          <p className="text-xs text-[var(--ink-secondary)] leading-relaxed">
            {isAr
              ? 'جميع طلبات الذكاء الاصطناعي تمر عبر خادم مِرقاة (AI Gateway) بمفتاح المنصة (Gemini) بحصة مستقلة تمامًا لحسابك. المصادر المضبوطة على «محلي فقط» محظورة قسريًا عن السحابة حتى لو كان التفعيل السحابي مفتوحًا.'
              : 'All AI requests route through Mirqah AI Gateway (platform Gemini key) under your isolated per-user quota. Local-only sources override cloud settings.'}
          </p>
          <div className="text-[11px] font-mono-num text-[var(--ink-muted)] flex flex-wrap gap-x-3 pt-1">
            <span>
              {isAr ? 'المزود:' : 'Provider:'} {data.providerSettings.preferredProvider} ({data.providerSettings.keySourceMode})
            </span>
            <span>·</span>
            <span>
              {isAr ? 'سياسة التجاوز:' : 'Policy:'} {data.quota.enforcementPolicy}
            </span>
            <span>·</span>
            <span>
              {isAr ? 'التكلفة المرجعية الشهرية (للمقارنة):' : 'Ref. Paid Cost:'} $
              {data.windowUtc.monthlyReferencePaidCostUsd.toFixed(6)}
            </span>
            {data.windowUtc.uncertainHoldCount > 0 && (
              <>
                <span>·</span>
                <span className="text-[var(--status-warn)] font-semibold">
                  {isAr
                    ? `عمليات غير مؤكدة محتجزة ضمن الحصة: ${data.windowUtc.uncertainHoldCount}`
                    : `Unconfirmed held ops in quota: ${data.windowUtc.uncertainHoldCount}`}
                </span>
              </>
            )}
          </div>
        </div>

        <button
          type="button"
          disabled={togglingPrivacy}
          onClick={() => void handleToggleAllowCloudAi()}
          className={`px-4 py-2 text-xs font-medium rounded-md border shrink-0 cursor-pointer transition-colors ${
            data.providerSettings.allowCloudAi
              ? 'bg-[var(--accent-emerald)] text-white border-[var(--accent-emerald)]'
              : 'bg-[var(--bg-subtle)] text-[var(--ink-primary)] border-[var(--border-strong)]'
          }`}
        >
          {data.providerSettings.allowCloudAi
            ? isAr
              ? 'المعالجة السحابية مفعّلة (اضغط للإيقاف)'
              : 'Cloud AI Enabled (Click to Disable)'
            : isAr
              ? 'المعالجة السحابية موقوفة (اضغط للتفعيل)'
              : 'Cloud AI Disabled (Click to Enable)'}
        </button>
      </section>

      {/* Quota Meters */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {meters.map((m) => {
          const p = pct(m.used, m.limit);
          const isWarn = p >= data.quota.warnThresholdPct;
          return (
            <div
              key={m.label}
              className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg p-4 space-y-2.5"
            >
              <div className="text-xs font-medium text-[var(--ink-secondary)]">{m.label}</div>
              <div className="font-mono-num text-xl font-semibold text-[var(--ink-primary)]">
                {m.used.toLocaleString()}{' '}
                <span className="text-xs font-normal text-[var(--ink-muted)]">
                  / {m.limit.toLocaleString()} {m.unit}
                </span>
              </div>
              <div className="h-1.5 rounded-full bg-[var(--bg-subtle)] overflow-hidden">
                <div
                  className="h-full transition-all"
                  style={{
                    width: `${p}%`,
                    backgroundColor: isWarn ? 'var(--status-warn)' : 'var(--accent-emerald)',
                  }}
                />
              </div>
              <div className="text-[11px] font-mono-num text-[var(--ink-muted)]">{p}%</div>
            </div>
          );
        })}
      </div>

      {/* Uncertain Hold Reconciliation Panel */}
      {data.uncertainOperations.length > 0 && (
        <section className="bg-[var(--status-warn-soft)] border border-[var(--status-warn)]/40 rounded-lg p-5 space-y-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-[var(--status-warn)]">
            <AlertTriangle className="w-4 h-4" />
            {isAr
              ? `عمليات محتجزة لحين المصالحة الصريحة (${data.uncertainOperations.length})`
              : `Operations Held Pending Explicit Reconciliation (${data.uncertainOperations.length})`}
          </div>
          {data.uncertainOperations.map(({ operation, reservation }) => (
            <div
              key={operation.id}
              className="p-3.5 rounded-md bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-2.5"
            >
              <div className="text-xs flex flex-wrap justify-between gap-2">
                <span className="font-mono-num font-medium">{operation.logicalKey}</span>
                <span className="font-mono-num text-[var(--accent-gold)]">
                  {reservation.reservedTokens.toLocaleString()} {isAr ? 'رمز محتجز' : 'held tokens'}
                </span>
              </div>
              <input
                type="text"
                value={reconcileNotes[operation.id] ?? ''}
                onChange={(e) =>
                  setReconcileNotes((prev) => ({ ...prev, [operation.id]: e.target.value }))
                }
                placeholder={isAr ? 'أدخل سبب ومستند المصالحة...' : 'Reconciliation audit note...'}
                className="w-full px-3 py-1.5 text-xs rounded bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
              />
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void handleReconcile(operation.id, 'reconciled_consumed', false)}
                  className="px-3 py-1.5 text-xs rounded bg-[var(--accent-emerald)] text-white cursor-pointer"
                >
                  {isAr ? 'اعتماد الاستهلاك (reconciled_consumed)' : 'Mark Consumed'}
                </button>
                <button
                  type="button"
                  onClick={() => void handleReconcile(operation.id, 'reconciled_released', true)}
                  className="px-3 py-1.5 text-xs rounded border border-[var(--border-strong)] cursor-pointer"
                >
                  {isAr ? 'تحرير الحجز واستئناف العملية' : 'Release & Resume'}
                </button>
              </div>
            </div>
          ))}
        </section>
      )}

      {/* Breakdown by Operation & Model */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <section className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg p-5 space-y-3">
          <h3 className="font-display text-lg font-bold flex items-center gap-2">
            <Activity className="w-4 h-4 text-[var(--accent-emerald)]" />
            {isAr ? 'التوزيع حسب نوع العملية' : 'Breakdown by Operation'}
          </h3>
          {data.breakdownByOperation.length === 0 ? (
            <p className="text-xs text-[var(--ink-muted)]">
              {isAr ? 'لا توجد عمليات ذكاء اصطناعي مسجلة بعد.' : 'No AI operations logged yet.'}
            </p>
          ) : (
            <div className="divide-y divide-[var(--border-subtle)] text-xs">
              {data.breakdownByOperation.map((row) => (
                <div key={row.operationType} className="py-2 flex items-center justify-between">
                  <span className="font-mono-num font-medium">{row.operationType}</span>
                  <span className="font-mono-num text-[var(--ink-secondary)]">
                    {row.requests} {isAr ? 'طلب' : 'req'} · {row.totalTokens.toLocaleString()}{' '}
                    {isAr ? 'رمز' : 'tok'} · ${row.referencePaidCostUsd.toFixed(5)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg p-5 space-y-3">
          <h3 className="font-display text-lg font-bold">
            {isAr ? 'التوزيع حسب النموذج' : 'Breakdown by Model'}
          </h3>
          {data.breakdownByModel.length === 0 ? (
            <p className="text-xs text-[var(--ink-muted)]">
              {isAr ? 'لا توجد استدعاءات نماذج مسجلة بعد.' : 'No model calls logged yet.'}
            </p>
          ) : (
            <div className="divide-y divide-[var(--border-subtle)] text-xs">
              {data.breakdownByModel.map((row) => (
                <div key={row.modelId} className="py-2 flex items-center justify-between">
                  <span className="font-mono-num font-medium">{row.modelId}</span>
                  <span className="font-mono-num text-[var(--ink-secondary)]">
                    {row.requests} {isAr ? 'طلب' : 'req'} · {row.totalTokens.toLocaleString()}{' '}
                    {isAr ? 'رمز' : 'tok'} · ${row.referencePaidCostUsd.toFixed(5)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Detailed Non-Double-Counted Usage Logs Table */}
      <section className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[var(--border-subtle)] flex items-center justify-between">
          <h3 className="font-display text-lg font-bold">
            {isAr ? 'سجل الاستهلاك التفصيلي (دون عدّ مزدوج)' : 'Detailed AI Usage Logs (No Double Counting)'}
          </h3>
          <span className="text-[11px] text-[var(--ink-muted)]">
            {isAr ? 'الإدخال + الإخراج (شاملًا التفكير) · الحالات غير المؤكدة تبقى NULL' : 'Input + Output (incl. thinking) · Unconfirmed remain NULL'}
          </span>
        </div>
        {data.recentLogs.length === 0 ? (
          <div className="p-6 text-center text-xs text-[var(--ink-muted)]">
            {isAr ? 'سجل الاستهلاك فارغ حاليًا.' : 'No usage logs yet.'}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-[var(--bg-subtle)] text-[var(--ink-secondary)]">
                <tr>
                  <th className="text-start px-4 py-2.5 font-medium">{isAr ? 'العملية / النموذج' : 'Op / Model'}</th>
                  <th className="text-start px-4 py-2.5 font-medium">{isAr ? 'درجة التأكد' : 'Certainty'}</th>
                  <th className="text-start px-4 py-2.5 font-medium">{isAr ? 'الإدخال' : 'Input'}</th>
                  <th className="text-start px-4 py-2.5 font-medium">{isAr ? 'الإخراج (تفكير)' : 'Output (Think)'}</th>
                  <th className="text-start px-4 py-2.5 font-medium">{isAr ? 'التكلفة المرجعية' : 'Ref Cost'}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)] font-mono-num">
                {data.recentLogs.map((log) => (
                  <tr key={log.id} className="hover:bg-[var(--bg-subtle)]/40">
                    <td className="px-4 py-2.5">
                      <div className="font-medium text-[var(--ink-primary)]">{log.operationType}</div>
                      <div className="text-[11px] text-[var(--ink-muted)]">{log.modelId}</div>
                    </td>
                    <td className="px-4 py-2.5 font-sans text-[var(--ink-secondary)]">
                      {CERTAINTY_LABELS[locale][log.usageCertainty]}
                    </td>
                    <td className="px-4 py-2.5">
                      {log.inputTokensTotal === null ? 'NULL' : log.inputTokensTotal.toLocaleString()}
                    </td>
                    <td className="px-4 py-2.5">
                      {log.outputTokensTotal === null ? 'NULL' : log.outputTokensTotal.toLocaleString()}
                      {log.thinkingTokens ? ` (${log.thinkingTokens.toLocaleString()})` : ''}
                    </td>
                    <td className="px-4 py-2.5">
                      {log.referencePaidCostUsd === null ? 'NULL' : `$${log.referencePaidCostUsd.toFixed(6)}`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Audit Logs Trail + Storage/Engine Transparency */}
      <section className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[var(--border-subtle)] flex items-center justify-between">
          <h3 className="font-display text-lg font-bold flex items-center gap-2">
            <History className="w-4 h-4 text-[var(--accent-gold)]" />
            {isAr ? 'سجل التدقيق غير القابل للتعديل (audit_logs)' : 'Immutable Audit Trail (audit_logs)'}
          </h3>
          <span className="text-xs font-mono-num text-[var(--ink-muted)]">
            {auditLogs.length} {isAr ? 'حدث' : 'events'}
          </span>
        </div>
        <div className="divide-y divide-[var(--border-subtle)] max-h-72 overflow-y-auto text-xs">
          {auditLogs.slice(0, 25).map((a) => (
            <div key={a.id} className="px-5 py-2.5 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="font-semibold text-[var(--accent-emerald)]">
                  {AUDIT_ACTION_LABELS[locale][a.action]}
                </span>
                <span>·</span>
                <span className="font-mono-num text-[var(--ink-secondary)]">{a.entityType}</span>
                <span>·</span>
                <span className="text-[var(--ink-muted)]">{a.actorType}</span>
              </div>
              <span className="font-mono-num text-[11px] text-[var(--ink-muted)]">
                {new Date(a.createdAt).toLocaleString(isAr ? 'ar-SA' : 'en-US')}
              </span>
            </div>
          ))}
        </div>
      </section>

      {/* Infrastructure Transparency Footer (Honest DB/R2 Mode Disclosure) */}
      <div className="p-4 rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-subtle)] text-xs text-[var(--ink-secondary)] flex items-start gap-2.5">
        <Database className="w-4 h-4 text-[var(--accent-emerald)] shrink-0 mt-0.5" />
        <div className="space-y-0.5">
          <div className="font-medium text-[var(--ink-primary)]">
            {isAr ? 'وضع البنية التحتية الحالي' : 'Current Infrastructure Mode'}
          </div>
          <p>
            {data.engineInfo.databaseEngine === 'postgresql_16_pgvector'
              ? isAr
                ? 'متصل بقاعدة Neon PostgreSQL 16 + pgvector. التخزين الخارجي للملفات الأصلية (Cloudflare R2) مؤجل حاليًا (storage_provider = none).'
                : 'Connected to Neon PostgreSQL 16 + pgvector. External Cloudflare R2 object storage is deferred (storage_provider = none).'
              : isAr
                ? 'يعمل التطبيق حاليًا على محرك المعاينة المحلي المطابق لقيود المخطط دون إنشاء أي خدمة سحابية مدفوعة؛ وتتوفر ملفات الترحيل الكاملة لـ Neon PostgreSQL 16 + pgvector في مجلد db/sql/ للتشغيل فور ربط DATABASE_URL. التخزين الدائم للملفات الأصلية (Cloudflare R2) مؤجل حاليًا.'
                : 'Running on the local preview engine mirroring all schema invariants without provisioning any paid external service. Full Neon PostgreSQL 16 + pgvector SQL scripts are ready in db/sql/ once DATABASE_URL is configured. Cloudflare R2 is deferred.'}
          </p>
        </div>
      </div>
    </div>
  );
};
