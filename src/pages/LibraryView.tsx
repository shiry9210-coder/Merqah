import React, { useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  Download,
  Trash2,
  CheckCircle2,
  Shield,
  AlertTriangle,
  Plus,
  FolderPlus,
  Library as LibraryIcon,
  FileText,
  X,
} from 'lucide-react';
import { apiRequest } from '../lib/api';
import { RELATION_LABELS, SOURCE_TYPE_LABELS } from '../i18n/messages';
import {
  QUALITY_FLAG_LABELS,
  WEAK_QUALITY_THRESHOLD,
} from '../shared/arabicPdfCleanup';
import type {
  AcademicNode,
  CollectionRecord,
  DeletionImpactPreview,
  IngestionJob,
  Locale,
  SeriesRecord,
  SourceChunk,
  SourceRecord,
  SourceReviewGate,
  SourceTocEntry,
  SourceType,
} from '../shared/types';

function formatPrintedPageLabel(
  ch: {
    volumeLabel?: string | null;
    volumeNumber?: number | null;
    pageNumberStart?: number | null;
    pageNumberEnd?: number | null;
    pdfPageIndex?: number | null;
    locatorDisplay?: string;
  },
  isAr: boolean
): string {
  const parts: string[] = [];
  if (ch.volumeLabel) {
    parts.push(ch.volumeLabel);
  } else if (ch.volumeNumber) {
    parts.push(isAr ? `ج ${ch.volumeNumber}` : `Vol. ${ch.volumeNumber}`);
  }
  if (ch.pageNumberStart !== null && ch.pageNumberStart !== undefined) {
    if (ch.pageNumberEnd && ch.pageNumberEnd !== ch.pageNumberStart) {
      parts.push(isAr ? `ص ${ch.pageNumberStart}–${ch.pageNumberEnd}` : `pp. ${ch.pageNumberStart}–${ch.pageNumberEnd}`);
    } else {
      parts.push(isAr ? `ص ${ch.pageNumberStart}` : `p. ${ch.pageNumberStart}`);
    }
  } else if (ch.pdfPageIndex !== null && ch.pdfPageIndex !== undefined) {
    parts.push(isAr ? 'ص غير محدد' : 'Printed page: Unspecified');
  } else if (ch.locatorDisplay) {
    parts.push(ch.locatorDisplay);
  }
  return parts.join(' · ') || (isAr ? 'ص غير محدد' : 'Unspecified');
}

interface LibraryViewProps {
  locale: Locale;
  sources: SourceRecord[];
  academicNodes: AcademicNode[];
  seriesList: SeriesRecord[];
  collections: CollectionRecord[];
  initialSelectedSourceId: string | null;
  onClearInitialSelection: () => void;
  onRefresh: () => Promise<void>;
  onOpenAddSource: () => void;
}

export const LibraryView: React.FC<LibraryViewProps> = ({
  locale,
  sources,
  academicNodes,
  seriesList,
  collections,
  initialSelectedSourceId,
  onClearInitialSelection,
  onRefresh,
  onOpenAddSource,
}) => {
  const isAr = locale === 'ar';
  const [searchText, setSearchText] = useState('');
  const [filterType, setFilterType] = useState('');
  const [filterNode, setFilterNode] = useState('');
  const [filterSeries, setFilterSeries] = useState('');
  const [filterCollection, setFilterCollection] = useState('');
  const [filterPrivacy, setFilterPrivacy] = useState('');

  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(initialSelectedSourceId);
  const [detail, setDetail] = useState<{
    source: SourceRecord;
    chunks: SourceChunk[];
    toc: SourceTocEntry[];
    jobs: IngestionJob[];
    reviewGate?: SourceReviewGate;
  } | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  const [editSummary, setEditSummary] = useState('');
  const [savingReview, setSavingReview] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);

  // Safe deletion modal state (preview_source_deletion_impact -> delete_source_with_edge_cleanup)
  const [deleteImpact, setDeleteImpact] = useState<DeletionImpactPreview | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // Quick Series / Collection creation
  const [showOrgPanel, setShowOrgPanel] = useState(false);
  const [newSeriesTitle, setNewSeriesTitle] = useState('');
  const [newSeriesAuthor, setNewSeriesAuthor] = useState('');
  const [newCollectionName, setNewCollectionName] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (initialSelectedSourceId) {
      setSelectedSourceId(initialSelectedSourceId);
      onClearInitialSelection();
    }
  }, [initialSelectedSourceId, onClearInitialSelection]);

  useEffect(() => {
    if (!selectedSourceId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setLoadingDetail(true);
    setReviewError(null);
    apiRequest<{
      source: SourceRecord;
      chunks: SourceChunk[];
      toc: SourceTocEntry[];
      jobs: IngestionJob[];
      reviewGate?: SourceReviewGate;
    }>(`/api/library/sources/${selectedSourceId}`)
      .then((res) => {
        if (!cancelled) {
          setDetail(res);
          setEditSummary(res.source.summary ?? res.source.aiReportJson?.summary ?? '');
        }
      })
      .catch(() => {
        if (!cancelled) setDetail(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedSourceId]);

  const filteredSources = useMemo(() => {
    return sources.filter((s) => {
      if (filterType && s.sourceType !== filterType) return false;
      if (filterSeries && s.seriesId !== filterSeries) return false;
      if (filterCollection && !s.collectionIds?.includes(filterCollection)) return false;
      if (filterPrivacy && s.privacyMode !== filterPrivacy) return false;
      if (filterNode && !s.academicNodeIds?.includes(filterNode)) return false;
      if (searchText.trim()) {
        const q = searchText.trim().toLowerCase();
        const hay = `${s.title} ${s.author ?? ''} ${s.publisher ?? ''} ${s.summary ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [sources, filterType, filterSeries, filterCollection, filterPrivacy, filterNode, searchText]);

  const handleApproveOrEdit = async (reviewStatus: 'approved' | 'edited') => {
    if (!detail) return;
    setReviewError(null);
    if (reviewStatus === 'approved' && detail.reviewGate && !detail.reviewGate.canApprove) {
      setReviewError(
        (isAr ? detail.reviewGate.blockReasonsAr : detail.reviewGate.blockReasonsEn).join(' • ')
      );
      return;
    }
    setSavingReview(true);
    try {
      const res = await apiRequest<{ source: SourceRecord }>(
        `/api/library/sources/${detail.source.id}`,
        {
          method: 'PATCH',
          body: {
            reviewStatus,
            summary: editSummary.trim() || null,
          },
        }
      );
      setDetail((prev) => (prev ? { ...prev, source: res.source } : null));
      setNotice(
        reviewStatus === 'approved'
          ? isAr
            ? 'تم اعتماد بيانات المصدر وتقرير التحليل وتسجيل ذلك في سجل التدقيق.'
            : 'Source analysis approved and logged in audit trail.'
          : isAr
            ? 'تم حفظ تعديلاتك اليدوية.'
            : 'Manual edits saved.'
      );
      await onRefresh();
    } catch (err) {
      setReviewError(
        err instanceof Error
          ? err.message
          : isAr
            ? 'تعذر حفظ حالة المراجعة.'
            : 'Could not save review status.'
      );
    } finally {
      setSavingReview(false);
    }
  };

  const handleTogglePrivacy = async () => {
    if (!detail) return;
    const nextMode =
      detail.source.privacyMode === 'local_only_no_ai' ? 'standard' : 'local_only_no_ai';
    const res = await apiRequest<{ source: SourceRecord }>(
      `/api/library/sources/${detail.source.id}`,
      {
        method: 'PATCH',
        body: { privacyMode: nextMode },
      }
    );
    setDetail((prev) => (prev ? { ...prev, source: res.source } : null));
    await onRefresh();
  };

  const handlePreviewDelete = async (sourceId: string) => {
    setDeleteError(null);
    try {
      const res = await apiRequest<{ impact: DeletionImpactPreview }>(
        `/api/library/sources/${sourceId}/deletion-impact`
      );
      setDeleteImpact(res.impact);
    } catch (err) {
      setDeleteError(
        err instanceof Error
          ? err.message
          : isAr
            ? 'تعذر معاينة الحذف لهذا المصدر.'
            : 'Could not preview source deletion.'
      );
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteImpact) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await apiRequest(`/api/library/sources/${deleteImpact.sourceId}`, { method: 'DELETE' });
      if (selectedSourceId === deleteImpact.sourceId) {
        setSelectedSourceId(null);
        setDetail(null);
      }
      setDeleteImpact(null);
      setNotice(
        isAr
          ? 'تم حذف المصدر وتنظيف العلاقات التي فقدت دليلها الوحيد وتوثيق العملية في سجل التدقيق.'
          : 'Source deleted cleanly with orphaned edge cleanup audited.'
      );
      await onRefresh();
    } catch (err) {
      setDeleteError(
        err instanceof Error
          ? err.message
          : isAr
            ? 'تعذر حذف المصدر. يرجى المحاولة مرة أخرى.'
            : 'Could not delete source.'
      );
    } finally {
      setDeleting(false);
    }
  };

  const handleDeleteSeries = async (seriesId: string) => {
    setDeleteError(null);
    try {
      await apiRequest(`/api/series/${seriesId}`, { method: 'DELETE' });
      if (filterSeries === seriesId) setFilterSeries('');
      setNotice(isAr ? 'تم حذف السلسلة بنجاح.' : 'Series deleted.');
      await onRefresh();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : isAr ? 'تعذر حذف السلسلة' : 'Delete failed');
    }
  };

  const handleDeleteCollection = async (collectionId: string) => {
    setDeleteError(null);
    try {
      await apiRequest(`/api/collections/${collectionId}`, { method: 'DELETE' });
      if (filterCollection === collectionId) setFilterCollection('');
      setNotice(isAr ? 'تم حذف المجلد بنجاح.' : 'Collection deleted.');
      await onRefresh();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : isAr ? 'تعذر حذف المجلد' : 'Delete failed');
    }
  };

  const handleExportBackup = async () => {
    const data = await apiRequest<Record<string, unknown>>('/api/library/backup/export');
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `mirqah-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleCreateSeries = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newSeriesTitle.trim()) return;
    await apiRequest('/api/series', {
      method: 'POST',
      body: { title: newSeriesTitle.trim(), author: newSeriesAuthor.trim() || null },
    });
    setNewSeriesTitle('');
    setNewSeriesAuthor('');
    await onRefresh();
  };

  const handleCreateCollection = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newCollectionName.trim()) return;
    await apiRequest('/api/collections', {
      method: 'POST',
      body: { name: newCollectionName.trim() },
    });
    setNewCollectionName('');
    await onRefresh();
  };

  const nodeTitleById = useMemo(
    () => new Map(academicNodes.map((n) => [n.id, n.title])),
    [academicNodes]
  );

  return (
    <div className="space-y-5">
      {notice && (
        <div className="p-3 rounded-md bg-[var(--accent-emerald-soft)] border border-[var(--accent-emerald)]/30 text-sm text-[var(--accent-emerald)] flex items-center justify-between">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} className="cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {deleteError && !deleteImpact && (
        <div className="p-3 rounded-md bg-[var(--status-danger-soft)] border border-[var(--status-danger)]/30 text-sm text-[var(--status-danger)] flex items-center justify-between">
          <span>{deleteError}</span>
          <button type="button" onClick={() => setDeleteError(null)} className="cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Filter & Actions Bar */}
      <section className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex-1 min-w-[220px]">
            <input
              type="text"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              placeholder={isAr ? 'تصفية بالعنوان أو المؤلف أو الملخص...' : 'Filter by title, author, summary...'}
              className="w-full px-3.5 py-2 text-sm rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)] focus:outline-none focus:border-[var(--accent-emerald)]"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setShowOrgPanel((v) => !v)}
              className="px-3 py-2 text-xs font-medium rounded-md border border-[var(--border-subtle)] hover:bg-[var(--bg-subtle)] flex items-center gap-1.5 cursor-pointer"
            >
              <FolderPlus className="w-3.5 h-3.5 text-[var(--accent-emerald)]" />
              {isAr ? 'السلاسل والمجلدات' : 'Series & Collections'}
            </button>
            <button
              type="button"
              onClick={() => void handleExportBackup()}
              className="px-3 py-2 text-xs font-medium rounded-md border border-[var(--border-subtle)] hover:bg-[var(--bg-subtle)] flex items-center gap-1.5 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5 text-[var(--accent-gold)]" />
              {isAr ? 'تصدير نسخة احتياطية JSON' : 'Export JSON Backup'}
            </button>
            <button
              type="button"
              onClick={onOpenAddSource}
              className="px-3.5 py-2 text-xs font-medium rounded-md bg-[var(--accent-emerald)] hover:bg-[var(--accent-emerald-hover)] text-white flex items-center gap-1.5 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              {isAr ? 'إضافة مصدر' : 'Add Source'}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
          <select
            value={filterType}
            onChange={(e) => setFilterType(e.target.value)}
            className="px-2.5 py-1.5 text-xs rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
          >
            <option value="">{isAr ? 'كل الأنواع' : 'All Types'}</option>
            {(Object.keys(SOURCE_TYPE_LABELS[locale]) as SourceType[]).map((t) => (
              <option key={t} value={t}>
                {SOURCE_TYPE_LABELS[locale][t]}
              </option>
            ))}
          </select>

          <select
            value={filterNode}
            onChange={(e) => setFilterNode(e.target.value)}
            className="px-2.5 py-1.5 text-xs rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
          >
            <option value="">{isAr ? 'كل العقد الأكاديمية' : 'All Academic Nodes'}</option>
            {academicNodes.map((n) => (
              <option key={n.id} value={n.id}>
                {n.title}
              </option>
            ))}
          </select>

          <select
            value={filterSeries}
            onChange={(e) => setFilterSeries(e.target.value)}
            className="px-2.5 py-1.5 text-xs rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
          >
            <option value="">{isAr ? 'كل السلاسل' : 'All Series'}</option>
            {seriesList.map((s) => (
              <option key={s.id} value={s.id}>
                {s.title}
              </option>
            ))}
          </select>

          <select
            value={filterCollection}
            onChange={(e) => setFilterCollection(e.target.value)}
            className="px-2.5 py-1.5 text-xs rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
          >
            <option value="">{isAr ? 'كل المجلدات' : 'All Collections'}</option>
            {collections.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>

          <select
            value={filterPrivacy}
            onChange={(e) => setFilterPrivacy(e.target.value)}
            className="px-2.5 py-1.5 text-xs rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
          >
            <option value="">{isAr ? 'كل أوضاع الخصوصية' : 'All Privacy Modes'}</option>
            <option value="standard">{isAr ? 'قياسي (AI مفعل)' : 'Standard'}</option>
            <option value="local_only_no_ai">{isAr ? 'محلي فقط بدون AI' : 'Local Only (No AI)'}</option>
          </select>
        </div>

        {/* Collapsible Series & Collections Creator */}
        {showOrgPanel && (
          <div className="pt-3 border-t border-[var(--border-subtle)] grid grid-cols-1 md:grid-cols-2 gap-4">
            <form onSubmit={handleCreateSeries} className="space-y-2 p-3 rounded-md bg-[var(--bg-subtle)]">
              <div className="text-xs font-semibold flex items-center gap-1.5">
                <LibraryIcon className="w-3.5 h-3.5 text-[var(--accent-emerald)]" />
                {isAr ? 'إنشاء سلسلة / موسوعة جديدة' : 'Create Series'}
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  required
                  value={newSeriesTitle}
                  onChange={(e) => setNewSeriesTitle(e.target.value)}
                  placeholder={isAr ? 'اسم السلسلة...' : 'Series title...'}
                  className="flex-1 px-2.5 py-1.5 text-xs rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)]"
                />
                <input
                  type="text"
                  value={newSeriesAuthor}
                  onChange={(e) => setNewSeriesAuthor(e.target.value)}
                  placeholder={isAr ? 'المؤلف (اختياري)' : 'Author'}
                  className="w-32 px-2.5 py-1.5 text-xs rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)]"
                />
                <button
                  type="submit"
                  className="px-3 py-1.5 text-xs rounded bg-[var(--accent-emerald)] text-white cursor-pointer"
                >
                  {isAr ? 'إضافة' : 'Add'}
                </button>
              </div>
              {seriesList.length > 0 && (
                <div className="pt-2 flex flex-wrap gap-1.5">
                  {seriesList.map((s) => (
                    <span
                      key={s.id}
                      className="inline-flex items-center gap-1.5 text-[11px] px-2 py-1 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)]"
                    >
                      <span>{s.title}</span>
                      <button
                        type="button"
                        onClick={() => void handleDeleteSeries(s.id)}
                        title={isAr ? 'حذف السلسلة' : 'Delete series'}
                        className="text-[var(--ink-muted)] hover:text-[var(--status-danger)] cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </form>

            <form onSubmit={handleCreateCollection} className="space-y-2 p-3 rounded-md bg-[var(--bg-subtle)]">
              <div className="text-xs font-semibold flex items-center gap-1.5">
                <FolderPlus className="w-3.5 h-3.5 text-[var(--accent-gold)]" />
                {isAr ? 'إنشاء مجلد / مجموعة بحثية' : 'Create Collection'}
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  required
                  value={newCollectionName}
                  onChange={(e) => setNewCollectionName(e.target.value)}
                  placeholder={isAr ? 'اسم المجلد...' : 'Collection name...'}
                  className="flex-1 px-2.5 py-1.5 text-xs rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)]"
                />
                <button
                  type="submit"
                  className="px-3 py-1.5 text-xs rounded bg-[var(--accent-emerald)] text-white cursor-pointer"
                >
                  {isAr ? 'إضافة' : 'Add'}
                </button>
              </div>
              {collections.length > 0 && (
                <div className="pt-2 flex flex-wrap gap-1.5">
                  {collections.map((c) => (
                    <span
                      key={c.id}
                      className="inline-flex items-center gap-1.5 text-[11px] px-2 py-1 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)]"
                    >
                      <span>{c.name}</span>
                      <button
                        type="button"
                        onClick={() => void handleDeleteCollection(c.id)}
                        title={isAr ? 'حذف المجلد' : 'Delete collection'}
                        className="text-[var(--ink-muted)] hover:text-[var(--status-danger)] cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </form>
          </div>
        )}
      </section>

      {/* Split Layout: Source List + Source Detail Inspector */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <section className="lg:col-span-5 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-[var(--border-subtle)] flex items-center justify-between">
            <span className="text-xs font-semibold text-[var(--ink-secondary)]">
              {isAr ? `قائمة المصادر (${filteredSources.length})` : `Sources (${filteredSources.length})`}
            </span>
          </div>
          {filteredSources.length === 0 ? (
            <div className="p-8 text-center text-sm text-[var(--ink-muted)]">
              {isAr ? 'لا توجد مصادر مطابقة لمعايير التصفية.' : 'No matching sources.'}
            </div>
          ) : (
            <div className="divide-y divide-[var(--border-subtle)] max-h-[640px] overflow-y-auto">
              {filteredSources.map((src) => {
                const isSelected = selectedSourceId === src.id;
                return (
                  <div
                    key={src.id}
                    onClick={() => setSelectedSourceId(src.id)}
                    className={`px-4 py-3.5 transition-colors cursor-pointer ${
                      isSelected
                        ? 'bg-[var(--accent-emerald-soft)]'
                        : 'hover:bg-[var(--bg-subtle)]/60'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <h4 className="text-sm font-semibold text-[var(--ink-primary)] leading-snug">
                        {src.title}
                      </h4>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handlePreviewDelete(src.id);
                        }}
                        className="p-1 text-[var(--ink-muted)] hover:text-[var(--status-danger)] cursor-pointer shrink-0"
                        title={isAr ? 'معاينة الحذف الآمن' : 'Safe Delete'}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <div className="text-xs text-[var(--ink-secondary)] mt-1 flex flex-wrap gap-x-2">
                      <span>{SOURCE_TYPE_LABELS[locale][src.sourceType]}</span>
                      {src.author && (
                        <>
                          <span>·</span>
                          <span>{src.author}</span>
                        </>
                      )}
                      <span>·</span>
                      <span className="font-mono-num">
                        {src.chunkCount ?? 0} {isAr ? 'مقطع' : 'chunks'}
                      </span>
                    </div>
                    <div className="text-[11px] text-[var(--ink-muted)] mt-1 flex items-center gap-2">
                      <span className="text-[var(--accent-emerald)] font-medium">
                        {src.reviewStatus === 'approved'
                          ? isAr
                            ? 'معتمد'
                            : 'Approved'
                          : isAr
                            ? 'بانتظار المراجعة'
                            : 'Pending Review'}
                      </span>
                      {src.privacyMode === 'local_only_no_ai' && (
                        <>
                          <span>·</span>
                          <span className="text-[var(--accent-gold)] font-medium">
                            {isAr ? 'محلي فقط بدون AI' : 'Local Only'}
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Detail Inspector */}
        <section className="lg:col-span-7 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg overflow-hidden">
          {!selectedSourceId ? (
            <div className="p-12 text-center space-y-2 text-[var(--ink-muted)]">
              <BookOpen className="w-8 h-8 mx-auto opacity-40" />
              <p className="text-sm">
                {isAr
                  ? 'اختر مصدرًا من القائمة لاستعراض بياناته وفهرسه ومقاطعه الموثقة وتقرير التحليل.'
                  : 'Select a source to inspect metadata, TOC, documented chunks, and AI analysis.'}
              </p>
            </div>
          ) : loadingDetail || !detail ? (
            <div className="p-8 text-center text-sm text-[var(--ink-muted)]">
              {isAr ? 'جاري تحميل تفاصيل المصدر...' : 'Loading source details...'}
            </div>
          ) : (
            <div className="p-6 space-y-6 max-h-[680px] overflow-y-auto">
              {/* Header */}
              <div className="flex items-start justify-between gap-4 border-b border-[var(--border-subtle)] pb-4">
                <div className="space-y-1">
                  <div className="text-xs text-[var(--accent-gold)] font-medium">
                    {SOURCE_TYPE_LABELS[locale][detail.source.sourceType]}
                    {detail.source.volumeLabel ? ` · ${detail.source.volumeLabel}` : ''}
                    {detail.source.totalPages
                      ? ` · ${detail.source.totalPages} ${isAr ? 'صفحة' : 'pages'}`
                      : ''}
                  </div>
                  <h2 className="font-display text-2xl font-bold text-[var(--ink-primary)]">
                    {detail.source.title}
                  </h2>
                  <div className="text-xs text-[var(--ink-secondary)] flex flex-wrap gap-x-2">
                    {detail.source.author && <span>{detail.source.author}</span>}
                    {detail.source.publisher && (
                      <>
                        <span>·</span>
                        <span>{detail.source.publisher}</span>
                      </>
                    )}
                    {detail.source.publicationYear && (
                      <>
                        <span>·</span>
                        <span className="font-mono-num">{detail.source.publicationYear}</span>
                      </>
                    )}
                  </div>
                  {detail.source.academicNodeIds && detail.source.academicNodeIds.length > 0 && (
                    <div className="text-xs text-[var(--accent-emerald)] pt-1">
                      {detail.source.academicNodeIds
                        .map((id) => nodeTitleById.get(id))
                        .filter(Boolean)
                        .join(' · ')}
                    </div>
                  )}
                </div>

                <div className="flex flex-col items-end gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => void handleTogglePrivacy()}
                    className="px-2.5 py-1.5 text-xs rounded-md border border-[var(--border-subtle)] hover:bg-[var(--bg-subtle)] flex items-center gap-1.5 cursor-pointer"
                  >
                    <Shield className="w-3.5 h-3.5 text-[var(--accent-gold)]" />
                    {detail.source.privacyMode === 'local_only_no_ai'
                      ? isAr
                        ? 'محلي فقط (تبديل للقياسي)'
                        : 'Local Only (Switch to Standard)'
                      : isAr
                        ? 'وضع قياسي (تبديل لمحلي فقط)'
                        : 'Standard (Switch to Local Only)'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handlePreviewDelete(detail.source.id)}
                    className="text-xs text-[var(--status-danger)] hover:underline flex items-center gap-1 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    {isAr ? 'حذف المصدر بأمان' : 'Safe Delete'}
                  </button>
                </div>
              </div>

              {/* AI Report / Summary Review Box with Quality Review Gate */}
              <div className="space-y-3 bg-[var(--bg-subtle)]/70 border border-[var(--border-subtle)] rounded-lg p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-[var(--ink-primary)]">
                    {isAr ? 'الملخص التحليلي ومراجعة الاعتماد' : 'Summary & Human Review'}
                  </h3>
                  <span className="text-xs text-[var(--accent-emerald)] font-medium">
                    {detail.source.reviewStatus === 'approved'
                      ? isAr
                        ? 'معتمد يدويًا'
                        : 'Approved'
                      : isAr
                        ? 'بانتظار مراجعتك'
                        : 'Pending Review'}
                  </span>
                </div>

                {/* Source-Level Extraction Quality Summary */}
                {detail.reviewGate && (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                    <div className="p-2 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)]">
                      <div className="text-[11px] text-[var(--ink-muted)]">
                        {isAr ? 'متوسط جودة النص' : 'Avg Text Quality'}
                      </div>
                      <div
                        className={`font-mono-num font-bold text-sm ${
                          detail.reviewGate.avgQualityScore >= 72
                            ? 'text-[var(--accent-emerald)]'
                            : 'text-[var(--status-danger)]'
                        }`}
                      >
                        {detail.reviewGate.avgQualityScore}%
                      </div>
                    </div>
                    <div className="p-2 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)]">
                      <div className="text-[11px] text-[var(--ink-muted)]">
                        {isAr ? 'مقاطع ضعيفة' : 'Weak Chunks'}
                      </div>
                      <div
                        className={`font-mono-num font-bold text-sm ${
                          detail.reviewGate.lowQualityChunksCount === 0
                            ? 'text-[var(--accent-emerald)]'
                            : 'text-[var(--status-danger)]'
                        }`}
                      >
                        {detail.reviewGate.lowQualityChunksCount}
                      </div>
                    </div>
                    <div className="p-2 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)]">
                      <div className="text-[11px] text-[var(--ink-muted)]">
                        {isAr ? 'صفحات فهرس مستبعدة' : 'Excluded TOC Pages'}
                      </div>
                      <div className="font-mono-num font-bold text-sm text-[var(--ink-primary)]">
                        {detail.reviewGate.tocPagesCount}{' '}
                        <span className="text-[10px] font-normal text-[var(--ink-muted)]">
                          ({Math.round(detail.reviewGate.tocRatio * 100)}%)
                        </span>
                      </div>
                    </div>
                    <div className="p-2 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)]">
                      <div className="text-[11px] text-[var(--ink-muted)]">
                        {isAr ? 'صفحات عبر OCR' : 'OCR Pages'}
                      </div>
                      <div className="font-mono-num font-bold text-sm text-[var(--accent-gold)]">
                        {detail.reviewGate.ocrPagesCount}
                      </div>
                    </div>
                  </div>
                )}

                {/* Review Gate Block Notice */}
                {detail.reviewGate && !detail.reviewGate.canApprove && (
                  <div className="p-3 rounded-md bg-[var(--status-danger-soft)] border border-[var(--status-danger)]/35 space-y-1.5">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--status-danger)]">
                      <AlertTriangle className="w-4 h-4 shrink-0" />
                      <span>
                        {isAr
                          ? 'تم إيقاف زر «اعتماد التقرير» للأسباب التالية:'
                          : 'Report approval is blocked for the following reason(s):'}
                      </span>
                    </div>
                    <ul className="list-disc list-inside text-xs text-[var(--status-danger)] space-y-1">
                      {(isAr
                        ? detail.reviewGate.blockReasonsAr
                        : detail.reviewGate.blockReasonsEn
                      ).map((reason, idx) => (
                        <li key={idx}>{reason}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {reviewError && (
                  <div className="p-2.5 rounded-md bg-[var(--status-danger-soft)] border border-[var(--status-danger)]/30 text-xs text-[var(--status-danger)]">
                    {reviewError}
                  </div>
                )}

                <textarea
                  rows={3}
                  value={editSummary}
                  onChange={(e) => setEditSummary(e.target.value)}
                  placeholder={isAr ? 'ملخص المصدر أو ملاحظاتك البحثية...' : 'Source summary...'}
                  className="w-full px-3 py-2 text-sm rounded-md bg-[var(--bg-surface)] border border-[var(--border-subtle)]"
                />
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={savingReview || (detail.reviewGate ? !detail.reviewGate.canApprove : false)}
                    onClick={() => void handleApproveOrEdit('approved')}
                    title={
                      detail.reviewGate && !detail.reviewGate.canApprove
                        ? (isAr ? detail.reviewGate.blockReasonsAr : detail.reviewGate.blockReasonsEn).join(' • ')
                        : undefined
                    }
                    className="px-3.5 py-1.5 text-xs font-medium rounded-md bg-[var(--accent-emerald)] hover:bg-[var(--accent-emerald-hover)] text-white flex items-center gap-1.5 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    {isAr ? 'اعتماد التقرير والملخص' : 'Approve Analysis'}
                  </button>
                  <button
                    type="button"
                    disabled={savingReview}
                    onClick={() => void handleApproveOrEdit('edited')}
                    className="px-3.5 py-1.5 text-xs font-medium rounded-md border border-[var(--border-strong)] hover:bg-[var(--bg-surface)] cursor-pointer disabled:opacity-50"
                  >
                    {isAr ? 'حفظ التعديل اليدوي' : 'Save Manual Edit'}
                  </button>
                </div>
              </div>

              {/* TOC */}
              {detail.toc.length > 0 && (
                <div className="space-y-2">
                  <h3 className="text-sm font-semibold text-[var(--ink-primary)]">
                    {isAr ? `الفهرس الداخلي (${detail.toc.length})` : `Table of Contents (${detail.toc.length})`}
                  </h3>
                  <div className="border border-[var(--border-subtle)] rounded-md divide-y divide-[var(--border-subtle)] max-h-56 overflow-y-auto">
                    {detail.toc.map((entry) => (
                      <div
                        key={entry.id}
                        className="px-3.5 py-2 text-xs flex items-center justify-between gap-2"
                      >
                        <span>{entry.title}</span>
                        <span className="font-mono-num text-[var(--accent-gold)] shrink-0">
                          {entry.pageNumberStart !== null
                            ? isAr
                              ? `ص ${entry.pageNumberStart}`
                              : `p. ${entry.pageNumberStart}`
                            : isAr
                              ? 'غير محدد'
                              : 'Unspecified'}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* OCR vs PDF Text Layer Diffs (when OCR replaced an existing weak PDF text layer) */}
              {detail.source.aiReportJson?.extractionMeta?.ocrVsPdfLayerDiffs &&
                detail.source.aiReportJson.extractionMeta.ocrVsPdfLayerDiffs.length > 0 && (
                  <div className="space-y-2">
                    <h3 className="text-sm font-semibold text-[var(--ink-primary)]">
                      {isAr
                        ? `مقارنة نص OCR بطبقة الـ PDF (${detail.source.aiReportJson.extractionMeta.ocrVsPdfLayerDiffs.length} صفحة)`
                        : `OCR vs PDF Text Layer Comparison (${detail.source.aiReportJson.extractionMeta.ocrVsPdfLayerDiffs.length} pages)`}
                    </h3>
                    <div className="space-y-2">
                      {detail.source.aiReportJson.extractionMeta.ocrVsPdfLayerDiffs.map((pageDiff) => (
                        <div
                          key={pageDiff.pdfPageIndex}
                          className="p-3 rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)] space-y-2"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <span className="font-mono-num font-semibold text-[var(--accent-gold)]">
                              {isAr
                                ? `صفحة الملف ${pageDiff.pdfPageIndex}`
                                : `File Page ${pageDiff.pdfPageIndex}`}
                            </span>
                            <span className="font-mono-num text-[11px] text-[var(--ink-muted)]">
                              {isAr
                                ? `${pageDiff.diffCount} فرق · PDF: ${pageDiff.pdfWordCount} كلمة / OCR: ${pageDiff.ocrWordCount} كلمة`
                                : `${pageDiff.diffCount} diffs · PDF: ${pageDiff.pdfWordCount}w / OCR: ${pageDiff.ocrWordCount}w`}
                            </span>
                          </div>
                          {pageDiff.differences.length === 0 ? (
                            <p className="text-xs text-[var(--ink-muted)]">
                              {isAr ? 'لا توجد فروق بين طبقة PDF ونسخ OCR.' : 'No differences between PDF layer and OCR.'}
                            </p>
                          ) : (
                            <ul className="space-y-1 max-h-44 overflow-y-auto text-xs divide-y divide-[var(--border-subtle)]/60">
                              {pageDiff.differences.map((d, dIdx) => (
                                <li key={dIdx} className="pt-1 flex flex-wrap items-center gap-2">
                                  <span className="font-mono-num text-[10px] text-[var(--ink-muted)]">
                                    #{dIdx + 1}
                                  </span>
                                  {d.kind === 'changed' ? (
                                    <>
                                      <span className="text-[var(--status-danger)] line-through">
                                        {d.pdfWord}
                                      </span>
                                      <span className="text-[var(--ink-muted)]">←</span>
                                      <span className="text-[var(--accent-emerald)] font-medium">
                                        {d.ocrWord}
                                      </span>
                                    </>
                                  ) : d.kind === 'removed' ? (
                                    <span className="text-[var(--status-danger)]">
                                      {isAr ? `حُذف من PDF: ${d.pdfWord}` : `Removed from PDF: ${d.pdfWord}`}
                                    </span>
                                  ) : (
                                    <span className="text-[var(--accent-emerald)]">
                                      {isAr ? `أُضيف في OCR: ${d.ocrWord}` : `Added in OCR: ${d.ocrWord}`}
                                    </span>
                                  )}
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

              {/* Indexed Chunks with Printed Page Locator & Per-Chunk Quality Score */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-[var(--ink-primary)] flex items-center gap-1.5">
                    <FileText className="w-4 h-4 text-[var(--accent-emerald)]" />
                    {isAr
                      ? `المقاطع النصية الموثقة (${detail.chunks.length})`
                      : `Indexed Chunks (${detail.chunks.length})`}
                  </h3>
                </div>
                {detail.chunks.length === 0 ? (
                  <p className="text-xs text-[var(--ink-muted)]">
                    {isAr ? 'لم تُستخرج مقاطع محتوى لهذا المصدر بعد.' : 'No content chunks extracted yet.'}
                  </p>
                ) : (
                  <div className="space-y-3">
                    {detail.chunks.map((ch) => {
                      const isWeakChunk = ch.qualityScore < WEAK_QUALITY_THRESHOLD;
                      const printedLabel = formatPrintedPageLabel(ch, isAr);
                      return (
                        <article
                          key={ch.id}
                          className={`p-4 rounded-lg bg-[var(--bg-canvas)] border space-y-2 ${
                            isWeakChunk
                              ? 'border-[var(--status-danger)]/50'
                              : 'border-[var(--border-subtle)]'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <div className="flex flex-wrap items-center gap-2 font-mono-num text-[var(--accent-gold)]">
                              <span>
                                #{ch.chunkIndex + 1} · {printedLabel}
                              </span>
                              <span className="font-sans text-[11px] text-[var(--ink-muted)]">
                                {ch.extractionMethod === 'ocr_transcribed'
                                  ? isAr
                                    ? '(ocr_transcribed · نسخ OCR حرفي)'
                                    : '(ocr_transcribed · Literal OCR)'
                                  : ch.extractionMethod === 'page_image_ocr'
                                    ? isAr
                                      ? '(OCR صورة)'
                                      : '(Page Image OCR)'
                                    : ch.extractionMethod === 'manual'
                                      ? isAr
                                        ? '(إدخال يدوي)'
                                        : '(Manual)'
                                      : isAr
                                        ? '(طبقة نص)'
                                        : '(Text Layer)'}
                              </span>
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              {ch.chapterTitle && (
                                <span className="font-sans text-[var(--ink-secondary)]">
                                  {ch.chapterTitle}
                                </span>
                              )}
                              <span
                                className={`font-mono-num font-semibold text-[11px] ${
                                  isWeakChunk
                                    ? 'text-[var(--status-danger)]'
                                    : ch.qualityScore >= 80
                                      ? 'text-[var(--accent-emerald)]'
                                      : 'text-[var(--accent-gold)]'
                                }`}
                              >
                                {isAr ? `الجودة: ${ch.qualityScore}%` : `Quality: ${ch.qualityScore}%`}
                              </span>
                            </div>
                          </div>

                          {ch.qualityFlags && ch.qualityFlags.length > 0 && (
                            <div className="text-[11px] text-[var(--status-danger)]">
                              {isAr ? 'ملاحظات الجودة: ' : 'Quality flags: '}
                              {ch.qualityFlags
                                .map((f) => QUALITY_FLAG_LABELS[locale][f] ?? f)
                                .join(isAr ? ' · ' : ' · ')}
                            </div>
                          )}

                          <p className="font-quote text-base leading-loose text-[var(--ink-primary)] whitespace-pre-line">
                            {ch.originalText}
                          </p>
                        </article>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      </div>

      {/* Safe Deletion Impact Modal (preview_source_deletion_impact -> delete_source_with_edge_cleanup) */}
      {deleteImpact && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
          <div className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-xl max-w-lg w-full p-6 space-y-4">
            <div className="flex items-start gap-3">
              <AlertTriangle className="w-5 h-5 text-[var(--status-danger)] shrink-0 mt-0.5" />
              <div className="space-y-1">
                <h3 className="font-display text-xl font-bold text-[var(--ink-primary)]">
                  {isAr ? 'تأكيد الحذف الآمن للمصدر' : 'Confirm Safe Source Deletion'}
                </h3>
                <p className="text-sm text-[var(--ink-secondary)]">
                  {isAr
                    ? `أنت على وشك حذف «${deleteImpact.sourceTitle}» مع جميع مقاطعه وفهارسه.`
                    : `You are about to delete "${deleteImpact.sourceTitle}" and all its indexed chunks.`}
                </p>
              </div>
            </div>

            {deleteImpact.orphanedEdges.length > 0 ? (
              <div className="p-3.5 rounded-lg bg-[var(--status-warn-soft)] border border-[var(--status-warn)]/30 space-y-2">
                <p className="text-xs font-semibold text-[var(--status-warn)]">
                  {isAr
                    ? `تنبيه معرفي: يشكّل هذا المصدر الدليل الوحيد لـ ${deleteImpact.orphanedEdges.length} علاقة في الشبكة المعرفية، وسيتم حذفها ذريًا وتوثيق ذلك في سجل التدقيق:`
                    : `Warning: This source is the sole evidence for ${deleteImpact.orphanedEdges.length} graph edge(s), which will be cleaned up atomically:`}
                </p>
                <ul className="space-y-1.5 text-xs text-[var(--ink-primary)]">
                  {deleteImpact.orphanedEdges.map((e) => (
                    <li key={e.edgeId} className="p-2 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)]">
                      <span className="font-medium">
                        {e.fromTopicName} ↔ {e.toTopicName}
                      </span>{' '}
                      · <span className="text-[var(--accent-gold)]">{RELATION_LABELS[locale][e.relationType]}</span>
                      <div className="text-[11px] text-[var(--ink-secondary)] mt-0.5">{e.rationale}</div>
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <p className="text-xs text-[var(--ink-secondary)] bg-[var(--bg-subtle)] p-3 rounded-md">
                {isAr
                  ? 'لا توجد علاقات معرفية ستفقد دليلها الوحيد بحذف هذا المصدر؛ جميع العلاقات المشتركة ستبقى سليمة بأدلتها من المصادر الأخرى.'
                  : 'No knowledge graph edges will lose their sole evidence upon deleting this source.'}
              </p>
            )}

            {deleteError && (
              <div className="p-3 rounded-md bg-[var(--status-danger-soft)] border border-[var(--status-danger)]/30 text-xs text-[var(--status-danger)]">
                {deleteError}
              </div>
            )}

            <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-[var(--border-subtle)]">
              <button
                type="button"
                onClick={() => {
                  setDeleteImpact(null);
                  setDeleteError(null);
                }}
                className="px-4 py-2 text-xs font-medium rounded-md border border-[var(--border-subtle)] cursor-pointer"
              >
                {isAr ? 'تراجع' : 'Cancel'}
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => void handleConfirmDelete()}
                className="px-4 py-2 text-xs font-medium rounded-md bg-[var(--status-danger)] text-white disabled:opacity-60 cursor-pointer"
              >
                {deleting
                  ? isAr
                    ? 'جاري الحذف الذري...'
                    : 'Deleting...'
                  : isAr
                    ? 'تأكيد الحذف وتنظيف الأدلة'
                    : 'Confirm Atomic Delete'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
