import React, { useMemo, useState } from 'react';
import {
  FolderTree,
  Plus,
  Trash2,
  MoveRight,
  Edit3,
  BookOpen,
  ChevronLeft,
  ChevronDown,
} from 'lucide-react';
import { apiRequest } from '../lib/api';
import { LEVEL_TYPE_LABELS } from '../i18n/messages';
import type { AcademicLevelType, AcademicNode, Locale, SourceRecord } from '../shared/types';

interface AcademicHierarchyViewProps {
  locale: Locale;
  nodes: AcademicNode[];
  sources: SourceRecord[];
  onRefresh: () => Promise<void>;
  onOpenSource: (sourceId: string) => void;
}

const LEVELS: AcademicLevelType[] = [
  'institution',
  'discipline',
  'branch',
  'year',
  'stage',
  'course',
  'unit',
  'topic',
];

export const AcademicHierarchyView: React.FC<AcademicHierarchyViewProps> = ({
  locale,
  nodes,
  sources,
  onRefresh,
  onOpenSource,
}) => {
  const isAr = locale === 'ar';
  const [selectedId, setSelectedId] = useState<string | null>(nodes[0]?.id ?? null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [newTitle, setNewTitle] = useState('');
  const [newLevel, setNewLevel] = useState<AcademicLevelType>('discipline');
  const [newParentId, setNewParentId] = useState<string>('');
  const [newDescription, setNewDescription] = useState('');
  const [editTitle, setEditTitle] = useState('');
  const [moveTargetId, setMoveTargetId] = useState<string>('');
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const selectedNode = useMemo(
    () => nodes.find((n) => n.id === selectedId) ?? nodes[0] ?? null,
    [nodes, selectedId]
  );

  const childrenMap = useMemo(() => {
    const map = new Map<string | null, AcademicNode[]>();
    for (const n of nodes) {
      const key = n.parentId ?? null;
      const arr = map.get(key) ?? [];
      arr.push(n);
      map.set(key, arr);
    }
    return map;
  }, [nodes]);

  const linkedSources = useMemo(() => {
    if (!selectedNode) return [];
    const descendants = new Set<string>([selectedNode.id]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const n of nodes) {
        if (n.parentId && descendants.has(n.parentId) && !descendants.has(n.id)) {
          descendants.add(n.id);
          changed = true;
        }
      }
    }
    return sources.filter((s) => s.academicNodeIds?.some((id) => descendants.has(id)));
  }, [nodes, selectedNode, sources]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{ node: AcademicNode }>('/api/academic-nodes', {
        method: 'POST',
        body: {
          title: newTitle.trim(),
          levelType: newLevel,
          parentId: newParentId || null,
          description: newDescription.trim() || null,
        },
      });
      setNewTitle('');
      setNewDescription('');
      setSelectedId(res.node.id);
      setFeedback({ type: 'ok', text: isAr ? 'تمت إضافة العقدة الأكاديمية بنجاح' : 'Node created' });
      await onRefresh();
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'تعذرت الإضافة',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleRename = async () => {
    if (!selectedNode || !editTitle.trim()) return;
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest(`/api/academic-nodes/${selectedNode.id}`, {
        method: 'PATCH',
        body: { title: editTitle.trim() },
      });
      setEditTitle('');
      setFeedback({ type: 'ok', text: isAr ? 'تم تحديث الاسم' : 'Renamed successfully' });
      await onRefresh();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'فشل التحديث' });
    } finally {
      setBusy(false);
    }
  };

  const handleMoveBranch = async () => {
    if (!selectedNode) return;
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest(`/api/academic-nodes/${selectedNode.id}`, {
        method: 'PATCH',
        body: { parentId: moveTargetId === '__ROOT__' ? null : moveTargetId || null },
      });
      setMoveTargetId('');
      setFeedback({
        type: 'ok',
        text: isAr
          ? 'تم نقل الفرع وتحديث جذر البرنامج (program_root_id) لجميع الأبناء والأحفاد تلقائيًا'
          : 'Branch moved and program_root_id propagated to all descendants',
      });
      await onRefresh();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'تعذر النقل' });
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (nodeId: string) => {
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest(`/api/academic-nodes/${nodeId}`, { method: 'DELETE' });
      setSelectedId(null);
      setFeedback({ type: 'ok', text: isAr ? 'تم حذف العقدة وفروعها' : 'Subtree deleted' });
      await onRefresh();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'فشل الحذف' });
    } finally {
      setBusy(false);
    }
  };

  const renderTree = (parentId: string | null, depth = 0): React.ReactNode => {
    const list = childrenMap.get(parentId) ?? [];
    return list.map((node) => {
      const kids = childrenMap.get(node.id) ?? [];
      const isOpen = expanded[node.id] ?? depth < 2;
      const isSelected = selectedNode?.id === node.id;

      return (
        <div key={node.id}>
          <div
            className={`flex items-center justify-between gap-2 py-2 px-2.5 rounded-md text-sm transition-colors cursor-pointer ${
              isSelected
                ? 'bg-[var(--accent-emerald-soft)] text-[var(--accent-emerald)] font-medium'
                : 'hover:bg-[var(--bg-subtle)] text-[var(--ink-primary)]'
            }`}
            style={{ paddingInlineStart: `${depth * 18 + 10}px` }}
            onClick={() => {
              setSelectedId(node.id);
              setEditTitle(node.title);
            }}
          >
            <div className="flex items-center gap-1.5 min-w-0">
              {kids.length > 0 ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setExpanded((prev) => ({ ...prev, [node.id]: !isOpen }));
                  }}
                  className="p-0.5 text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  {isOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronLeft className="w-3.5 h-3.5" />}
                </button>
              ) : (
                <span className="w-4 inline-block" />
              )}
              <span className="truncate">{node.title}</span>
              <span className="text-[11px] text-[var(--ink-muted)] shrink-0">
                · {LEVEL_TYPE_LABELS[locale][node.levelType]}
              </span>
            </div>
            {(node.sourceCount ?? 0) > 0 && (
              <span className="text-xs font-mono-num text-[var(--accent-gold)] shrink-0">
                {node.sourceCount}
              </span>
            )}
          </div>
          {kids.length > 0 && isOpen && <div>{renderTree(node.id, depth + 1)}</div>}
        </div>
      );
    });
  };

  return (
    <div className="space-y-6">
      {feedback && (
        <div
          className={`p-3 rounded-md text-sm border ${
            feedback.type === 'ok'
              ? 'bg-[var(--accent-emerald-soft)] border-[var(--accent-emerald)]/30 text-[var(--accent-emerald)]'
              : 'bg-[var(--status-danger-soft)] border-[var(--status-danger)]/30 text-[var(--status-danger)]'
          }`}
        >
          {feedback.text}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Tree Panel */}
        <section className="lg:col-span-7 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg overflow-hidden">
          <div className="px-5 py-4 border-b border-[var(--border-subtle)] flex items-center justify-between">
            <div className="flex items-center gap-2">
              <FolderTree className="w-4 h-4 text-[var(--accent-emerald)]" />
              <h2 className="font-display text-xl font-bold">
                {isAr ? 'الهيكل الأكاديمي متعدد البرامج' : 'Multi-Program Academic Tree'}
              </h2>
            </div>
            <span className="text-xs font-mono-num text-[var(--ink-muted)]">
              {nodes.length} {isAr ? 'عقدة' : 'nodes'}
            </span>
          </div>
          <div className="p-3 max-h-[540px] overflow-y-auto space-y-0.5">
            {nodes.length === 0 ? (
              <p className="p-6 text-center text-sm text-[var(--ink-muted)]">
                {isAr ? 'أضف أول برنامج أو تخصص من النموذج المقابل.' : 'Create your first program node.'}
              </p>
            ) : (
              renderTree(null, 0)
            )}
          </div>
        </section>

        {/* Inspector + Create Panel */}
        <div className="lg:col-span-5 space-y-5">
          {/* Selected Node Controls */}
          {selectedNode && (
            <section className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg p-5 space-y-4">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <span className="text-[11px] text-[var(--accent-gold)] font-medium">
                    {LEVEL_TYPE_LABELS[locale][selectedNode.levelType]}
                  </span>
                  <h3 className="font-display text-xl font-bold text-[var(--ink-primary)]">
                    {selectedNode.title}
                  </h3>
                  {selectedNode.description && (
                    <p className="text-xs text-[var(--ink-secondary)] mt-1">
                      {selectedNode.description}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleDelete(selectedNode.id)}
                  className="p-1.5 text-[var(--status-danger)] hover:bg-[var(--status-danger-soft)] rounded-md cursor-pointer"
                  title={isAr ? 'حذف العقدة وفروعها' : 'Delete node'}
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>

              {/* Rename */}
              <div className="flex gap-2">
                <input
                  type="text"
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  placeholder={isAr ? 'تعديل الاسم...' : 'Rename node...'}
                  className="flex-1 px-3 py-1.5 text-sm rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
                />
                <button
                  type="button"
                  disabled={busy || !editTitle.trim()}
                  onClick={() => void handleRename()}
                  className="px-3 py-1.5 text-xs font-medium rounded-md border border-[var(--border-strong)] hover:bg-[var(--bg-subtle)] flex items-center gap-1 cursor-pointer"
                >
                  <Edit3 className="w-3.5 h-3.5" />
                  {isAr ? 'حفظ' : 'Save'}
                </button>
              </div>

              {/* Move Branch (Tests Cycle Prevention + Program Root Propagation) */}
              <div className="space-y-1.5 pt-2 border-t border-[var(--border-subtle)]">
                <label className="block text-xs font-medium text-[var(--ink-secondary)]">
                  {isAr
                    ? 'نقل هذا الفرع تحت عقدة أخرى (يحمي من الدورات ويرحّل جذر البرنامج)'
                    : 'Move branch under another parent (cycle-safe)'}
                </label>
                <div className="flex gap-2">
                  <select
                    value={moveTargetId}
                    onChange={(e) => setMoveTargetId(e.target.value)}
                    className="flex-1 px-2.5 py-1.5 text-xs rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
                  >
                    <option value="">{isAr ? '— اختر الأب الجديد —' : '— Select new parent —'}</option>
                    <option value="__ROOT__">{isAr ? 'جعله برنامجًا جذريًا مستقلًا' : 'Make Root Program'}</option>
                    {nodes
                      .filter((n) => n.id !== selectedNode.id)
                      .map((n) => (
                        <option key={n.id} value={n.id}>
                          {n.title} ({LEVEL_TYPE_LABELS[locale][n.levelType]})
                        </option>
                      ))}
                  </select>
                  <button
                    type="button"
                    disabled={busy || !moveTargetId}
                    onClick={() => void handleMoveBranch()}
                    className="px-3 py-1.5 text-xs font-medium rounded-md bg-[var(--accent-emerald)] text-white disabled:opacity-50 flex items-center gap-1 cursor-pointer"
                  >
                    <MoveRight className="w-3.5 h-3.5" />
                    {isAr ? 'نقل' : 'Move'}
                  </button>
                </div>
              </div>

              {/* Linked Sources in Subtree */}
              <div className="space-y-2 pt-2 border-t border-[var(--border-subtle)]">
                <div className="text-xs font-medium text-[var(--ink-secondary)] flex items-center gap-1.5">
                  <BookOpen className="w-3.5 h-3.5 text-[var(--accent-emerald)]" />
                  {isAr
                    ? `المصادر المرتبطة بهذا الفرع (${linkedSources.length})`
                    : `Linked Sources in Branch (${linkedSources.length})`}
                </div>
                {linkedSources.length === 0 ? (
                  <p className="text-xs text-[var(--ink-muted)]">
                    {isAr ? 'لا توجد مصادر مرتبطة بهذا الفرع حاليًا.' : 'No linked sources yet.'}
                  </p>
                ) : (
                  <div className="space-y-1 max-h-40 overflow-y-auto">
                    {linkedSources.map((src) => (
                      <button
                        key={src.id}
                        type="button"
                        onClick={() => onOpenSource(src.id)}
                        className="w-full text-start text-xs px-2.5 py-1.5 rounded bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)] text-[var(--ink-primary)] truncate cursor-pointer"
                      >
                        {src.title}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </section>
          )}

          {/* Add New Academic Node Form */}
          <form
            onSubmit={handleCreate}
            className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg p-5 space-y-3"
          >
            <h3 className="font-display text-lg font-bold text-[var(--ink-primary)] flex items-center gap-1.5">
              <Plus className="w-4 h-4 text-[var(--accent-emerald)]" />
              {isAr ? 'إضافة برنامج أو عقدة جديدة' : 'Add Academic Node'}
            </h3>
            <div>
              <label className="block text-xs text-[var(--ink-secondary)] mb-1">
                {isAr ? 'العنوان' : 'Title'}
              </label>
              <input
                type="text"
                required
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder={isAr ? 'مثال: معهد الدراسات العليا / فقه المعاملات' : 'e.g., Usul al-Fiqh'}
                className="w-full px-3 py-2 text-sm rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
              />
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="block text-xs text-[var(--ink-secondary)] mb-1">
                  {isAr ? 'المستوى الهرمي' : 'Level Type'}
                </label>
                <select
                  value={newLevel}
                  onChange={(e) => setNewLevel(e.target.value as AcademicLevelType)}
                  className="w-full px-2.5 py-2 text-xs rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
                >
                  {LEVELS.map((lvl) => (
                    <option key={lvl} value={lvl}>
                      {LEVEL_TYPE_LABELS[locale][lvl]}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs text-[var(--ink-secondary)] mb-1">
                  {isAr ? 'يندرج تحت' : 'Parent Node'}
                </label>
                <select
                  value={newParentId}
                  onChange={(e) => setNewParentId(e.target.value)}
                  className="w-full px-2.5 py-2 text-xs rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
                >
                  <option value="">{isAr ? 'جذر برنامج جديد' : 'New Root Program'}</option>
                  {nodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.title}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div>
              <label className="block text-xs text-[var(--ink-secondary)] mb-1">
                {isAr ? 'وصف مختصر (اختياري)' : 'Description (optional)'}
              </label>
              <input
                type="text"
                value={newDescription}
                onChange={(e) => setNewDescription(e.target.value)}
                className="w-full px-3 py-1.5 text-sm rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
              />
            </div>
            <button
              type="submit"
              disabled={busy}
              className="w-full py-2 text-sm font-medium rounded-md bg-[var(--accent-emerald)] hover:bg-[var(--accent-emerald-hover)] text-white disabled:opacity-50 cursor-pointer"
            >
              {isAr ? 'إضافة إلى الهيكل' : 'Add to Tree'}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
};
