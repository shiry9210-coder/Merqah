import React, { useState } from 'react';
import { Search, Layers, List, BookOpen, Compass } from 'lucide-react';
import { apiRequest } from '../lib/api';
import { SOURCE_TYPE_LABELS } from '../i18n/messages';
import type {
  AcademicNode,
  CollectionRecord,
  Locale,
  SearchHit,
  SearchResponsePayload,
  SeriesRecord,
  SourceType,
} from '../shared/types';

interface SearchViewProps {
  locale: Locale;
  academicNodes: AcademicNode[];
  seriesList: SeriesRecord[];
  collections: CollectionRecord[];
  onOpenSource: (sourceId: string) => void;
  onOpenTopic: (topicId: string) => void;
}

export const SearchView: React.FC<SearchViewProps> = ({
  locale,
  academicNodes,
  seriesList,
  collections,
  onOpenSource,
  onOpenTopic,
}) => {
  const isAr = locale === 'ar';
  const [query, setQuery] = useState('');
  const [academicNodeId, setAcademicNodeId] = useState('');
  const [sourceType, setSourceType] = useState('');
  const [seriesId, setSeriesId] = useState('');
  const [collectionId, setCollectionId] = useState('');
  const [useSemantic, setUseSemantic] = useState(true);
  const [viewMode, setViewMode] = useState<'grouped' | 'flat'>('grouped');

  const [results, setResults] = useState<(SearchResponsePayload & { semanticNotice?: string | null }) | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const runSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!query.trim()) return;
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<SearchResponsePayload & { semanticNotice?: string | null }>(
        '/api/search',
        {
          method: 'POST',
          body: {
            query: query.trim(),
            academicNodeId: academicNodeId || undefined,
            sourceType: sourceType || undefined,
            seriesId: seriesId || undefined,
            collectionId: collectionId || undefined,
            semantic: useSemantic,
          },
        }
      );
      setResults(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر إجراء البحث');
    } finally {
      setLoading(false);
    }
  };

  const renderHitCard = (hit: SearchHit) => (
    <article
      key={hit.chunkId}
      className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg p-5 space-y-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-[var(--border-subtle)] pb-2.5">
        <div>
          <button
            type="button"
            onClick={() => onOpenSource(hit.sourceId)}
            className="text-sm font-semibold text-[var(--accent-emerald)] hover:underline text-start cursor-pointer"
          >
            {hit.sourceTitle}
          </button>
          <div className="text-xs text-[var(--ink-secondary)] mt-0.5 flex flex-wrap gap-x-2">
            <span>{SOURCE_TYPE_LABELS[locale][hit.sourceType]}</span>
            {hit.sourceAuthor && (
              <>
                <span>·</span>
                <span>{hit.sourceAuthor}</span>
              </>
            )}
            <span>·</span>
            <span className="font-mono-num text-[var(--accent-gold)] font-medium">
              {hit.pageNumberStart !== null
                ? isAr
                  ? `ص ${hit.pageNumberStart}${hit.pageNumberEnd && hit.pageNumberEnd !== hit.pageNumberStart ? `–${hit.pageNumberEnd}` : ''}`
                  : `p. ${hit.pageNumberStart}`
                : hit.pdfPageIndex !== null
                  ? isAr
                    ? 'ص غير محدد'
                    : 'Printed page: Unspecified'
                  : hit.locatorDisplay}
            </span>
          </div>
        </div>
        <div className="text-xs font-mono-num text-[var(--ink-muted)] shrink-0">
          {hit.matchedBy === 'hybrid'
            ? isAr
              ? 'هجين (RRF)'
              : 'Hybrid RRF'
            : hit.matchedBy === 'semantic'
              ? isAr
                ? 'دلالي'
                : 'Semantic'
              : isAr
                ? 'نصي عربي'
                : 'Arabic Lexical'}{' '}
          · {hit.rrfScore.toFixed(4)}
        </div>
      </div>

      <blockquote className="font-quote text-base leading-loose text-[var(--ink-primary)] bg-[var(--bg-canvas)] p-3.5 rounded-md border border-[var(--border-subtle)]">
        {hit.originalText}
      </blockquote>

      {hit.relatedTopics.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-[var(--ink-muted)]">{isAr ? 'موضوعات مرتبطة:' : 'Topics:'}</span>
          {hit.relatedTopics.map((t, idx) => (
            <React.Fragment key={t.id}>
              {idx > 0 && <span className="text-[var(--ink-muted)]">·</span>}
              <button
                type="button"
                onClick={() => onOpenTopic(t.id)}
                className="text-[var(--accent-emerald)] hover:underline font-medium cursor-pointer"
              >
                {t.canonicalName}
              </button>
            </React.Fragment>
          ))}
        </div>
      )}
    </article>
  );

  return (
    <div className="space-y-6">
      <form
        onSubmit={runSearch}
        className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-xl p-5 space-y-4"
      >
        <div className="flex flex-col sm:flex-row gap-3">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-[var(--ink-muted)] absolute top-1/2 -translate-y-1/2 start-3.5" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={
                isAr
                  ? 'ابحث بالمعنى أو اللفظ عبر جميع كتبك ومذكراتك (مثال: الضروريات الخمس، الاستقراء المعنوي، شروط المصلحة المرسلة)...'
                  : 'Search by meaning or exact phrasing across your library...'
              }
              className="w-full ps-10 pe-4 py-2.5 text-sm rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)] focus:outline-none focus:border-[var(--accent-emerald)]"
            />
          </div>
          <button
            type="submit"
            disabled={loading}
            className="px-6 py-2.5 text-sm font-medium rounded-md bg-[var(--accent-emerald)] hover:bg-[var(--accent-emerald-hover)] text-white disabled:opacity-60 cursor-pointer shrink-0"
          >
            {loading ? (isAr ? 'جاري البحث...' : 'Searching...') : isAr ? 'بحث هجين' : 'Hybrid Search'}
          </button>
        </div>

        {/* Facets */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 items-center">
          <select
            value={academicNodeId}
            onChange={(e) => setAcademicNodeId(e.target.value)}
            className="px-2.5 py-1.5 text-xs rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
          >
            <option value="">{isAr ? 'كل التخصصات والفروع' : 'All Academic Nodes'}</option>
            {academicNodes.map((n) => (
              <option key={n.id} value={n.id}>
                {n.title}
              </option>
            ))}
          </select>

          <select
            value={sourceType}
            onChange={(e) => setSourceType(e.target.value)}
            className="px-2.5 py-1.5 text-xs rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
          >
            <option value="">{isAr ? 'كل أنواع المصادر' : 'All Types'}</option>
            {(Object.keys(SOURCE_TYPE_LABELS[locale]) as SourceType[]).map((t) => (
              <option key={t} value={t}>
                {SOURCE_TYPE_LABELS[locale][t]}
              </option>
            ))}
          </select>

          <select
            value={seriesId}
            onChange={(e) => setSeriesId(e.target.value)}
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
            value={collectionId}
            onChange={(e) => setCollectionId(e.target.value)}
            className="px-2.5 py-1.5 text-xs rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
          >
            <option value="">{isAr ? 'كل المجلدات' : 'All Collections'}</option>
            {collections.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>

          <label className="flex items-center gap-2 text-xs text-[var(--ink-secondary)] cursor-pointer">
            <input
              type="checkbox"
              checked={useSemantic}
              onChange={(e) => setUseSemantic(e.target.checked)}
              className="accent-[var(--accent-emerald)]"
            />
            <span>{isAr ? 'تفعيل الدلالي (768d)' : 'Semantic (768d)'}</span>
          </label>
        </div>
      </form>

      {error && (
        <div className="p-3 rounded-md bg-[var(--status-danger-soft)] text-sm text-[var(--status-danger)]">
          {error}
        </div>
      )}

      {results && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-3">
            <div className="text-xs text-[var(--ink-secondary)] space-y-0.5">
              <div>
                {isAr
                  ? `تم العثور على ${results.totalHits} موضعًا موثّقًا`
                  : `Found ${results.totalHits} documented hit(s)`}{' '}
                ·{' '}
                <span className="font-mono-num text-[var(--accent-emerald)]">
                  {results.searchMode === 'hybrid'
                    ? isAr
                      ? 'بحث هجين (نصي + دلالي RRF)'
                      : 'Hybrid (Lexical + Semantic RRF)'
                    : isAr
                      ? 'بحث نصي عربي مطبّع'
                      : 'Arabic Normalized Lexical'}
                </span>{' '}
                ·{' '}
                <span className="font-mono-num">
                  {results.activeEmbeddingProfile.modelId} ({results.activeEmbeddingProfile.dimensions}d)
                </span>
              </div>
              {results.semanticNotice && (
                <div className="text-[var(--accent-gold)]">{results.semanticNotice}</div>
              )}
            </div>

            <div className="flex items-center border border-[var(--border-subtle)] rounded-md overflow-hidden text-xs">
              <button
                type="button"
                onClick={() => setViewMode('grouped')}
                className={`px-3 py-1.5 flex items-center gap-1.5 cursor-pointer ${
                  viewMode === 'grouped'
                    ? 'bg-[var(--accent-emerald)] text-white'
                    : 'bg-[var(--bg-surface)] text-[var(--ink-secondary)]'
                }`}
              >
                <Layers className="w-3.5 h-3.5" />
                {isAr ? 'تجميع موضوعي' : 'Thematic Groups'}
              </button>
              <button
                type="button"
                onClick={() => setViewMode('flat')}
                className={`px-3 py-1.5 flex items-center gap-1.5 cursor-pointer ${
                  viewMode === 'flat'
                    ? 'bg-[var(--accent-emerald)] text-white'
                    : 'bg-[var(--bg-surface)] text-[var(--ink-secondary)]'
                }`}
              >
                <List className="w-3.5 h-3.5" />
                {isAr ? 'ترتيب بالصلة' : 'Ranked List'}
              </button>
            </div>
          </div>

          {results.totalHits === 0 ? (
            <div className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-lg p-10 text-center space-y-2 text-[var(--ink-muted)]">
              <BookOpen className="w-7 h-7 mx-auto opacity-40" />
              <p className="text-sm">
                {isAr
                  ? 'لم تتطابق أي مقاطع في مكتبتك مع هذه العبارة. جرّب صياغة أوسع أو إزالة بعض المرشحات.'
                  : 'No matching chunks found in your library.'}
              </p>
            </div>
          ) : viewMode === 'grouped' ? (
            <div className="space-y-6">
              {results.thematicGroups.map((group) => (
                <section key={group.themeKey} className="space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Compass className="w-4 h-4 text-[var(--accent-gold)]" />
                      {group.topicId ? (
                        <button
                          type="button"
                          onClick={() => onOpenTopic(group.topicId!)}
                          className="font-display text-xl font-bold text-[var(--ink-primary)] hover:text-[var(--accent-emerald)] cursor-pointer"
                        >
                          {group.themeTitle}
                        </button>
                      ) : (
                        <h3 className="font-display text-xl font-bold text-[var(--ink-primary)]">
                          {group.themeTitle}
                        </h3>
                      )}
                    </div>
                    <span className="text-xs font-mono-num text-[var(--ink-muted)]">
                      {group.hits.length} {isAr ? 'موضع' : 'hits'}
                    </span>
                  </div>
                  <div className="space-y-3">{group.hits.map(renderHitCard)}</div>
                </section>
              ))}
            </div>
          ) : (
            <div className="space-y-3">{results.hits.map(renderHitCard)}</div>
          )}
        </div>
      )}
    </div>
  );
};
