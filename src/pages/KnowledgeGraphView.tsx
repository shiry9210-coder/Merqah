import React, { useEffect, useMemo, useState } from 'react';
import {
  Network,
  BookMarked,
  BookText,
  Check,
  X,
  Plus,
  Quote,
  Sparkles,
  Scale,
  Trash2,
} from 'lucide-react';
import { apiRequest } from '../lib/api';
import { RELATION_LABELS, STANCE_LABELS } from '../i18n/messages';
import type {
  ConceptGlossaryItem,
  Locale,
  RelationType,
  SourceChunk,
  SourceRecord,
  TopicEdge,
  TopicRecord,
  TopicSourceMention,
} from '../shared/types';

interface KnowledgeGraphViewProps {
  locale: Locale;
  sources: SourceRecord[];
  initialSelectedTopicId: string | null;
  onClearInitialTopic: () => void;
  onOpenSource: (sourceId: string) => void;
}

export const KnowledgeGraphView: React.FC<KnowledgeGraphViewProps> = ({
  locale,
  sources,
  initialSelectedTopicId,
  onClearInitialTopic,
  onOpenSource,
}) => {
  const isAr = locale === 'ar';
  const [subTab, setSubTab] = useState<'topics' | 'graph' | 'glossary'>('topics');
  const [topics, setTopics] = useState<TopicRecord[]>([]);
  const [edges, setEdges] = useState<TopicEdge[]>([]);
  const [glossary, setGlossary] = useState<ConceptGlossaryItem[]>([]);
  const [selectedTopicId, setSelectedTopicId] = useState<string | null>(initialSelectedTopicId);
  const [topicDetail, setTopicDetail] = useState<{
    topic: TopicRecord;
    subtopics: TopicRecord[];
    mentions: TopicSourceMention[];
    edges: TopicEdge[];
    glossary: ConceptGlossaryItem[];
  } | null>(null);

  // Graph controls
  const [relationFilter, setRelationFilter] = useState<string>('all');
  const [selectedEdge, setSelectedEdge] = useState<TopicEdge | null>(null);

  // Create Evidence-Backed Edge modal
  const [showEdgeForm, setShowEdgeForm] = useState(false);
  const [edgeFrom, setEdgeFrom] = useState('');
  const [edgeTo, setEdgeTo] = useState('');
  const [edgeType, setEdgeType] = useState<RelationType>('related_topic');
  const [edgeRationale, setEdgeRationale] = useState('');
  const [edgeEvidenceSourceId, setEdgeEvidenceSourceId] = useState('');
  const [edgeSourceChunks, setEdgeSourceChunks] = useState<SourceChunk[]>([]);
  const [edgeEvidenceChunkId, setEdgeEvidenceChunkId] = useState('');

  // Create Glossary form
  const [term, setTerm] = useState('');
  const [termDef, setTermDef] = useState('');
  const [termSourceId, setTermSourceId] = useState('');
  const [glossaryQuery, setGlossaryQuery] = useState('');
  const [feedback, setFeedback] = useState<string | null>(null);

  const loadAll = async () => {
    const [gRes, glRes] = await Promise.all([
      apiRequest<{ nodes: TopicRecord[]; edges: TopicEdge[] }>('/api/graph'),
      apiRequest<{ glossary: ConceptGlossaryItem[] }>('/api/glossary'),
    ]);
    setTopics(gRes.nodes);
    setEdges(gRes.edges);
    setGlossary(glRes.glossary);
    if (!selectedTopicId && gRes.nodes.length > 0) {
      setSelectedTopicId(gRes.nodes[0].id);
    }
  };

  useEffect(() => {
    void loadAll();
  }, []);

  useEffect(() => {
    if (initialSelectedTopicId) {
      setSelectedTopicId(initialSelectedTopicId);
      setSubTab('topics');
      onClearInitialTopic();
    }
  }, [initialSelectedTopicId, onClearInitialTopic]);

  useEffect(() => {
    if (!selectedTopicId) {
      setTopicDetail(null);
      return;
    }
    apiRequest<{
      topic: TopicRecord;
      subtopics: TopicRecord[];
      mentions: TopicSourceMention[];
      edges: TopicEdge[];
      glossary: ConceptGlossaryItem[];
    }>(`/api/topics/${selectedTopicId}`)
      .then(setTopicDetail)
      .catch(() => setTopicDetail(null));
  }, [selectedTopicId]);

  useEffect(() => {
    if (!edgeEvidenceSourceId) {
      setEdgeSourceChunks([]);
      setEdgeEvidenceChunkId('');
      return;
    }
    apiRequest<{ chunks: SourceChunk[] }>(`/api/library/sources/${edgeEvidenceSourceId}`)
      .then((res) => {
        setEdgeSourceChunks(res.chunks);
        setEdgeEvidenceChunkId(res.chunks[0]?.id ?? '');
      })
      .catch(() => setEdgeSourceChunks([]));
  }, [edgeEvidenceSourceId]);

  const handleVerifyMention = async (mentionId: string, status: 'user_verified' | 'rejected') => {
    await apiRequest(`/api/topics/mentions/${mentionId}`, {
      method: 'PATCH',
      body: { verificationStatus: status },
    });
    if (selectedTopicId) {
      const refreshed = await apiRequest<typeof topicDetail>(`/api/topics/${selectedTopicId}`);
      setTopicDetail(refreshed);
    }
    await loadAll();
  };

  const handleCreateEdge = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    try {
      await apiRequest('/api/topics/edges', {
        method: 'POST',
        body: {
          fromTopicId: edgeFrom,
          toTopicId: edgeTo,
          relationType: edgeType,
          rationale: edgeRationale,
          evidence: [{ sourceId: edgeEvidenceSourceId, chunkId: edgeEvidenceChunkId }],
        },
      });
      setShowEdgeForm(false);
      setEdgeRationale('');
      setFeedback(isAr ? 'تم إنشاء العلاقة المعرفية وتوثيقها بالدليل المقطعي.' : 'Evidence-backed edge created.');
      await loadAll();
      if (selectedTopicId) {
        const refreshed = await apiRequest<typeof topicDetail>(`/api/topics/${selectedTopicId}`);
        setTopicDetail(refreshed);
      }
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'تعذر إنشاء العلاقة');
    }
  };

  const handleDeleteEdge = async (edgeId: string) => {
    setFeedback(null);
    try {
      await apiRequest(`/api/topics/edges/${edgeId}`, { method: 'DELETE' });
      setSelectedEdge(null);
      setFeedback(isAr ? 'تم حذف العلاقة وأدلتها بنجاح.' : 'Edge and its evidence deleted.');
      await loadAll();
      if (selectedTopicId) {
        const refreshed = await apiRequest<typeof topicDetail>(`/api/topics/${selectedTopicId}`);
        setTopicDetail(refreshed);
      }
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : isAr ? 'تعذر حذف العلاقة' : 'Could not delete edge');
    }
  };

  const handleDeleteEvidence = async (edgeId: string, chunkId: string) => {
    setFeedback(null);
    try {
      const res = await apiRequest<{ deleted: boolean; edgeDeleted: boolean; remainingEvidenceCount: number }>(
        `/api/topics/edges/${edgeId}/evidence/${chunkId}`,
        { method: 'DELETE' }
      );
      if (res.edgeDeleted) {
        setSelectedEdge(null);
        setFeedback(
          isAr
            ? 'كان هذا الدليل الوحيد للعلاقة، لذا تم حذف الدليل وتنظيف العلاقة ذريًا.'
            : 'Sole evidence removed; edge cleaned up atomically.'
        );
      } else {
        setSelectedEdge((prev) =>
          prev && prev.id === edgeId
            ? { ...prev, evidence: (prev.evidence ?? []).filter((e) => e.chunkId !== chunkId) }
            : prev
        );
        setFeedback(isAr ? 'تم حذف الدليل من العلاقة بنجاح.' : 'Evidence removed from edge.');
      }
      await loadAll();
      if (selectedTopicId) {
        const refreshed = await apiRequest<typeof topicDetail>(`/api/topics/${selectedTopicId}`);
        setTopicDetail(refreshed);
      }
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : isAr ? 'تعذر حذف الدليل' : 'Could not delete evidence');
    }
  };

  const handleAddGlossary = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!term.trim() || !termDef.trim() || !termSourceId) return;
    await apiRequest('/api/glossary', {
      method: 'POST',
      body: {
        term: term.trim(),
        definitionText: termDef.trim(),
        sourceId: termSourceId,
        topicId: selectedTopicId,
      },
    });
    setTerm('');
    setTermDef('');
    await loadAll();
  };

  // Layout graph nodes cleanly on a balanced radial ellipse for SVG canvas
  const filteredEdges = useMemo(
    () => (relationFilter === 'all' ? edges : edges.filter((e) => e.relationType === relationFilter)),
    [edges, relationFilter]
  );

  const nodePositions = useMemo(() => {
    const pos = new Map<string, { x: number; y: number }>();
    const cx = 360;
    const cy = 220;
    const rx = Math.min(245, 130 + topics.length * 14);
    const ry = Math.min(155, 100 + topics.length * 8);
    topics.forEach((t, i) => {
      if (topics.length === 1) {
        pos.set(t.id, { x: cx, y: cy });
      } else {
        const angle = (2 * Math.PI * i) / topics.length - Math.PI / 2;
        pos.set(t.id, {
          x: cx + rx * Math.cos(angle),
          y: cy + ry * Math.sin(angle),
        });
      }
    });
    return pos;
  }, [topics]);

  const edgeColor = (type: RelationType) => {
    switch (type) {
      case 'apparent_divergence':
        return 'var(--status-danger)';
      case 'topic_match':
        return 'var(--accent-emerald)';
      case 'concept_similarity':
        return 'var(--accent-gold)';
      default:
        return 'var(--ink-secondary)';
    }
  };

  const filteredGlossary = useMemo(() => {
    if (!glossaryQuery.trim()) return glossary;
    const q = glossaryQuery.trim().toLowerCase();
    return glossary.filter(
      (g) => g.term.toLowerCase().includes(q) || g.definitionText.toLowerCase().includes(q)
    );
  }, [glossary, glossaryQuery]);

  return (
    <div className="space-y-5">
      {/* Sub-navigation tabs */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-3">
        <div className="flex items-center gap-5">
          {[
            { id: 'topics' as const, label: isAr ? 'الموضوعات وصفحة الموضوع' : 'Topics & Topic Page', icon: BookMarked },
            { id: 'graph' as const, label: isAr ? 'الشبكة المعرفية التفاعلية' : 'Knowledge Graph', icon: Network },
            { id: 'glossary' as const, label: isAr ? 'معجم المصطلحات' : 'Concepts Glossary', icon: BookText },
          ].map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setSubTab(t.id)}
                className={`pb-2 text-sm font-medium border-b-2 flex items-center gap-1.5 transition-colors cursor-pointer ${
                  subTab === t.id
                    ? 'border-[var(--accent-emerald)] text-[var(--accent-emerald)]'
                    : 'border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                }`}
              >
                <Icon className="w-4 h-4" />
                {t.label}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={() => setShowEdgeForm((v) => !v)}
          className="px-3 py-1.5 text-xs font-medium rounded-md border border-[var(--border-strong)] hover:bg-[var(--bg-subtle)] flex items-center gap-1.5 cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5 text-[var(--accent-emerald)]" />
          {isAr ? 'ربط موضوعين بدليل' : 'Link Topics with Evidence'}
        </button>
      </div>

      {feedback && (
        <div className="p-3 rounded-md bg-[var(--accent-emerald-soft)] text-sm text-[var(--accent-emerald)]">
          {feedback}
        </div>
      )}

      {/* Evidence-Backed Edge Creation Form */}
      {showEdgeForm && (
        <form
          onSubmit={handleCreateEdge}
          className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg p-5 space-y-3"
        >
          <div className="flex items-center justify-between">
            <h3 className="font-display text-lg font-bold">
              {isAr
                ? 'إنشاء علاقة معرفية موثّقة بدليل مقطعي إلزامي'
                : 'Create Evidence-Backed Knowledge Edge'}
            </h3>
            <button type="button" onClick={() => setShowEdgeForm(false)} className="cursor-pointer">
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <select
              required
              value={edgeFrom}
              onChange={(e) => setEdgeFrom(e.target.value)}
              className="px-3 py-2 text-xs rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
            >
              <option value="">{isAr ? 'الموضوع الأول *' : 'Topic A *'}</option>
              {topics.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.canonicalName}
                </option>
              ))}
            </select>
            <select
              required
              value={edgeTo}
              onChange={(e) => setEdgeTo(e.target.value)}
              className="px-3 py-2 text-xs rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
            >
              <option value="">{isAr ? 'الموضوع الثاني *' : 'Topic B *'}</option>
              {topics
                .filter((t) => t.id !== edgeFrom)
                .map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.canonicalName}
                  </option>
                ))}
            </select>
            <select
              value={edgeType}
              onChange={(e) => setEdgeType(e.target.value as RelationType)}
              className="px-3 py-2 text-xs rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
            >
              {(Object.keys(RELATION_LABELS[locale]) as RelationType[]).map((rt) => (
                <option key={rt} value={rt}>
                  {RELATION_LABELS[locale][rt]}
                </option>
              ))}
            </select>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <select
              required
              value={edgeEvidenceSourceId}
              onChange={(e) => setEdgeEvidenceSourceId(e.target.value)}
              className="px-3 py-2 text-xs rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
            >
              <option value="">{isAr ? 'المصدر الدليل *' : 'Evidence Source *'}</option>
              {sources.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.title}
                </option>
              ))}
            </select>
            <select
              required
              value={edgeEvidenceChunkId}
              onChange={(e) => setEdgeEvidenceChunkId(e.target.value)}
              className="px-3 py-2 text-xs rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
            >
              <option value="">{isAr ? 'المقطع الدليل *' : 'Evidence Chunk *'}</option>
              {edgeSourceChunks.map((ch) => (
                <option key={ch.id} value={ch.id}>
                  #{ch.chunkIndex + 1} ({ch.locatorDisplay}) — {ch.originalText.slice(0, 60)}...
                </option>
              ))}
            </select>
          </div>
          <input
            type="text"
            required
            value={edgeRationale}
            onChange={(e) => setEdgeRationale(e.target.value)}
            placeholder={isAr ? 'تعليل العلاقة أو وجه التباين الظاهري...' : 'Rationale for this relation...'}
            className="w-full px-3 py-2 text-sm rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
          />
          <button
            type="submit"
            className="px-4 py-2 text-xs font-medium rounded-md bg-[var(--accent-emerald)] text-white cursor-pointer"
          >
            {isAr ? 'حفظ العلاقة الموثقة' : 'Save Evidence-Backed Edge'}
          </button>
        </form>
      )}

      {/* TAB 1: TOPICS & STANDALONE TOPIC PAGE */}
      {subTab === 'topics' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <aside className="lg:col-span-4 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-[var(--border-subtle)] text-xs font-semibold text-[var(--ink-secondary)]">
              {isAr ? `دليل الموضوعات (${topics.length})` : `Topics Directory (${topics.length})`}
            </div>
            {topics.length === 0 ? (
              <p className="p-6 text-center text-sm text-[var(--ink-muted)]">
                {isAr ? 'لا توجد موضوعات مستخرجة بعد.' : 'No topics extracted yet.'}
              </p>
            ) : (
              <div className="divide-y divide-[var(--border-subtle)] max-h-[640px] overflow-y-auto">
                {topics.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setSelectedTopicId(t.id)}
                    className={`w-full text-start px-4 py-3 transition-colors cursor-pointer ${
                      selectedTopicId === t.id
                        ? 'bg-[var(--accent-emerald-soft)]'
                        : 'hover:bg-[var(--bg-subtle)]/60'
                    }`}
                  >
                    <div className="text-sm font-semibold text-[var(--ink-primary)]">
                      {t.canonicalName}
                    </div>
                    <div className="text-[11px] font-mono-num text-[var(--accent-gold)] mt-0.5">
                      {t.sourceCount ?? 0} {isAr ? 'مصدر' : 'sources'} · {t.mentionCount ?? 0}{' '}
                      {isAr ? 'موضع موثق' : 'mentions'}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </aside>

          <section className="lg:col-span-8 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg p-6 space-y-6">
            {!topicDetail ? (
              <div className="p-10 text-center text-sm text-[var(--ink-muted)]">
                {isAr ? 'اختر موضوعًا لاستعراض صفحته العلمية الكاملة.' : 'Select a topic to inspect its standalone page.'}
              </div>
            ) : (
              <>
                <div className="space-y-2 border-b border-[var(--border-subtle)] pb-4">
                  <div className="text-xs text-[var(--accent-gold)] font-medium">
                    {isAr ? 'صفحة موضوع علمي مستقلة' : 'Standalone Scholarly Topic Page'}
                  </div>
                  <h2 className="font-display text-3xl font-bold text-[var(--ink-primary)]">
                    {topicDetail.topic.canonicalName}
                  </h2>
                  {topicDetail.topic.definition && (
                    <p className="text-sm text-[var(--ink-secondary)] leading-relaxed">
                      {topicDetail.topic.definition}
                    </p>
                  )}
                </div>

                {/* Agreements vs Apparent Divergences */}
                {(topicDetail.topic.agreementsSummary || topicDetail.topic.differencesSummary) && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {topicDetail.topic.agreementsSummary && (
                      <div className="p-4 rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-subtle)] space-y-1.5">
                        <div className="text-xs font-semibold text-[var(--accent-emerald)] flex items-center gap-1.5">
                          <Scale className="w-3.5 h-3.5" />
                          {isAr ? 'أوجه الاتفاق بين المصادر' : 'Cross-Source Agreements'}
                        </div>
                        <p className="text-xs text-[var(--ink-primary)] leading-relaxed">
                          {topicDetail.topic.agreementsSummary}
                        </p>
                      </div>
                    )}
                    {topicDetail.topic.differencesSummary && (
                      <div className="p-4 rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-subtle)] space-y-1.5">
                        <div className="text-xs font-semibold text-[var(--status-danger)] flex items-center gap-1.5">
                          <Scale className="w-3.5 h-3.5" />
                          {isAr ? 'مواضع الاختلاف والتباين الظاهري' : 'Apparent Divergences'}
                        </div>
                        <p className="text-xs text-[var(--ink-primary)] leading-relaxed">
                          {topicDetail.topic.differencesSummary}
                        </p>
                      </div>
                    )}
                  </div>
                )}

                {/* Mentions: Strict Separation between Verbatim Quote & AI Explanation */}
                <div className="space-y-4">
                  <h3 className="font-display text-xl font-bold text-[var(--ink-primary)]">
                    {isAr
                      ? `المواضع والاقتباسات الحرفية عبر مصادرك (${topicDetail.mentions.length})`
                      : `Documented Mentions Across Sources (${topicDetail.mentions.length})`}
                  </h3>

                  {topicDetail.mentions.map((m) => (
                    <article
                      key={m.id}
                      className="border border-[var(--border-subtle)] rounded-lg overflow-hidden"
                    >
                      <div className="px-4 py-2.5 bg-[var(--bg-subtle)] border-b border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex flex-wrap items-center gap-x-2">
                          <button
                            type="button"
                            onClick={() => onOpenSource(m.sourceId)}
                            className="font-semibold text-[var(--accent-emerald)] hover:underline cursor-pointer"
                          >
                            {m.sourceTitle}
                          </button>
                          <span>·</span>
                          <span className="font-mono-num text-[var(--accent-gold)] font-medium">
                            {m.locatorDisplay}
                          </span>
                          <span>·</span>
                          <span className="text-[var(--ink-secondary)]">
                            {STANCE_LABELS[locale][m.stanceType]}
                          </span>
                          {m.subAxis && (
                            <>
                              <span>·</span>
                              <span className="text-[var(--ink-muted)]">{m.subAxis}</span>
                            </>
                          )}
                        </div>

                        <div className="flex items-center gap-2">
                          <span className="text-[11px] text-[var(--ink-muted)]">
                            {m.verificationStatus === 'user_verified'
                              ? isAr
                                ? 'موثق يدويًا'
                                : 'Verified'
                              : m.verificationStatus === 'rejected'
                                ? isAr
                                  ? 'مرفوض'
                                  : 'Rejected'
                                : isAr
                                  ? 'مستخرج آليًا'
                                  : 'AI Extracted'}
                          </span>
                          {m.verificationStatus !== 'user_verified' && (
                            <button
                              type="button"
                              onClick={() => void handleVerifyMention(m.id, 'user_verified')}
                              className="p-1 text-[var(--accent-emerald)] hover:bg-[var(--bg-surface)] rounded cursor-pointer"
                              title={isAr ? 'اعتماد الاقتباس' : 'Verify'}
                            >
                              <Check className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {m.verificationStatus !== 'rejected' && (
                            <button
                              type="button"
                              onClick={() => void handleVerifyMention(m.id, 'rejected')}
                              className="p-1 text-[var(--status-danger)] hover:bg-[var(--bg-surface)] rounded cursor-pointer"
                              title={isAr ? 'رفض الإشارة' : 'Reject'}
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Verbatim Quote Panel (Distinct Warm Archival Surface + Amiri Serif) */}
                      <div className="p-4 bg-[var(--bg-canvas)] space-y-1.5">
                        <div className="text-[11px] font-semibold text-[var(--accent-gold)] flex items-center gap-1.5">
                          <Quote className="w-3.5 h-3.5" />
                          {isAr ? 'النص الحرفي من المصدر' : 'Verbatim Quote from Source'}
                        </div>
                        <blockquote className="font-quote text-lg leading-loose text-[var(--ink-primary)]">
                          «{m.verbatimQuote}»
                        </blockquote>
                      </div>

                      {/* AI Analytical Explanation (Distinct Surface + Sans Typography) */}
                      {m.aiExplanation && (
                        <div className="px-4 py-3 bg-[var(--bg-surface)] border-t border-[var(--border-subtle)] space-y-1">
                          <div className="text-[11px] font-medium text-[var(--ink-muted)] flex items-center gap-1.5">
                            <Sparkles className="w-3 h-3 text-[var(--accent-emerald)]" />
                            {isAr ? 'الشرح التحليلي (تمييزًا له عن النص الأصلي)' : 'Analytical Explanation (AI Synthesis)'}
                          </div>
                          <p className="text-xs text-[var(--ink-secondary)] leading-relaxed">
                            {m.aiExplanation}
                          </p>
                        </div>
                      )}
                    </article>
                  ))}
                </div>

                {/* Linked Knowledge Graph Edges */}
                {topicDetail.edges.length > 0 && (
                  <div className="space-y-2.5 pt-2 border-t border-[var(--border-subtle)]">
                    <h3 className="font-display text-lg font-bold">
                      {isAr ? 'العلاقات المعرفية المرتبطة وأدلتها' : 'Connected Graph Relations & Evidence'}
                    </h3>
                    <div className="space-y-2">
                      {topicDetail.edges.map((e) => (
                        <div
                          key={e.id}
                          className="p-3.5 rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-subtle)] space-y-1.5"
                        >
                          <div className="flex items-center justify-between text-xs">
                            <span className="font-semibold text-[var(--ink-primary)]">
                              {e.fromTopicName} ↔ {e.toTopicName}
                            </span>
                            <span className="text-[var(--accent-gold)] font-medium">
                              {RELATION_LABELS[locale][e.relationType]}
                            </span>
                          </div>
                          <p className="text-xs text-[var(--ink-secondary)]">{e.rationale}</p>
                          {e.evidence && e.evidence.length > 0 && (
                            <div className="text-[11px] text-[var(--ink-muted)] pt-1">
                              {isAr ? 'الأدلة: ' : 'Evidence: '}
                              {e.evidence
                                .map((ev) => `${ev.sourceTitle} (${ev.locatorDisplay})`)
                                .join(' · ')}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </section>
        </div>
      )}

      {/* TAB 2: INTERACTIVE SVG KNOWLEDGE GRAPH */}
      {subTab === 'graph' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <section className="lg:col-span-8 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-semibold text-[var(--ink-secondary)]">
                {isAr
                  ? 'اضغط على أي عقدة لفتح صفحة الموضوع، أو اضغط على أي رابط لفحص دليله المقطعي'
                  : 'Click a node to open its Topic Page, or click an edge to inspect its evidence'}
              </div>
              <select
                value={relationFilter}
                onChange={(e) => setRelationFilter(e.target.value)}
                className="px-2.5 py-1 text-xs rounded bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
              >
                <option value="all">{isAr ? 'جميع العلاقات' : 'All Relations'}</option>
                {(Object.keys(RELATION_LABELS[locale]) as RelationType[]).map((rt) => (
                  <option key={rt} value={rt}>
                    {RELATION_LABELS[locale][rt]}
                  </option>
                ))}
              </select>
            </div>

            {topics.length === 0 ? (
              <div className="p-12 text-center text-sm text-[var(--ink-muted)]">
                {isAr ? 'أضف مصادر أو قم بتحميل النصوص التأسيسية لعرض الشبكة المعرفية.' : 'No graph nodes yet.'}
              </div>
            ) : (
              <div className="p-4 bg-[var(--bg-canvas)] overflow-x-auto">
                <svg viewBox="0 0 720 440" className="w-full h-[420px]">
                  {/* Edges */}
                  {filteredEdges.map((edge) => {
                    const p1 = nodePositions.get(edge.fromTopicId);
                    const p2 = nodePositions.get(edge.toTopicId);
                    if (!p1 || !p2) return null;
                    const mx = (p1.x + p2.x) / 2;
                    const my = (p1.y + p2.y) / 2;
                    const isSelected = selectedEdge?.id === edge.id;
                    return (
                      <g
                        key={edge.id}
                        onClick={() => setSelectedEdge(edge)}
                        className="cursor-pointer"
                      >
                        <line
                          x1={p1.x}
                          y1={p1.y}
                          x2={p2.x}
                          y2={p2.y}
                          stroke={edgeColor(edge.relationType)}
                          strokeWidth={isSelected ? 3.5 : 2}
                          strokeDasharray={edge.relationType === 'apparent_divergence' ? '6 4' : undefined}
                          opacity={isSelected ? 1 : 0.78}
                        />
                        <rect
                          x={mx - 48}
                          y={my - 11}
                          width={96}
                          height={22}
                          rx={4}
                          fill="var(--bg-surface)"
                          stroke={edgeColor(edge.relationType)}
                          strokeWidth={1}
                        />
                        <text
                          x={mx}
                          y={my + 4}
                          textAnchor="middle"
                          fontSize="10"
                          fill="var(--ink-primary)"
                        >
                          {RELATION_LABELS[locale][edge.relationType]}
                        </text>
                      </g>
                    );
                  })}

                  {/* Topic Nodes */}
                  {topics.map((node) => {
                    const pos = nodePositions.get(node.id);
                    if (!pos) return null;
                    const isSelected = selectedTopicId === node.id;
                    return (
                      <g
                        key={node.id}
                        onClick={() => {
                          setSelectedTopicId(node.id);
                          setSubTab('topics');
                        }}
                        className="cursor-pointer"
                      >
                        <rect
                          x={pos.x - 95}
                          y={pos.y - 26}
                          width={190}
                          height={52}
                          rx={8}
                          fill={isSelected ? 'var(--accent-emerald)' : 'var(--bg-surface)'}
                          stroke={isSelected ? 'var(--accent-emerald)' : 'var(--border-strong)'}
                          strokeWidth={1.5}
                        />
                        <text
                          x={pos.x}
                          y={pos.y - 2}
                          textAnchor="middle"
                          fontSize="12"
                          fontWeight="600"
                          fill={isSelected ? '#FFFFFF' : 'var(--ink-primary)'}
                        >
                          {node.canonicalName.length > 26
                            ? `${node.canonicalName.slice(0, 26)}…`
                            : node.canonicalName}
                        </text>
                        <text
                          x={pos.x}
                          y={pos.y + 15}
                          textAnchor="middle"
                          fontSize="10"
                          fill={isSelected ? '#E5F5EC' : 'var(--ink-muted)'}
                        >
                          {node.sourceCount ?? 0} {isAr ? 'مصدر' : 'src'} · {node.mentionCount ?? 0}{' '}
                          {isAr ? 'موضع' : 'ref'}
                        </text>
                      </g>
                    );
                  })}
                </svg>
              </div>
            )}
          </section>

          {/* Edge Evidence Inspector */}
          <aside className="lg:col-span-4 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg p-5 space-y-4">
            <h3 className="font-display text-xl font-bold">
              {isAr ? 'فاحص أدلة العلاقة' : 'Edge Evidence Inspector'}
            </h3>
            {!selectedEdge ? (
              <p className="text-xs text-[var(--ink-muted)] leading-relaxed">
                {isAr
                  ? 'اضغط على أي خط رابط في الشبكة المعرفية لعرض تعليل العلاقة والمقاطع النصية التي استندت إليها.'
                  : 'Click any edge in the graph to inspect its rationale and traceable chunk evidence.'}
              </p>
            ) : (
              <div className="space-y-4">
                <div className="space-y-1">
                  <div className="text-xs font-medium text-[var(--accent-gold)]">
                    {RELATION_LABELS[locale][selectedEdge.relationType]}
                  </div>
                  <div className="text-sm font-semibold">
                    {selectedEdge.fromTopicName} ↔ {selectedEdge.toTopicName}
                  </div>
                  <p className="text-xs text-[var(--ink-secondary)] leading-relaxed">
                    {selectedEdge.rationale}
                  </p>
                </div>

                <div className="space-y-2">
                  <div className="text-xs font-semibold text-[var(--ink-primary)]">
                    {isAr
                      ? `الأدلة المقطعية الإلزامية (${selectedEdge.evidence?.length ?? 0})`
                      : `Traceable Evidence (${selectedEdge.evidence?.length ?? 0})`}
                  </div>
                  {(selectedEdge.evidence ?? []).map((ev) => (
                    <div
                      key={ev.chunkId}
                      className="p-3 rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)] space-y-1.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => onOpenSource(ev.sourceId)}
                          className="text-xs font-semibold text-[var(--accent-emerald)] hover:underline text-start cursor-pointer"
                        >
                          {ev.sourceTitle} · <span className="font-mono-num">{ev.locatorDisplay}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeleteEvidence(selectedEdge.id, ev.chunkId)}
                          title={
                            (selectedEdge.evidence?.length ?? 0) <= 1
                              ? isAr
                                ? 'حذف الدليل الوحيد والعلاقة'
                                : 'Delete sole evidence and edge'
                              : isAr
                                ? 'حذف هذا الدليل'
                                : 'Remove this evidence'
                          }
                          className="p-1 text-[var(--ink-muted)] hover:text-[var(--status-danger)] cursor-pointer shrink-0"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      <p className="font-quote text-sm leading-relaxed text-[var(--ink-primary)]">
                        {ev.originalText}
                      </p>
                    </div>
                  ))}
                </div>

                <button
                  type="button"
                  onClick={() => void handleDeleteEdge(selectedEdge.id)}
                  className="text-xs text-[var(--status-danger)] hover:underline flex items-center gap-1 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  {isAr ? 'حذف هذه العلاقة' : 'Delete Edge'}
                </button>
              </div>
            )}
          </aside>
        </div>
      )}

      {/* TAB 3: CONCEPTS GLOSSARY */}
      {subTab === 'glossary' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <section className="lg:col-span-8 space-y-3">
            <input
              type="text"
              value={glossaryQuery}
              onChange={(e) => setGlossaryQuery(e.target.value)}
              placeholder={isAr ? 'ابحث في معجم المصطلحات...' : 'Search glossary terms...'}
              className="w-full px-3.5 py-2 text-sm rounded-md bg-[var(--bg-surface)] border border-[var(--border-subtle)]"
            />
            <div className="space-y-3">
              {filteredGlossary.length === 0 ? (
                <div className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg p-8 text-center text-sm text-[var(--ink-muted)]">
                  {isAr ? 'لا توجد مصطلحات مسجلة بعد.' : 'No glossary terms yet.'}
                </div>
              ) : (
                filteredGlossary.map((g) => (
                  <article
                    key={g.id}
                    className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg p-4 space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <h4 className="font-display text-xl font-bold text-[var(--accent-emerald)]">
                        {g.term}
                      </h4>
                      <button
                        type="button"
                        onClick={() => onOpenSource(g.sourceId)}
                        className="text-xs text-[var(--accent-gold)] hover:underline cursor-pointer"
                      >
                        {g.sourceTitle} {g.locatorDisplay ? `· ${g.locatorDisplay}` : ''}
                      </button>
                    </div>
                    <p className="text-sm text-[var(--ink-primary)] leading-relaxed">
                      {g.definitionText}
                    </p>
                  </article>
                ))
              )}
            </div>
          </section>

          <form
            onSubmit={handleAddGlossary}
            className="lg:col-span-4 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg p-5 space-y-3 h-fit"
          >
            <h3 className="font-display text-lg font-bold">
              {isAr ? 'إضافة مصطلح موثق' : 'Add Glossary Term'}
            </h3>
            <input
              type="text"
              required
              value={term}
              onChange={(e) => setTerm(e.target.value)}
              placeholder={isAr ? 'المصطلح...' : 'Term...'}
              className="w-full px-3 py-2 text-sm rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
            />
            <textarea
              required
              rows={3}
              value={termDef}
              onChange={(e) => setTermDef(e.target.value)}
              placeholder={isAr ? 'التعريف الموثق...' : 'Definition...'}
              className="w-full px-3 py-2 text-sm rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
            />
            <select
              required
              value={termSourceId}
              onChange={(e) => setTermSourceId(e.target.value)}
              className="w-full px-3 py-2 text-xs rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
            >
              <option value="">{isAr ? 'اختر المصدر المرجعي *' : 'Reference Source *'}</option>
              {sources.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.title}
                </option>
              ))}
            </select>
            <button
              type="submit"
              className="w-full py-2 text-xs font-medium rounded-md bg-[var(--accent-emerald)] text-white cursor-pointer"
            >
              {isAr ? 'حفظ في المعجم' : 'Save Term'}
            </button>
          </form>
        </div>
      )}
    </div>
  );
};
