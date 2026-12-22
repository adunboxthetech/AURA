import { PdfRangePicker } from './PdfRangePicker';
import { useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, FileUp, X } from 'lucide-react';
import { motion } from 'motion/react';
import type { DocType } from '../types/contracts';
import type { UploadPhase, UploadProgress, UploadSourceOptions } from '../api/client';
import {
  UPLOAD_LIMITS,
  formatBytes,
  materializePdfFile,
  validatePdfUpload,
} from '../utils/validation';
import {
  formatUploadProgressLabel,
  inspectPdfScanEstimate,
  type PdfScanEstimate,
} from '../utils/pdfScanInspect';

import { compressPdfLossless } from '../utils/pdfCompress';
import { validRange } from '../utils/pdfRange';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { Squircle } from './Squircle';

interface UploadModalProps {
  isOpen: boolean;
  isOfflineDemo: boolean;
  workspaceName?: string | null;
  isOnboarding?: boolean;
  quotaUsage: { sourceCount: number; storageBytes: number };
  prepare: (file: File) => { document: Promise<PDFDocumentProxy>; dispose: () => void };
  initial?: { file: File; docType: DocType; range?: boolean; sourceId?: string; previewId?: string; startPage?: number };
  onPreview: (file: File, docType: DocType) => void;
  onClose: () => void;
  onUpload: (
    file: File,
    docType: DocType,
    options?: UploadSourceOptions,
  ) => Promise<void>;
}

const DOC_TYPES: Array<{ value: DocType; label: string }> = [
  { value: 'syllabus', label: 'Syllabus' },
  { value: 'notes', label: 'Lecture Notes' },
  { value: 'pyq', label: 'PYQ' },
  { value: 'other', label: 'Other' },
];

export function UploadModal({
  isOpen,
  isOfflineDemo,
  workspaceName = null,
  isOnboarding = false,
  quotaUsage,
  prepare, initial, onPreview,
  onClose,
  onUpload,
}: UploadModalProps) {
  const [docType, setDocType] = useState<DocType>(initial?.docType ?? 'notes');
  const [selectedFile, setSelectedFile] = useState<File | null>(initial?.file ?? null);
  const [first, setFirst] = useState('1');
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const returning = initial?.file === selectedFile && !!(initial?.previewId || initial?.sourceId);
  const [last, setLast] = useState('40');
  const [range, setRange] = useState(initial?.range ?? false);
  const [splitting, setSplitting] = useState(false);
  const worker = useRef<Worker | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [oversizedFile, setOversizedFile] = useState<File | null>(null);
  const [readingFile, setReadingFile] = useState(false);
  const [compressing, setCompressing] = useState(false);
  const [compressionNote, setCompressionNote] = useState<string | null>(null);
  const selectionSeqRef = useRef(0);
  const compressionAttempt = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [uploadPhase, setUploadPhase] = useState<UploadPhase | null>(null);
  const [percent, setPercent] = useState<number>();
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | undefined>();
  const [scanEstimate, setScanEstimate] = useState<PdfScanEstimate | null>(null);
  const [readableFile, setReadableFile] = useState<File | null>(null);
  const [scanningFile, setScanningFile] = useState(false);
  const uploading = uploadPhase !== null || splitting;
  const overSize = !!selectedFile && selectedFile.size > UPLOAD_LIMITS.MAX_UPLOAD_BYTES;
  const mustSplit = !!scanEstimate && ((returning && !!initial?.sourceId) || overSize || scanEstimate.exceedsOcrLimit || scanEstimate.totalPages > UPLOAD_LIMITS.MAX_PDF_PAGES);
  const useRange = range || mustSplit;
  const rangeValid = validRange(Number(first), Number(last), scanEstimate?.totalPages ?? 0);
  const checking = !isOfflineDemo && !!selectedFile && (scanningFile || (!scanEstimate && !error));
  useEffect(() => {
    if (!isOpen || !selectedFile || isOfflineDemo) return;
    const controller = new AbortController();
    const preview = prepare(selectedFile);
    setScanningFile(true);
    const timeout = window.setTimeout(() => {
      controller.abort();
      setError('Could not check these pages in time. Choose another PDF or try again.');
      setScanningFile(false);
    }, 20000);
    void preview.document.then(doc => {
      controller.signal.throwIfAborted();
      setReadableFile(selectedFile);
      setPdf(doc);
      return inspectPdfScanEstimate(doc, controller.signal);
    }).then(estimate => {
      if (controller.signal.aborted) return;
      setScanEstimate(estimate);
      const start = initial?.file === selectedFile ? initial.startPage : undefined;
      const anchor = Math.min(start ?? 1, estimate.totalPages);
      setFirst(String(anchor));
      setLast(String(start ? anchor : Math.min(estimate.totalPages, UPLOAD_LIMITS.MAX_OCR_PAGES)));
    }).catch(() => {
      if (!controller.signal.aborted) setError('Unable to read this PDF. Check that it is unlocked and try again.');
    }).finally(() => {
      clearTimeout(timeout);
      if (!controller.signal.aborted) setScanningFile(false);
    });
    return () => {
      clearTimeout(timeout);
      controller.abort();
      preview.dispose();
      worker.current?.terminate();
      worker.current = null;
    };
  }, [isOpen, selectedFile, isOfflineDemo, prepare, initial]);
  const [showSimOptions, setShowSimOptions] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const simExpanded = isOnboarding ? true : showSimOptions;

  useEffect(() => {
    if (!isOpen) {
      setError(null);
      setSelectedFile(null);
      setOversizedFile(null);
      setReadingFile(false);
      setCompressing(false);
      setCompressionNote(null);
      setScanEstimate(null);
      setScanningFile(false);
      selectionSeqRef.current += 1;
      compressionAttempt.current += 1;
      setIsDragging(false);
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const validateFile = (file: File) => validatePdfUpload({
    filename: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    currentUserSourceCount: quotaUsage.sourceCount,
    currentUserStorageBytes: quotaUsage.storageBytes,
  });

  const selectionError = selectedFile && validateFile(selectedFile);
  // The original can exceed remaining storage even when the selected pages fit.
  const quotaError = selectionError?.code === 'USER_SOURCE_QUOTA_EXCEEDED' ||
    (!useRange && selectionError?.code === 'USER_STORAGE_QUOTA_EXCEEDED') ? selectionError.message : null;

  const pickFile = async (file: File | null) => {
    if (!file || uploading) return;
    setReadableFile(null);
    setPdf(null);
    setFirst('1');
    setRange(false);
    const seq = ++selectionSeqRef.current;
    compressionAttempt.current += 1;
    setReadingFile(false);
    setCompressing(false);
    setError(null);
    setSelectedFile(null);
    setOversizedFile(null);
    setCompressionNote(null);
    setScanEstimate(null);
    setScanningFile(false);

    const preErr = validateFile(file);
    const canOfferCompression =
      preErr?.code === 'FILE_TOO_LARGE' &&
      file.size <= UPLOAD_LIMITS.MAX_USER_STORAGE_BYTES;
    if (preErr && !canOfferCompression && !preErr.code.startsWith('USER_')) {
      setError(preErr.message);
      return;
    }

    setReadingFile(true);
    let buffered: File;
    try {
      buffered = await materializePdfFile(file);
    } catch {
      if (seq !== selectionSeqRef.current) return;
      setSelectedFile(null);
      setOversizedFile(null);
      setReadingFile(false);
      setError(
        'Could not read the selected PDF from cloud storage. Download it to your device and try again.',
      );
      return;
    }

    if (seq !== selectionSeqRef.current) return;
    setReadingFile(false);

    const clientErr = validateFile(buffered);
    if (
      clientErr?.code === 'FILE_TOO_LARGE' &&
      buffered.size <= UPLOAD_LIMITS.MAX_USER_STORAGE_BYTES
    ) {
      setOversizedFile(buffered);
    } else if (clientErr && !clientErr.code.startsWith('USER_')) {
      setError(clientErr.message);
    } else {
      setSelectedFile(buffered);
    }
  };

  const tryCompression = async () => {
    if (!oversizedFile || compressing) return;
    const attempt = ++compressionAttempt.current;
    setCompressing(true);
    setError(null);
    try {
      const result = await compressPdfLossless(oversizedFile);
      if (attempt !== compressionAttempt.current) return;
      if (result.compressedBytes > UPLOAD_LIMITS.MAX_UPLOAD_BYTES) {
        setError(`Optimized PDF is ${formatBytes(result.compressedBytes)}, above the 40 MB limit. Split the PDF into chapters and try again.`);
        return;
      }
      const clientErr = validateFile(result.file);
      if (clientErr) {
        setError(clientErr.message);
        return;
      }
      setOversizedFile(null);
      setSelectedFile(result.file);
      setCompressionNote(`${formatBytes(result.originalBytes)} → ${formatBytes(result.compressedBytes)} — ready to upload`);
    } catch (err) {
      if (attempt === compressionAttempt.current) {
        setError(err instanceof Error ? err.message : 'Could not optimize this PDF. Split it into chapters and try again.');
      }
    } finally {
      if (attempt === compressionAttempt.current) setCompressing(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (quotaError || readingFile || checking || uploading || (!isOfflineDemo && !scanEstimate)) return;
    if (!selectedFile) {
      setError('Select a PDF document to upload.');
      return;
    }

    let uploadFile = selectedFile;
    if (useRange && !(Number(first) === 1 && Number(last) === scanEstimate?.totalPages && !mustSplit)) {
      if (!rangeValid) return;
      setSplitting(true);
      setError(null);
      try {
        uploadFile = await new Promise<File>((resolve, reject) => {
          const task = new Worker(new URL('../utils/pdfRange.worker.ts', import.meta.url), { type: 'module' });
          worker.current = task;
          task.onmessage = ({ data }) => data.file ? resolve(data.file) : reject(Error(data.error));
          task.onerror = () => reject(Error('Could not prepare these pages. Try a smaller range.'));
          task.postMessage({ file: selectedFile, first: Number(first), last: Number(last) });
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not prepare the selected pages.');
        return;
      } finally {
        worker.current?.terminate();
        worker.current = null;
        setSplitting(false);
      }
    }
    const clientErr = validateFile(uploadFile);
    if (clientErr) {
      setError(clientErr.message);
      return;
    }

    setPercent(undefined);
    setUploadProgress(undefined);
    setUploadPhase('uploading');
    setError(null);
    try {
      await onUpload(uploadFile, docType, {
        onUploadPhase: (phase, progress, detail) => {
          setUploadPhase(phase);
          setPercent(progress);
          setUploadProgress(detail);
        },
      });
      setSelectedFile(null);
      if (isOfflineDemo) onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setUploadPhase(null);
    }
  };

  const triggerSimulatedSample = async (
    scenario: 'pyq' | 'ocr-limit' | 'retryable-fail',
  ) => {
    setError(null);
    if (scenario === 'ocr-limit') {
      const err = validatePdfUpload({
        filename: 'Scanned_Textbook_Full_65p.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 12 * 1024 * 1024,
        pageCount: 65,
        ocrPageCount: 48,
        currentUserSourceCount: quotaUsage.sourceCount,
        currentUserStorageBytes: quotaUsage.storageBytes,
      });
      if (err) setError(err.message);
      return;
    }

    const dummyBlob = new Blob(['%PDF-1.4\n% Sample fixture\n'], {
      type: 'application/pdf',
    });
    const file = new File(
      [dummyBlob],
      scenario === 'pyq'
        ? 'CS701_MAKAUT_PYQ_2025.pdf'
        : 'CS701_Tutorial_Sheet_04.pdf',
      { type: 'application/pdf' },
    );

    setPercent(undefined);
    setUploadPhase('uploading');
    try {
      await onUpload(file, scenario === 'pyq' ? 'pyq' : 'notes', {
        simulateFailure: scenario === 'retryable-fail',
        simulateOcrPages: scenario === 'pyq' ? 1 : 0,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setUploadPhase(null);
    }
  };

  const storagePct = Math.min(
    100,
    Math.round(
      (quotaUsage.storageBytes / UPLOAD_LIMITS.MAX_USER_STORAGE_BYTES) * 100,
    ),
  );

  return (
    <div
      className="fixed inset-0 z-50 bg-black/45 dark:bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="upload-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <motion.div
        initial={{ opacity: 0, scale: 0.97, y: 8 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
        className="relative w-full max-w-lg max-h-[92dvh] overflow-y-auto overscroll-contain rounded-[22px]"
      >
        <Squircle
          radius={22}
          surface="modal"
          className="w-full bg-white dark:bg-[#09090B] overflow-hidden"
        >
        <div className="px-6 pt-5 pb-4 border-b border-black/[0.06] dark:border-white/[0.06] flex items-start justify-between gap-4">
          <div>
            <h2
              id="upload-modal-title"
              className="font-serif text-2xl font-medium tracking-tight text-[#141518] dark:text-[#FAFAFA]"
            >
              {returning ? 'Choose pages for chat' : 'Add a PDF'}
            </h2>
            <p className="text-xs text-[#71717A] dark:text-[#9CA3AF] mt-1 tabular-nums">
              Account · {quotaUsage.sourceCount}/{UPLOAD_LIMITS.MAX_USER_SOURCES} sources ·{' '}
              {formatBytes(quotaUsage.storageBytes)} /{' '}
              {UPLOAD_LIMITS.MAX_USER_STORAGE_MB} MB ({storagePct}%)
            </p>
          </div>
          <button
              type="button"
              onClick={onClose}
              aria-label="Close upload dialog"
              className="p-1.5 text-[#71717A] hover:text-[#141518] dark:hover:text-white rounded-lg transition-colors"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
        </div>

        <form onSubmit={handleSubmit} className="px-5 py-4 space-y-4 text-zinc-900 dark:text-zinc-100">
          {!returning && workspaceName && <p className="truncate text-sm font-medium">Adding to {workspaceName}</p>}
          {returning ? (
            <div className="flex items-center gap-3">
              <span className="truncate text-sm" title={selectedFile?.name}>{selectedFile?.name}</span>
              <select aria-label="Source type" className="ml-auto rounded-lg bg-transparent border border-current/20 p-2 text-xs"
                disabled={uploading} value={docType} onChange={e => setDocType(e.target.value as DocType)}>
                {DOC_TYPES.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
              </select>
            </div>
          ) : <>
            <fieldset disabled={uploading} className="space-y-2">
              <legend className="text-xs font-medium text-[#3F3F46] dark:text-[#D4D4D8]">
                Source type
              </legend>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {DOC_TYPES.map((item) => {
                  const active = docType === item.value;
                  return (
                    <div key={item.value} className="relative">
                      <Squircle
                        as="button"
                        radius={12}
                        surface={active ? 'solid' : 'card'}
                        type="button"
                        onClick={() => setDocType(item.value)}
                        aria-pressed={active}
                        className={`w-full px-3 py-2 text-center text-xs font-medium transition-colors whitespace-nowrap ${
                          active
                            ? 'bg-[#141518] text-white dark:bg-[#F4F4F5] dark:text-[#09090B]'
                            : 'bg-[#F8F7F4] dark:bg-black text-[#52525B] dark:text-[#A1A1AA] hover:text-[#141518] dark:hover:text-white'
                        }`}
                      >
                        {item.label}
                      </Squircle>
                    </div>
                  );
                })}
              </div>
            </fieldset>

            <div className="relative">
              <Squircle
                radius={18}
                surface="dashed"
                highlighted={isDragging}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (!isDragging) setIsDragging(true);
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    setIsDragging(false);
                  }
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDragging(false);
                  const file = e.dataTransfer.files?.[0] ?? null;
                  void pickFile(file);
                }}
                className={`${selectedFile ? 'p-3' : 'p-6'} text-center transition-colors ${
                  isDragging
                    ? 'bg-[#E2A44D]/10'
                    : 'bg-[#F8F7F4] dark:bg-black'
                }`}
              >
              {!selectedFile && <FileUp
                className="w-6 h-6 text-[#A66A14] dark:text-[#E2A44D] mx-auto mb-2.5"
                aria-hidden="true"
              />}
              {readingFile ? (
                <div className="space-y-1">
                  <p
                    role="status"
                    className="text-sm font-medium text-[#141518] dark:text-[#F4F4F5]"
                  >
                    Reading PDF…
                  </p>
                  <p className="text-xs text-[#71717A] dark:text-[#9CA3AF]">
                    Preparing your document for upload
                  </p>
                </div>
              ) : selectedFile ? (
                <div className="space-y-1">
                  <p className="text-sm font-medium text-[#141518] dark:text-[#F4F4F5] break-all">
                    {selectedFile.name}
                  </p>
                  <p className="text-xs text-[#71717A] dark:text-[#9CA3AF] tabular-nums">
                    {formatBytes(selectedFile.size)}
                  </p>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="text-xs font-medium text-[#A66A14] dark:text-[#E2A44D] hover:underline mt-1"
                  >
                    Replace PDF
                  </button>
                </div>
              ) : (
                <div className="space-y-1.5">
                  <p className="text-sm text-[#27272A] dark:text-[#D4D4D8]">
                    Drop a PDF here, or{' '}
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="font-medium text-[#A66A14] dark:text-[#E2A44D] hover:underline"
                    >
                      browse files
                    </button>
                  </p>
                  <p className="text-xs text-[#71717A] dark:text-[#8E92A4] tabular-nums">
                    Up to {UPLOAD_LIMITS.MAX_UPLOAD_MB} MB · {UPLOAD_LIMITS.MAX_PDF_PAGES}{' '}
                    pages · {UPLOAD_LIMITS.MAX_OCR_PAGES} scanned pages
                  </p>
                </div>
              )}
              <input
                ref={fileInputRef}
                type="file"
                accept="application/pdf,.pdf"
                className="hidden"
                onChange={(e) => {
                  void pickFile(e.target.files?.[0] ?? null);
                  e.target.value = '';
                }}
              />
              </Squircle>
            </div>

          </>}
          {oversizedFile && (
            <div className="relative">
              <Squircle radius={13} surface="card" className="space-y-2 bg-[#F8F7F4] px-3.5 py-2.5 text-xs dark:bg-black">
                <p className="break-words text-[#52525B] dark:text-[#A1A1AA]">
                  {oversizedFile.name} is {formatBytes(oversizedFile.size)}. The upload limit is 40 MB.
                </p>
                {!isOfflineDemo && !compressing && (
                  <button type="button" className="mr-4 font-medium underline" onClick={() => {
                    setError(null);
                    setSelectedFile(oversizedFile);
                    setOversizedFile(null);
                  }}>Choose pages</button>
                )}
                {compressing ? (
                  <p role="status" className="font-medium text-[#52525B] dark:text-[#D4D4D8]">
                    Optimizing PDF while preserving searchable text…
                  </p>
                ) : (
                  <button
                    type="button"
                    disabled={uploading}
                    onClick={() => void tryCompression()}
                    className="font-medium text-[#8F5B12] hover:underline dark:text-[#F6C87E] disabled:opacity-40"
                  >
                    Try Lossless Compression
                  </button>
                )}
              </Squircle>
            </div>
          )}

          {compressionNote && (
            <p role="status" className="flex items-center gap-2 text-xs font-medium text-green-700 dark:text-green-300">
              <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />
              {compressionNote}
            </p>
          )}

          {selectedFile && !isOfflineDemo && (
            <section className="space-y-3 text-sm" aria-live="polite">
              {checking ? <p role="status">Checking pages on this device…</p> : scanEstimate && <>
                <div className="text-xs leading-relaxed text-zinc-700 dark:text-zinc-300">
                  <strong>{scanEstimate.totalPages} pages</strong> · {mustSplit
                    ? (overSize ? 'Over 40 MB' : scanEstimate.totalPages > UPLOAD_LIMITS.MAX_PDF_PAGES
                        ? 'Over the page limit' : 'Likely scanned')
                    : scanEstimate.isLikelyScanned ? 'Some pages may need text recognition' : 'Text detected in the pages checked'}
                  {mustSplit && <p className="mt-1">
                    Upload up to {UPLOAD_LIMITS.MAX_OCR_PAGES} pages for chat. {returning ? 'The original stays available.' : 'You can read the whole PDF without uploading.'}
                  </p>}
                </div>
                {!mustSplit && scanEstimate.totalPages > 1 && <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" disabled={splitting} className="accent-[#D4943A]" checked={range} onChange={e => setRange(e.target.checked)} />
                  Upload a page range
                </label>}
                {useRange && pdf && <PdfRangePicker doc={pdf} first={first} last={last}
                  setFirst={setFirst} setLast={setLast} disabled={uploading} />}
              </>}
            </section>
          )}
          {(error || quotaError) && (
            <div className="relative">
              <Squircle
                radius={13}
                surface="danger"
                role="alert"
                className="px-3.5 py-2.5 bg-red-500/10 flex items-start gap-2 text-xs text-red-700 dark:text-red-300 leading-relaxed"
              >
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{error || quotaError}</span>
              </Squircle>
            </div>
          )}

          {isOfflineDemo && (
            <div className="border-t border-black/[0.06] dark:border-white/[0.06] pt-3">
              {!isOnboarding && (
                <button
                  type="button"
                  onClick={() => setShowSimOptions((v) => !v)}
                  aria-expanded={simExpanded}
                  className="text-xs font-medium text-[#71717A] dark:text-[#9CA3AF] hover:text-[#141518] dark:hover:text-white"
                >
                  {simExpanded ? 'Hide' : 'Show'} offline ingestion test fixtures
                </button>
              )}
              {simExpanded && (
                <div className="relative mt-2">
                  <Squircle
                    radius={13}
                    surface="card"
                    className="p-3 bg-[#F8F7F4] dark:bg-black space-y-2.5 text-xs"
                  >
                  <p className="text-[#52525B] dark:text-[#9CA3AF]">
                    {isOnboarding
                      ? 'Or load a sample coursework PDF right away in offline demo mode:'
                      : 'Simulate live ingestion progress, retry recovery, or the 40-page OCR ceiling:'}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={uploading}
                      onClick={() => void triggerSimulatedSample('pyq')}
                      className="px-2.5 py-1.5 bg-white dark:bg-[#111113] border border-black/10 dark:border-white/12 rounded-lg text-[#27272A] dark:text-[#E4E4E7] hover:border-[#D4943A]/50 font-medium transition-colors"
                    >
                      Upload sample PYQ PDF
                    </button>
                    <button
                      type="button"
                      disabled={uploading}
                      onClick={() => void triggerSimulatedSample('retryable-fail')}
                      className="px-2.5 py-1.5 bg-white dark:bg-[#111113] border border-black/10 dark:border-white/12 rounded-lg text-[#27272A] dark:text-[#E4E4E7] hover:border-[#D4943A]/50 font-medium transition-colors"
                    >
                      Simulate retryable failure
                    </button>
                    <button
                      type="button"
                      disabled={uploading}
                      onClick={() => void triggerSimulatedSample('ocr-limit')}
                      className="px-2.5 py-1.5 bg-red-500/10 border border-red-500/25 rounded-lg text-red-700 dark:text-red-300 hover:bg-red-500/15 font-medium transition-colors"
                    >
                      Test &gt;40 OCR pages error
                    </button>
                  </div>
                  </Squircle>
                </div>
              )}
            </div>
          )}

          {!isOfflineDemo && import.meta.env.VITE_RESUME_HOST &&
            <p className="text-xs text-zinc-600 dark:text-zinc-400">Reopen this space to resume pending uploads on this device. Signing out clears them.</p>}
          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={uploading}
              onClick={() => selectedFile && selectedFile === readableFile ? onPreview(selectedFile, docType) : onClose()}
              className="px-3.5 py-2 text-xs font-medium text-[#71717A] dark:text-[#9CA3AF] hover:text-[#141518] dark:hover:text-white rounded-xl"
            >
              {selectedFile && selectedFile === readableFile ? (returning ? 'Back to PDF' : 'Read without uploading') : isOnboarding ? 'Maybe later' : 'Cancel'}
            </button>
            <div className="relative">
              <Squircle
                as="button"
                radius={12}
                surface="solid"
                type="submit"
                disabled={!!quotaError || !selectedFile || readingFile || checking || uploading || (!isOfflineDemo && !scanEstimate) || (useRange && !rangeValid)}
                className="px-4 py-2 text-xs font-semibold text-white dark:text-[#111215] bg-[#141518] dark:bg-[#E2A44D] hover:bg-[#27272A] dark:hover:bg-[#EBB364] transition-colors disabled:opacity-40"
              >
                <span aria-live="polite">
                  {splitting ? 'Preparing pages…' : uploadPhase === 'processing'
                    ? 'PDF uploaded. Processing…'
                    : uploading
                      ? percent == null
                        ? 'Connecting…'
                        : formatUploadProgressLabel(percent, uploadProgress)
                      : useRange && rangeValid
                        ? Number(first) === Number(last) ? `Upload page ${Number(first)}` : `Upload pages ${Number(first)}–${Number(last)}`
                        : 'Upload PDF'}
                </span>
              </Squircle>
            </div>
          </div>
        </form>
        </Squircle>
      </motion.div>
    </div>
  );
}
