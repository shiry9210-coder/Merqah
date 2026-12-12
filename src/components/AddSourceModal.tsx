import React, { useState } from 'react';
import { X, Upload, FileText, ShieldAlert } from 'lucide-react';
import { apiRequest } from '../lib/api';
import { extractFileInBrowser, splitSegmentsIntoPayloadBatches } from '../lib/clientExtractor';
import type {
  AcademicNode,
  CollectionRecord,
  Locale,
  PrivacyMode,
  SeriesRecord,
} from '../shared/types';

interface AddSourceModalProps {
  locale: Locale;
  academicNodes: AcademicNode[];
  seriesList: SeriesRecord[];
  collections: CollectionRecord[];
  onClose: () => void;
  onSuccess: () => void;
}

export const AddSourceModal: React.FC<AddSourceModalProps> = ({
  locale,
  academicNodes,
  seriesList,
  collections,
  onClose,
  onSuccess,
}) => {
  const isAr = locale === 'ar';
  const [tab, setTab] = useState<'upload' | 'manual'>('upload');
  const [files, setFiles] = useState<File[]>([]);
  const [title, setTitle] = useState('');
  const [author, setAuthor] = useState('');
  const [publisher, setPublisher] = useState('');
  const [publicationYear, setPublicationYear] = useState('');
  const [seriesId, setSeriesId] = useState('');
  const [volumeNumber, setVolumeNumber] = useState('');
  const [volumeLabel, setVolumeLabel] = useState('');
  const [sourceType, setSourceType] = useState<'book' | 'article' | 'document' | 'video_link' | 'manual_entry'>('manual_entry');
  const [externalUrl, setExternalUrl] = useState('');
  const [rawText, setRawText] = useState('');
  const [tagsText, setTagsText] = useState('');
  const [privacyMode, setPrivacyMode] = useState<PrivacyMode>('standard');
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [selectedCollectionIds, setSelectedCollectionIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [progressText, setProgressText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const toggleItem = (list: string[], id: string, setter: (v: string[]) => void) => {
    setter(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setProgressText(null);
    setSubmitting(true);

    try {
      if (tab === 'upload') {
        if (files.length === 0) {
          setError(isAr ? 'يرجى اختيار ملف واحد على الأقل' : 'Please select at least one file');
          setSubmitting(false);
          return;
        }

        const tagNames = tagsText
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean);
        const parsedVolumeNumber = volumeNumber && Number(volumeNumber) > 0 ? Number(volumeNumber) : null;

        let totalCreated = 0;
        const skippedDuplicates: Array<{ filename: string; existingTitle: string }> = [];
        const binaryFallbackFiles: File[] = [];

        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          const extracted = await extractFileInBrowser(
            file,
            {
              volumeNumber: parsedVolumeNumber,
              volumeLabel: volumeLabel.trim() || null,
              allowOcrFallback: privacyMode === 'standard',
              isAr,
            },
            (msg) => setProgressText(files.length > 1 ? `(${i + 1}/${files.length}) ${msg}` : msg)
          );

          if (extracted.kind === 'error') {
            throw new Error(isAr ? extracted.messageAr : extracted.messageEn);
          }

          if (extracted.kind === 'binary_upload') {
            binaryFallbackFiles.push(extracted.file);
            continue;
          }

          if (extracted.segments.length === 0 && extracted.toc.length === 0) {
            throw new Error(
              isAr
                ? `لم يُعثر على نص قابل للاستخراج داخل الملف: ${file.name}`
                : `No extractable text found in ${file.name}`
            );
          }

          const batches = splitSegmentsIntoPayloadBatches(extracted.segments);
          const safeName = file.name.replace(/\.[^/.]+$/, '').trim() || 'مصدر بدون عنوان';
          const customTitle = files.length === 1 && title.trim() ? title.trim() : safeName;

          setProgressText(
            isAr
              ? batches.length > 1
                ? `جاري حفظ "${customTitle}" على دفعات (1/${batches.length})...`
                : `جاري حفظ "${customTitle}" وفهرسته...`
              : `Uploading "${customTitle}"...`
          );

          const firstRes = await apiRequest<{
            duplicate?: boolean;
            existingTitle?: string;
            source?: { id: string };
          }>('/api/library/sources/import-extracted', {
            method: 'POST',
            body: {
              title: customTitle,
              originalFilename: file.name,
              mimeType: file.type || null,
              fileSizeBytes: file.size,
              sha256Hash: extracted.sha256Hash,
              sourceType: extracted.sourceType,
              totalPages: extracted.totalPages,
              author: author.trim() || null,
              publisher: publisher.trim() || null,
              seriesId: seriesId || null,
              volumeNumber: parsedVolumeNumber,
              volumeLabel: volumeLabel.trim() || null,
              privacyMode,
              academicNodeIds: selectedNodeIds,
              collectionIds: selectedCollectionIds,
              tagNames,
              segments: batches[0] ?? [],
              toc: extracted.toc,
              extractionMeta: extracted.extractionMeta,
              finalize: batches.length <= 1,
            },
          });

          if (firstRes.duplicate) {
            skippedDuplicates.push({
              filename: file.name,
              existingTitle: firstRes.existingTitle ?? customTitle,
            });
            continue;
          }

          const createdSourceId = firstRes.source?.id;
          if (createdSourceId && batches.length > 1) {
            for (let b = 1; b < batches.length; b++) {
              const isLast = b === batches.length - 1;
              setProgressText(
                isAr
                  ? `جاري حفظ "${customTitle}" (دفعة ${b + 1}/${batches.length})...`
                  : `Uploading "${customTitle}" (batch ${b + 1}/${batches.length})...`
              );
              await apiRequest(`/api/library/sources/${createdSourceId}/append-segments`, {
                method: 'POST',
                body: {
                  segments: batches[b],
                  finalize: isLast,
                },
              });
            }
          }
          totalCreated += 1;
        }

        // Upload any images / audio / small scanned PDFs via multipart endpoint
        if (binaryFallbackFiles.length > 0) {
          setProgressText(isAr ? 'جاري رفع ملفات الوسائط/الصور للفهرسة...' : 'Uploading media files...');
          const formData = new FormData();
          binaryFallbackFiles.forEach((f) => formData.append('files', f));
          if (title.trim() && files.length === 1) formData.append('title', title.trim());
          if (author.trim()) formData.append('author', author.trim());
          if (publisher.trim()) formData.append('publisher', publisher.trim());
          if (seriesId) formData.append('seriesId', seriesId);
          if (volumeNumber) formData.append('volumeNumber', volumeNumber);
          if (volumeLabel.trim()) formData.append('volumeLabel', volumeLabel.trim());
          formData.append('privacyMode', privacyMode);
          if (selectedNodeIds.length) formData.append('academicNodeIds', selectedNodeIds.join(','));
          if (selectedCollectionIds.length) formData.append('collectionIds', selectedCollectionIds.join(','));
          if (tagsText.trim()) formData.append('tags', tagsText.trim());

          const binRes = await apiRequest<{
            createdCount: number;
            skippedDuplicates: Array<{ filename: string; existingTitle: string }>;
          }>('/api/library/sources/upload', { method: 'POST', formData });

          totalCreated += binRes.createdCount;
          skippedDuplicates.push(...binRes.skippedDuplicates);
        }

        if (skippedDuplicates.length > 0 && totalCreated === 0) {
          setError(
            isAr
              ? `تم تخطي الملفات المكررة مسبقًا (SHA-256): ${skippedDuplicates.map((d) => d.existingTitle).join('، ')}`
              : `Skipped duplicate files (SHA-256): ${skippedDuplicates.map((d) => d.existingTitle).join(', ')}`
          );
          setSubmitting(false);
          setProgressText(null);
          return;
        }

        onSuccess();
        onClose();
        // Kick off serverless worker asynchronously so upload closes immediately without timing out
        void apiRequest('/api/jobs/run', { method: 'POST' })
          .then(() => onSuccess())
          .catch(() => {});
      } else {
        await apiRequest('/api/library/sources/manual', {
          method: 'POST',
          body: {
            title: title.trim(),
            author: author.trim() || null,
            publisher: publisher.trim() || null,
            publicationYear: publicationYear.trim() || null,
            sourceType,
            seriesId: seriesId || null,
            volumeNumber: volumeNumber ? Number(volumeNumber) : null,
            volumeLabel: volumeLabel.trim() || null,
            externalUrl: externalUrl.trim() || null,
            privacyMode,
            rawText,
            academicNodeIds: selectedNodeIds,
            collectionIds: selectedCollectionIds,
            tagNames: tagsText
              .split(',')
              .map((t) => t.trim())
              .filter(Boolean),
          },
        });
        onSuccess();
        onClose();
        void apiRequest('/api/jobs/run', { method: 'POST' })
          .then(() => onSuccess())
          .catch(() => {});
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر إضافة المصدر');
    } finally {
      setSubmitting(false);
      setProgressText(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4 overflow-y-auto">
      <div className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-xl max-w-2xl w-full max-h-[90vh] flex flex-col overflow-hidden">
        <div className="px-6 py-4 border-b border-[var(--border-subtle)] flex items-center justify-between">
          <div>
            <h2 className="font-display text-2xl font-bold text-[var(--ink-primary)]">
              {isAr ? 'إضافة مصدر علمي جديد' : 'Add Academic Source'}
            </h2>
            <p className="text-xs text-[var(--ink-secondary)]">
              {isAr
                ? 'رفع ملف واحد أو دفعة ملفات، أو إدخال نص علمي أو رابط محاضرة مرئية للفهرسة'
                : 'Upload single or batch files, or add scholarly text / video lecture link'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-md text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="px-6 pt-3 flex gap-4 border-b border-[var(--border-subtle)]">
          <button
            type="button"
            onClick={() => setTab('upload')}
            className={`pb-2.5 text-sm font-medium border-b-2 flex items-center gap-2 cursor-pointer ${
              tab === 'upload'
                ? 'border-[var(--accent-emerald)] text-[var(--accent-emerald)]'
                : 'border-transparent text-[var(--ink-secondary)]'
            }`}
          >
            <Upload className="w-4 h-4" />
            {isAr ? 'رفع ملفات (حتى 10 ملفات)' : 'Upload Files (up to 10)'}
          </button>
          <button
            type="button"
            onClick={() => setTab('manual')}
            className={`pb-2.5 text-sm font-medium border-b-2 flex items-center gap-2 cursor-pointer ${
              tab === 'manual'
                ? 'border-[var(--accent-emerald)] text-[var(--accent-emerald)]'
                : 'border-transparent text-[var(--ink-secondary)]'
            }`}
          >
            <FileText className="w-4 h-4" />
            {isAr ? 'إدخال نصي / رابط محاضرة' : 'Manual Text / Video Link'}
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-4 overflow-y-auto flex-1">
          {error && (
            <div className="p-3 rounded-md bg-[var(--status-danger-soft)] border border-[var(--status-danger)]/30 text-sm text-[var(--status-danger)]">
              {error}
            </div>
          )}
          {notice && (
            <div className="p-3 rounded-md bg-[var(--accent-emerald-soft)] text-sm text-[var(--accent-emerald)]">
              {notice}
            </div>
          )}

          {tab === 'upload' ? (
            <div className="space-y-2">
              <label className="block text-xs font-medium text-[var(--ink-secondary)]">
                {isAr
                  ? 'الصيغ المدعومة: PDF · DOCX · PPTX · EPUB · TXT/MD · صور (OCR) · صوتيات (تفريغ)'
                  : 'Supported: PDF · DOCX · PPTX · EPUB · TXT/MD · Images (OCR) · Audio'}
              </label>
              <label className="block border border-dashed border-[var(--border-strong)] rounded-lg p-5 text-center bg-[var(--bg-canvas)] hover:border-[var(--accent-emerald)] transition-colors cursor-pointer">
                <input
                  type="file"
                  multiple
                  accept=".pdf,.docx,.pptx,.epub,.txt,.md,.html,.png,.jpg,.jpeg,.webp,.mp3,.wav,.m4a,.ogg,.webm"
                  onChange={(e) => {
                    setFiles(Array.from(e.target.files ?? []));
                    setError(null);
                  }}
                  className="hidden"
                />
                <Upload className="w-6 h-6 mx-auto mb-2 text-[var(--accent-emerald)]" />
                <p className="text-sm font-medium text-[var(--ink-primary)]">
                  {files.length > 0
                    ? isAr
                      ? `تم اختيار ${files.length} ملف(ات)`
                      : `${files.length} file(s) selected`
                    : isAr
                      ? 'اضغط لاختيار كتاب أو ملف أو دفعة ملفات (يدعم كتب PDF/DOCX/PPTX/EPUB الكبيرة حتى 100MB+)'
                      : 'Click to select books or files (supports large PDF/DOCX/PPTX/EPUB up to 100MB+)'}
                </p>
                {files.length > 0 && (
                  <p className="text-xs text-[var(--ink-secondary)] mt-1 truncate">
                    {files.map((f) => `${f.name} (${(f.size / (1024 * 1024)).toFixed(2)} MB)`).join(' · ')}
                  </p>
                )}
              </label>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-[var(--ink-secondary)] mb-1">
                    {isAr ? 'نوع المصدر' : 'Source Type'}
                  </label>
                  <select
                    value={sourceType}
                    onChange={(e) => setSourceType(e.target.value as typeof sourceType)}
                    className="w-full px-3 py-2 text-sm rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
                  >
                    <option value="manual_entry">{isAr ? 'إدخال نصي / تفريغ' : 'Manual Text'}</option>
                    <option value="book">{isAr ? 'كتاب' : 'Book'}</option>
                    <option value="article">{isAr ? 'مقالة بحثية' : 'Article'}</option>
                    <option value="document">{isAr ? 'مذكرة علمية' : 'Document'}</option>
                    <option value="video_link">{isAr ? 'رابط محاضرة مرئية' : 'Video Lecture Link'}</option>
                  </select>
                </div>
                {sourceType === 'video_link' && (
                  <div>
                    <label className="block text-xs font-medium text-[var(--ink-secondary)] mb-1">
                      {isAr ? 'رابط المحاضرة (https)' : 'Lecture URL (https)'}
                    </label>
                    <input
                      type="url"
                      dir="ltr"
                      value={externalUrl}
                      onChange={(e) => setExternalUrl(e.target.value)}
                      placeholder="https://..."
                      className="w-full px-3 py-2 text-sm rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
                    />
                  </div>
                )}
              </div>

              <div>
                <label className="block text-xs font-medium text-[var(--ink-secondary)] mb-1">
                  {isAr
                    ? 'النص العلمي أو المقتطفات (افصل الصفحات بـ --- في سطر مستقل لحفظ الترقيم)'
                    : 'Scholarly Text (separate pages with --- on its own line)'}
                </label>
                <textarea
                  required
                  rows={6}
                  value={rawText}
                  onChange={(e) => setRawText(e.target.value)}
                  placeholder={
                    isAr
                      ? 'أدخل نص الفصل أو المحاضرة أو المذكرة العلمية هنا...'
                      : 'Paste text, excerpts, or lecture transcript here...'
                  }
                  className="w-full px-3.5 py-2.5 text-sm rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)] focus:outline-none focus:border-[var(--accent-emerald)]"
                />
              </div>
            </div>
          )}

          {/* Metadata Fields */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-[var(--ink-secondary)] mb-1">
                {tab === 'upload'
                  ? isAr
                    ? 'العنوان (اختياري لملف واحد)'
                    : 'Title (optional for single file)'
                  : isAr
                    ? 'عنوان المصدر *'
                    : 'Source Title *'}
              </label>
              <input
                type="text"
                required={tab === 'manual'}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={isAr ? 'مثال: الموافقات في أصول الشريعة' : 'e.g., Al-Muwafaqat'}
                className="w-full px-3 py-2 text-sm rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-[var(--ink-secondary)] mb-1">
                {isAr ? 'المؤلف / المحاضر' : 'Author / Lecturer'}
              </label>
              <input
                type="text"
                value={author}
                onChange={(e) => setAuthor(e.target.value)}
                className="w-full px-3 py-2 text-sm rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-[var(--ink-secondary)] mb-1">
                {isAr ? 'دار النشر / الجهة' : 'Publisher'}
              </label>
              <input
                type="text"
                value={publisher}
                onChange={(e) => setPublisher(e.target.value)}
                className="w-full px-3 py-2 text-sm rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-[var(--ink-secondary)] mb-1">
                {isAr ? 'السلسلة / الموسوعة' : 'Series'}
              </label>
              <select
                value={seriesId}
                onChange={(e) => setSeriesId(e.target.value)}
                className="w-full px-3 py-2 text-sm rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
              >
                <option value="">{isAr ? '— بدون سلسلة —' : '— None —'}</option>
                {seriesList.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-[var(--ink-secondary)] mb-1">
                {isAr ? 'رقم المجلد / الجزء' : 'Volume Number'}
              </label>
              <input
                type="number"
                min={1}
                value={volumeNumber}
                onChange={(e) => setVolumeNumber(e.target.value)}
                placeholder="1"
                className="w-full px-3 py-2 text-sm rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)] font-mono-num"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-[var(--ink-secondary)] mb-1">
                {isAr ? 'تسمية المجلد / الوسوم (مفصولة بفاصلة)' : 'Tags (comma separated)'}
              </label>
              <input
                type="text"
                value={tagsText}
                onChange={(e) => setTagsText(e.target.value)}
                placeholder={isAr ? 'مقاصد، أصول، تحقيق' : 'maqasid, usul'}
                className="w-full px-3 py-2 text-sm rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
              />
            </div>
          </div>

          {tab === 'manual' && (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-[var(--ink-secondary)] mb-1">
                  {isAr ? 'سنة النشر' : 'Publication Year'}
                </label>
                <input
                  type="text"
                  value={publicationYear}
                  onChange={(e) => setPublicationYear(e.target.value)}
                  className="w-full px-3 py-2 text-sm rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--ink-secondary)] mb-1">
                  {isAr ? 'وصف المجلد (مثل: المجلد الثاني)' : 'Volume Label'}
                </label>
                <input
                  type="text"
                  value={volumeLabel}
                  onChange={(e) => setVolumeLabel(e.target.value)}
                  className="w-full px-3 py-2 text-sm rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
                />
              </div>
            </div>
          )}

          {/* Academic Nodes Multi-Select */}
          {academicNodes.length > 0 && (
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-[var(--ink-secondary)]">
                {isAr ? 'الربط بالهيكل الأكاديمي (متعدد)' : 'Link to Academic Hierarchy'}
              </label>
              <div className="max-h-32 overflow-y-auto p-2.5 rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)] grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                {academicNodes.map((n) => (
                  <label key={n.id} className="flex items-center gap-2 text-xs cursor-pointer">
                    <input
                      type="checkbox"
                      checked={selectedNodeIds.includes(n.id)}
                      onChange={() => toggleItem(selectedNodeIds, n.id, setSelectedNodeIds)}
                      className="accent-[var(--accent-emerald)]"
                    />
                    <span className="truncate">{n.title}</span>
                  </label>
                ))}
              </div>
            </div>
          )}

          {collections.length > 0 && (
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-[var(--ink-secondary)]">
                {isAr ? 'المجلدات والمجموعات' : 'Collections'}
              </label>
              <div className="flex flex-wrap gap-3 p-2.5 rounded-md bg-[var(--bg-canvas)] border border-[var(--border-subtle)]">
                {collections.map((c) => (
                  <label key={c.id} className="flex items-center gap-1.5 text-xs cursor-pointer">
                    <input
                      type="checkbox"
                      checked={selectedCollectionIds.includes(c.id)}
                      onChange={() =>
                        toggleItem(selectedCollectionIds, c.id, setSelectedCollectionIds)
                      }
                      className="accent-[var(--accent-emerald)]"
                    />
                    <span>{c.name}</span>
                  </label>
                ))}
              </div>
            </div>
          )}

          {/* Privacy Mode Selector */}
          <div className="p-3.5 rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-subtle)] space-y-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-[var(--ink-primary)]">
              <ShieldAlert className="w-4 h-4 text-[var(--accent-gold)]" />
              {isAr ? 'سياسة خصوصية المعالجة لهذا المصدر' : 'Source Processing Privacy Mode'}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <label className="flex items-start gap-2 text-xs cursor-pointer">
                <input
                  type="radio"
                  name="privacyMode"
                  checked={privacyMode === 'standard'}
                  onChange={() => setPrivacyMode('standard')}
                  className="mt-0.5 accent-[var(--accent-emerald)]"
                />
                <span>
                  <strong className="block text-[var(--ink-primary)]">
                    {isAr ? 'قياسي (فهرسة + تحليل AI)' : 'Standard (Index + AI)'}
                  </strong>
                  <span className="text-[var(--ink-secondary)]">
                    {isAr
                      ? 'تضمين دلالي واستخراج الموضوعات عبر بوابة AI بحصتك المستقلة.'
                      : 'Embeddings & grounded topic analysis via AI Gateway.'}
                  </span>
                </span>
              </label>
              <label className="flex items-start gap-2 text-xs cursor-pointer">
                <input
                  type="radio"
                  name="privacyMode"
                  checked={privacyMode === 'local_only_no_ai'}
                  onChange={() => setPrivacyMode('local_only_no_ai')}
                  className="mt-0.5 accent-[var(--accent-emerald)]"
                />
                <span>
                  <strong className="block text-[var(--ink-primary)]">
                    {isAr ? 'محلي فقط — بدون ذكاء اصطناعي' : 'Local Only — No Cloud AI'}
                  </strong>
                  <span className="text-[var(--ink-secondary)]">
                    {isAr
                      ? 'استخراج وتقطيع للبحث النصي فقط مع حظر قسري لأي إرسال سحابي.'
                      : 'Local lexical indexing only; strictly blocks all cloud AI calls.'}
                  </span>
                </span>
              </label>
            </div>
          </div>

          {progressText && (
            <div className="p-3 rounded-md bg-[var(--accent-emerald-soft)] border border-[var(--accent-emerald)]/25 text-xs text-[var(--accent-emerald)] font-medium">
              {progressText}
            </div>
          )}

          {error && (
            <div className="p-3 rounded-md bg-[var(--status-danger-soft)] border border-[var(--status-danger)]/30 text-sm text-[var(--status-danger)]">
              {error}
            </div>
          )}

          <div className="flex items-center justify-end gap-3 pt-2 border-t border-[var(--border-subtle)]">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-sm rounded-md border border-[var(--border-subtle)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
            >
              {isAr ? 'إلغاء' : 'Cancel'}
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-5 py-2 text-sm font-medium rounded-md bg-[var(--accent-emerald)] hover:bg-[var(--accent-emerald-hover)] text-white disabled:opacity-60 cursor-pointer"
            >
              {submitting
                ? progressText
                  ? isAr
                    ? 'جاري المعالجة...'
                    : 'Processing...'
                  : isAr
                    ? 'جاري الرفع والجدولة...'
                    : 'Uploading & Enqueueing...'
                : isAr
                  ? 'حفظ وإدراج في طابور المعالجة'
                  : 'Save & Enqueue'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
