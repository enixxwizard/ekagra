import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CanonicalSchedulePreview } from '../components/capture/CanonicalSchedulePreview';
import { BiIcon } from '../components/ui/BiIcon';
import { useDayFlow } from '../context/DayFlowContext';
import { useAuth } from '../hooks/useAuth';
import {
  createLibraryResourceApi,
  deleteLibraryResourceApi,
  findDuplicateLibraryResource,
  uploadLibraryCoverPngApi,
  uploadLibraryPdfFileApi,
} from '../services/libraryService';
import {
  checkStorageHeadroom,
  StorageQuotaError,
  validatePdfFileHeader,
} from '../services/storage/blobStore';
import {
  ActivityCategory,
  PdfExtractedQuotation,
  PdfImportBatchRecord,
  QuickNote,
  StudyQuotation,
} from '../types/dayflow';
import type {
  CanonicalScheduleDocument,
  CapturePipelineStage,
  ExtractedPdfPage,
} from '../types/pdfSchedule';
import {
  CanonicalImportMode,
  mergeGeminiPlanIntoCanonical,
} from '../utils/capture/canonicalBridge';
import { precheckPdfFile } from '../utils/capture/captureValidator';
import { analyzePdfInBatchesWithGemini } from '../utils/capture/geminiPdfClient';
import {
  extractPdfDocument,
  type SpatialLayoutExtractionResult,
} from '../utils/capture/layoutExtractor';
import { interpretPdfToCanonicalSchedule } from '../utils/capture/scheduleInterpreter';
import {
  generateId,
  getTodayISO,
  minutesToTime24,
  parseTimeToMinutes,
} from '../utils/dateTime';
import { analyzePdfForLibrary } from '../utils/libraryPdfAnalyzer';
import { computeImportFingerprint } from '../utils/pdfSchemaValidator';
import { resolveActivitiesForDate } from '../utils/recurrence';
import { findAvailableSlots } from '../utils/scheduler';

const CATEGORIES: ActivityCategory[] = [
  'Study',
  'Work',
  'Deep Focus',
  'Health',
  'Personal',
  'Admin',
];

type CaptureTab = 'pdf' | 'notes';

const STAGE_LABELS: Record<CapturePipelineStage, string> = {
  idle: 'Ready',
  uploading: 'Checking PDF',
  extracting_layout: 'Extracting pages',
  classifying: 'Classifying document',
  interpreting: 'Parsing schedule',
  validating: 'Validating rules',
  summary_config: 'Review & Configure',
  preview_edit: 'Preview & Edit',
  confirming: 'Importing',
  imported: 'Imported',
};

function extractQuotesFromExtractedPages(
  fileName: string,
  pages: ExtractedPdfPage[]
): PdfExtractedQuotation[] {
  const quotes: PdfExtractedQuotation[] = [];
  const seen = new Set<string>();

  for (const page of pages) {
    const lines = (page.text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    for (const line of lines) {
      const quoted = line.match(/[“"]([^”"]{24,300})[”"]/g);
      if (quoted) {
        for (const rawQ of quoted) {
          const cleanQ = rawQ.replace(/^[“"]|[”"]$/g, '').trim();
          const key = cleanQ.toLowerCase();
          if (cleanQ.length >= 24 && !seen.has(key) && quotes.length < 20) {
            seen.add(key);
            quotes.push({
              id: generateId(),
              text: cleanQ,
              sourceFile: fileName,
              pageNumber: page.pageNumber,
              category: 'Study',
              fingerprint: computeImportFingerprint(fileName, cleanQ, null, 'quote'),
              saved: false,
            });
          }
        }
      }

      const prefixMatch =
        /^(?:quote|quotation|key takeaway|takeaway|principle|highlight)\s*:\s*(.+)$/i.exec(
          line
        );
      if (prefixMatch) {
        const cleanQ = prefixMatch[1].trim().replace(/^[“"]|[”"]$/g, '').trim();
        const key = cleanQ.toLowerCase();
        if (cleanQ.length >= 16 && !seen.has(key) && quotes.length < 20) {
          seen.add(key);
          quotes.push({
            id: generateId(),
            text: cleanQ,
            sourceFile: fileName,
            pageNumber: page.pageNumber,
            category: 'Study',
            fingerprint: computeImportFingerprint(fileName, cleanQ, null, 'quote'),
            saved: false,
          });
        }
      }
    }
  }

  return quotes;
}

function extractPdfFileFromClipboard(clipboardData: DataTransfer | null): {
  pdfFile: File | null;
  hasTextOnly: boolean;
} {
  if (!clipboardData) return { pdfFile: null, hasTextOnly: false };

  const files = Array.from(clipboardData.files ?? []);
  for (const file of files) {
    if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
      return { pdfFile: file, hasTextOnly: false };
    }
  }

  const items = Array.from(clipboardData.items ?? []);
  for (const item of items) {
    if (item.kind === 'file') {
      const f = item.getAsFile();
      if (f && (f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf'))) {
        return { pdfFile: f, hasTextOnly: false };
      }
    }
  }

  const plainText = clipboardData.getData('text/plain')?.trim() ?? '';
  return { pdfFile: null, hasTextOnly: plainText.length > 0 || files.length > 0 };
}

export const CaptureView: React.FC = () => {
  const { status: authStatus, session } = useAuth();
  const {
    state,
    pendingPdfPickerOpen,
    consumePendingPdfPickerOpen,
    saveNote,
    deleteNote,
    saveQuotation,
    deleteQuotation,
    confirmCanonicalScheduleImport,
    undoPdfImportBatch,
    setActivePage,
    openQuickActivitySheet,
    pushToast,
  } = useDayFlow();

  const authCreds = useMemo(
    () => ({
      accessToken: session?.access_token ?? null,
      isGuest: authStatus !== 'authenticated' || !session?.access_token,
    }),
    [session?.access_token, authStatus]
  );

  const todayISO = getTodayISO();
  const timeFormat = state.settings.timeFormat;
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const extractionAbortRef = useRef<AbortController | null>(null);
  const aiAbortRef = useRef<AbortController | null>(null);

  const [activeTab, setActiveTab] = useState<CaptureTab>('pdf');
  const [isDraggingPdf, setIsDraggingPdf] = useState(false);

  // 7-stage Capture Engine state
  const [pipelineStage, setPipelineStage] = useState<CapturePipelineStage>('idle');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [precheckWarnings, setPrecheckWarnings] = useState<string[]>([]);
  const [pageProgress, setPageProgress] = useState<{ processed: number; total: number } | null>(
    null
  );
  const [pdfExtraction, setPdfExtraction] = useState<SpatialLayoutExtractionResult | null>(null);
  const [canonicalDoc, setCanonicalDoc] = useState<CanonicalScheduleDocument | null>(null);
  const [pdfError, setPdfError] = useState('');
  const [extractedQuotes, setExtractedQuotes] = useState<PdfExtractedQuotation[]>([]);
  const [importingSchedule, setImportingSchedule] = useState(false);
  const [importedBatch, setImportedBatch] = useState<PdfImportBatchRecord | null>(null);
  const [undoingBatchId, setUndoingBatchId] = useState<string | null>(null);

  // Optional Gemini multi-batch scan state
  const [includeMultimodalSnapshots, setIncludeMultimodalSnapshots] = useState(false);
  const [aiAnalyzing, setAiAnalyzing] = useState(false);
  const [aiBatchProgress, setAiBatchProgress] = useState<{
    completed: number;
    total: number;
  } | null>(null);
  const [aiError, setAiError] = useState('');

  // Unsupported / Scanned -> Save to EKAGRA Library bridge state
  const [savingToLibrary, setSavingToLibrary] = useState(false);
  const [savedToLibraryId, setSavedToLibraryId] = useState<string | null>(null);
  const [librarySaveError, setLibrarySaveError] = useState('');

  // Quick notes & quotations library state
  const [searchQuery, setSearchQuery] = useState('');
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [noteTitle, setNoteTitle] = useState('');
  const [noteContent, setNoteContent] = useState('');
  const [noteCategory, setNoteCategory] = useState<ActivityCategory>('Study');
  const [noteLink, setNoteLink] = useState('');
  const [noteSaveFeedback, setNoteSaveFeedback] = useState('');

  // Handle "Import PDF" shortcut coming from Plan screen
  useEffect(() => {
    if (pendingPdfPickerOpen) {
      setActiveTab('pdf');
      consumePendingPdfPickerOpen();
      window.setTimeout(() => {
        fileInputRef.current?.click();
      }, 60);
    }
  }, [pendingPdfPickerOpen, consumePendingPdfPickerOpen]);

  // Clean up running background extraction/AI tasks if user leaves view
  useEffect(() => {
    return () => {
      extractionAbortRef.current?.abort();
      aiAbortRef.current?.abort();
    };
  }, []);

  const handleResetUpload = useCallback(() => {
    extractionAbortRef.current?.abort();
    aiAbortRef.current?.abort();
    setPipelineStage('idle');
    setSelectedFile(null);
    setPrecheckWarnings([]);
    setPageProgress(null);
    setPdfExtraction(null);
    setCanonicalDoc(null);
    setPdfError('');
    setAiError('');
    setAiBatchProgress(null);
    setExtractedQuotes([]);
    setImportedBatch(null);
    setSavedToLibraryId(null);
    setLibrarySaveError('');
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, []);

  const handleCancelExtraction = useCallback(() => {
    extractionAbortRef.current?.abort();
    extractionAbortRef.current = null;
    setPipelineStage('idle');
    setPageProgress(null);
    setPdfError('PDF extraction was cancelled.');
  }, []);

  const handleFilePicked = useCallback(
    async (file: File | null) => {
      if (!file) return;

      extractionAbortRef.current?.abort();
      aiAbortRef.current?.abort();

      setPipelineStage('uploading');
      setSelectedFile(file);
      setPrecheckWarnings([]);
      setPageProgress(null);
      setPdfError('');
      setAiError('');
      setAiBatchProgress(null);
      setPdfExtraction(null);
      setCanonicalDoc(null);
      setImportedBatch(null);
      setSavedToLibraryId(null);
      setLibrarySaveError('');
      setExtractedQuotes([]);

      const precheck = await precheckPdfFile(file);
      setPrecheckWarnings(precheck.warnings);
      if (!precheck.ok) {
        setPipelineStage('idle');
        setPdfError(precheck.errorMessage || 'Invalid PDF file.');
        if (fileInputRef.current) fileInputRef.current.value = '';
        return;
      }

      const controller = new AbortController();
      extractionAbortRef.current = controller;

      try {
        setPipelineStage('extracting_layout');
        const extraction = await extractPdfDocument(file, {
          maxPages: 250,
          signal: controller.signal,
          onProgress: (processed, total) => setPageProgress({ processed, total }),
        });

        if (controller.signal.aborted) return;

        setPdfExtraction(extraction);
        setIncludeMultimodalSnapshots(
          extraction.isScannedOrEmpty || extraction.hasComplexTables
        );

        setPipelineStage('classifying');
        await new Promise((r) => window.setTimeout(r, 0));
        if (controller.signal.aborted) return;

        setPipelineStage('interpreting');
        const { document } = interpretPdfToCanonicalSchedule({
          fileName: extraction.fileName,
          fileSize: extraction.fileSize,
          documentHash: extraction.documentHash,
          pages: extraction.pages,
          totalCharacters: extraction.totalCharacters,
          isScannedOrEmpty: extraction.isScannedOrEmpty,
          failedPages: extraction.failedPages,
          referenceDateISO: todayISO,
          existingActivities: state.activities,
        });

        setPipelineStage('validating');
        setCanonicalDoc(document);

        if (
          document.classification !== 'scanned_or_handwritten' &&
          document.classification !== 'unsupported_document'
        ) {
          setExtractedQuotes(extractQuotesFromExtractedPages(extraction.fileName, extraction.pages));
        }

        setPipelineStage('summary_config');

        if (document.classification === 'scanned_or_handwritten') {
          pushToast({
            type: 'warning',
            title: 'Scanned or image-only PDF detected',
            description:
              'Run optional Gemini Multimodal Scan below or save this PDF to EKAGRA Library.',
          });
        } else if (document.classification === 'unsupported_document') {
          pushToast({
            type: 'warning',
            title: 'Study resource detected — not imported to calendar',
            description:
              document.classificationReasons[0] ??
              'Save this document to your EKAGRA Library instead.',
          });
        } else {
          pushToast({
            type: document.validationState === 'valid' ? 'info' : 'warning',
            title: `${document.classificationLabel} ready for review`,
            description:
              document.validationState === 'valid'
                ? 'Review extracted weeks and click Confirm & Import when ready.'
                : document.issues[0]?.message ??
                  'Review flagged rules or start date before confirming import.',
          });
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        setPipelineStage('idle');
        setPdfError(
          err instanceof Error
            ? err.message
            : 'Could not read this PDF file. Please verify it is not password-protected or corrupted.'
        );
      } finally {
        if (extractionAbortRef.current === controller) {
          extractionAbortRef.current = null;
        }
        if (fileInputRef.current) fileInputRef.current.value = '';
      }
    },
    [state.activities, todayISO, pushToast]
  );

  // Support clipboard paste of .pdf files when PDF tab is active; reject pasted plain text as non-PDF
  useEffect(() => {
    if (activeTab !== 'pdf') return;

    const handleWindowPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isEditable =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      const { pdfFile, hasTextOnly } = extractPdfFileFromClipboard(e.clipboardData);

      if (pdfFile) {
        e.preventDefault();
        void handleFilePicked(pdfFile);
        return;
      }

      if (!isEditable && hasTextOnly) {
        e.preventDefault();
        setPdfError(
          'Pasted text is not a PDF file. Paste or upload a .pdf file to import a schedule.'
        );
      }
    };

    window.addEventListener('paste', handleWindowPaste);
    return () => window.removeEventListener('paste', handleWindowPaste);
  }, [activeTab, handleFilePicked]);

  const handleDropzonePaste = (e: React.ClipboardEvent<HTMLElement>) => {
    const { pdfFile, hasTextOnly } = extractPdfFileFromClipboard(e.clipboardData);
    if (pdfFile) {
      e.preventDefault();
      e.stopPropagation();
      void handleFilePicked(pdfFile);
      return;
    }
    if (hasTextOnly) {
      e.preventDefault();
      e.stopPropagation();
      setPdfError(
        'Pasted text is not a PDF file. Paste or upload a .pdf file to import a schedule.'
      );
    }
  };

  const handleAnalyzeWithGemini = async (forceMultimodal = false) => {
    if (!pdfExtraction || !canonicalDoc) return;

    aiAbortRef.current?.abort();
    const controller = new AbortController();
    aiAbortRef.current = controller;

    setAiAnalyzing(true);
    setAiError('');
    setAiBatchProgress({
      completed: 0,
      total: Math.max(1, Math.ceil(pdfExtraction.pages.length / 5)),
    });

    try {
      const useMultimodal =
        forceMultimodal || includeMultimodalSnapshots || pdfExtraction.isScannedOrEmpty;

      const batchResp = await analyzePdfInBatchesWithGemini({
        fileName: pdfExtraction.fileName,
        documentHash: pdfExtraction.documentHash,
        pages: pdfExtraction.pages,
        globalRules: canonicalDoc.globalRules,
        referenceDate: todayISO,
        sourceFile: selectedFile,
        useMultimodal,
        authCreds,
        batchSize: 5,
        signal: controller.signal,
        onProgress: (completed, total) => setAiBatchProgress({ completed, total }),
      });

      const updatedCanonical = mergeGeminiPlanIntoCanonical(
        canonicalDoc,
        batchResp.plan,
        state.activities,
        { partialCoverageWarning: batchResp.partialCoverageWarning }
      );
      setCanonicalDoc(updatedCanonical);

      if (batchResp.plan.quotations.length > 0) {
        setExtractedQuotes((prev) => {
          const seen = new Set(prev.map((q) => q.text.toLowerCase()));
          const additions = batchResp.plan.quotations.filter(
            (q) => !seen.has(q.text.toLowerCase())
          );
          return [...prev, ...additions];
        });
      }

      if (updatedCanonical.classification === 'unsupported_document') {
        pushToast({
          type: 'warning',
          title: 'Verified as study material (not a schedule)',
          description: 'You can save this document to your EKAGRA Library instead.',
        });
      } else {
        pushToast({
          type: batchResp.partialCoverageWarning ? 'warning' : 'success',
          title: 'Gemini AI extraction complete',
          description:
            batchResp.partialCoverageWarning ??
            `Merged ${batchResp.completedBatches} batch(es). Review and click Confirm & Import.`,
        });
      }
    } catch (err) {
      if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        setAiError('Gemini AI analysis was cancelled. Local schedule extraction remains active.');
      } else {
        setAiError(
          err instanceof Error ? err.message : 'Unable to reach Gemini analysis endpoint.'
        );
      }
    } finally {
      if (aiAbortRef.current === controller) {
        aiAbortRef.current = null;
      }
      setAiAnalyzing(false);
    }
  };

  const handleConfirmCanonicalImport = useCallback(
    async (
      doc: CanonicalScheduleDocument,
      mode: CanonicalImportMode,
      existingBatch: PdfImportBatchRecord | null
    ) => {
      if (importingSchedule) return;
      setImportingSchedule(true);
      setPipelineStage('confirming');
      try {
        const res = await confirmCanonicalScheduleImport(doc, mode, existingBatch);
        if (!res.ok || !res.batch) {
          setPipelineStage('summary_config');
          pushToast({
            type: 'error',
            title: 'Could not import schedule',
            description: res.error || 'Please resolve validation issues before importing.',
          });
          return;
        }
        setImportedBatch(res.batch);
        setPipelineStage('imported');
        pushToast({
          type: 'success',
          title:
            doc.classification === 'structured_roadmap'
              ? 'Roadmap saved to Capture Notes'
              : `Imported ${res.activitiesAdded} scheduled block${
                  res.activitiesAdded === 1 ? '' : 's'
                }`,
          description:
            doc.classification === 'structured_roadmap'
              ? `"${doc.fileName}" milestones saved without altering Calendar.`
              : `${res.batch.startDate ?? ''} to ${res.batch.endDate ?? ''} · Undo anytime from Import History.`,
        });
      } finally {
        setImportingSchedule(false);
      }
    },
    [importingSchedule, confirmCanonicalScheduleImport, pushToast]
  );

  const handleUndoImportBatch = async (batch: PdfImportBatchRecord) => {
    if (undoingBatchId) return;
    setUndoingBatchId(batch.id);
    try {
      const res = await undoPdfImportBatch(batch.id);
      if (!res.ok) {
        pushToast({
          type: 'error',
          title: 'Undo failed',
          description: res.error || 'Could not revert this import batch.',
        });
        return;
      }
      if (importedBatch?.id === batch.id) {
        setImportedBatch(null);
        setPipelineStage(canonicalDoc ? 'summary_config' : 'idle');
      }
      pushToast({
        type: 'info',
        title: `Reverted "${batch.fileName}"`,
        description: `Removed ${res.removedActivities} scheduled block${
          res.removedActivities === 1 ? '' : 's'
        }${res.removedNotes > 0 ? ` and ${res.removedNotes} note(s)` : ''}.`,
      });
    } finally {
      setUndoingBatchId(null);
    }
  };

  const handleSaveRejectedPdfToLibrary = async () => {
    if (!selectedFile || savingToLibrary || savedToLibraryId) return;
    setSavingToLibrary(true);
    setLibrarySaveError('');

    let createdId: string | null = null;
    try {
      const hasValidHeader = await validatePdfFileHeader(selectedFile).catch(() => false);
      if (!hasValidHeader) {
        throw new Error('This file does not appear to be a valid PDF document.');
      }

      const headroom = await checkStorageHeadroom(selectedFile.size);
      if (!headroom.ok) {
        throw new StorageQuotaError('Storage space is insufficient.');
      }

      const { duplicate, fileHash } = await findDuplicateLibraryResource(selectedFile);
      if (duplicate) {
        setSavedToLibraryId(duplicate.id);
        pushToast({
          type: 'info',
          title: 'Already in Library',
          description: `"${duplicate.title}" is already saved on your bookshelf.`,
        });
        return;
      }

      const analyzed = await analyzePdfForLibrary(selectedFile, selectedFile.name);
      const created = await createLibraryResourceApi(authCreds, {
        title: analyzed.title,
        subtitle: analyzed.subtitle,
        subject: analyzed.subject || 'General Studies',
        description: analyzed.description,
        resourceType: 'pdf',
        originalFileName: selectedFile.name,
        originalFileSize: selectedFile.size,
        fileHash,
        coverTemplate: analyzed.coverTemplate,
        totalPages: analyzed.totalPages,
        topics: analyzed.topics,
        lastReadPage: 1,
        analysisStatus: analyzed.analysisStatus,
        analysisNote: analyzed.analysisNote,
      });
      createdId = created.id;

      const withPdf = await uploadLibraryPdfFileApi(
        authCreds,
        created.id,
        selectedFile,
        selectedFile.name
      );

      await uploadLibraryCoverPngApi(authCreds, created.id, {
        title: analyzed.title,
        subtitle: analyzed.subtitle,
        subject: analyzed.subject || 'General Studies',
        templateId: analyzed.coverTemplate,
        totalPages: analyzed.totalPages,
      }).catch(() => withPdf);

      setSavedToLibraryId(created.id);
      pushToast({
        type: 'success',
        title: 'Saved to EKAGRA Library',
        description: `"${analyzed.title}" is now on your bookshelf.`,
      });
    } catch (err) {
      if (createdId) {
        await deleteLibraryResourceApi(authCreds, createdId).catch(() => undefined);
      }
      const msg =
        err instanceof StorageQuotaError
          ? 'Storage space is insufficient.'
          : err instanceof Error
          ? err.message
          : 'Could not save this PDF to your Library.';
      setLibrarySaveError(msg);
      pushToast({
        type: 'error',
        title: 'Could not save to Library',
        description: msg,
      });
    } finally {
      setSavingToLibrary(false);
    }
  };

  const handleSaveExtractedQuote = (q: PdfExtractedQuotation) => {
    saveQuotation({
      text: q.text,
      sourceFile: q.sourceFile,
      pageNumber: q.pageNumber,
      category: q.category,
      fingerprint: q.fingerprint,
    });
    setExtractedQuotes((prev) =>
      prev.map((item) => (item.id === q.id ? { ...item, saved: true } : item))
    );
    pushToast({
      type: 'success',
      title: 'Quotation saved',
      description: `From ${q.sourceFile} · p. ${q.pageNumber}`,
    });
  };

  const handleSaveExtractedQuoteAsNote = (q: PdfExtractedQuotation) => {
    saveNote({
      title: `${q.sourceFile} (p. ${q.pageNumber})`,
      content: q.text,
      category: q.category,
    });
    pushToast({
      type: 'success',
      title: 'Saved as Quick Note',
      description: 'Added to your searchable Capture notes.',
    });
  };

  const handleScheduleQuotation = (
    text: string,
    sourceLabel: string,
    category: ActivityCategory = 'Study'
  ) => {
    const existingToday = resolveActivitiesForDate(state.activities, todayISO);
    const slots = findAvailableSlots(existingToday, todayISO, 30, 8, 22);
    const firstSlot = slots[0];
    const start = firstSlot ? firstSlot.startTime : '16:00';
    const end = minutesToTime24(Math.min(23 * 60 + 45, parseTimeToMinutes(start) + 45));
    const snippet = text.trim().slice(0, 56);

    openQuickActivitySheet({
      initialDate: todayISO,
      initialStartTime: start,
      initialEndTime: end,
      initialTitle: `Review: ${snippet}${text.trim().length > 56 ? '...' : ''}`,
      initialDescription: `"${text.trim()}" — ${sourceLabel}`,
      initialCategory: category,
    });
  };

  // Auto-save note edits when editing an existing note in Capture library
  const parseNoteLink = (val: string) => {
    if (val.startsWith('activity:')) {
      return { linkedActivityId: val.slice(9), linkedTaskId: null, linkedFocusSessionId: null };
    }
    if (val.startsWith('task:')) {
      return { linkedActivityId: null, linkedTaskId: val.slice(5), linkedFocusSessionId: null };
    }
    if (val.startsWith('session:')) {
      return { linkedActivityId: null, linkedTaskId: null, linkedFocusSessionId: val.slice(8) };
    }
    return { linkedActivityId: null, linkedTaskId: null, linkedFocusSessionId: null };
  };

  useEffect(() => {
    if (!editingNoteId) return;
    if (!noteTitle.trim() && !noteContent.trim()) return;
    setNoteSaveFeedback('Saving...');
    const t = window.setTimeout(() => {
      saveNote({
        id: editingNoteId,
        title: noteTitle || 'Untitled note',
        content: noteContent,
        category: noteCategory,
        ...parseNoteLink(noteLink),
      });
      setNoteSaveFeedback('Saved locally');
    }, 350);
    return () => window.clearTimeout(t);
  }, [editingNoteId, noteTitle, noteContent, noteCategory, noteLink, saveNote]);

  const handleSubmitNewNote = (e: React.FormEvent) => {
    e.preventDefault();
    if (!noteTitle.trim() && !noteContent.trim()) return;
    const saved = saveNote({
      id: editingNoteId ?? undefined,
      title: noteTitle || 'Quick note',
      content: noteContent,
      category: noteCategory,
      ...parseNoteLink(noteLink),
    });
    setEditingNoteId(null);
    setNoteTitle('');
    setNoteContent('');
    setNoteLink('');
    setNoteSaveFeedback('');
    pushToast({
      type: 'success',
      title: editingNoteId ? 'Note updated' : 'Note saved',
      description: saved.title || 'Saved to Capture',
    });
  };

  const handleLoadNoteForEdit = (note: QuickNote) => {
    setEditingNoteId(note.id);
    setNoteTitle(note.title);
    setNoteContent(note.content);
    setNoteCategory(note.category);
    if (note.linkedActivityId) setNoteLink(`activity:${note.linkedActivityId}`);
    else if (note.linkedTaskId) setNoteLink(`task:${note.linkedTaskId}`);
    else if (note.linkedFocusSessionId) setNoteLink(`session:${note.linkedFocusSessionId}`);
    else setNoteLink('');
    setNoteSaveFeedback('Editing (auto-saves)');
  };

  const resolveLinkLabel = (note: QuickNote): string | null => {
    if (note.linkedActivityId) {
      const act = state.activities.find((a) => a.id === note.linkedActivityId);
      return act ? `Activity: ${act.title}` : null;
    }
    if (note.linkedTaskId) {
      const t = state.tasks.find((task) => task.id === note.linkedTaskId);
      return t ? `Task: ${t.title}` : null;
    }
    if (note.linkedFocusSessionId) {
      const s = state.focusSessions.find((sess) => sess.id === note.linkedFocusSessionId);
      return s ? `Session: ${s.activityTitle || 'Deep Focus'} (${s.date})` : null;
    }
    return null;
  };

  const filteredNotes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return state.notes;
    return state.notes.filter(
      (n) =>
        n.title.toLowerCase().includes(q) ||
        n.content.toLowerCase().includes(q) ||
        n.category.toLowerCase().includes(q)
    );
  }, [state.notes, searchQuery]);

  const filteredQuotes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return state.quotations;
    return state.quotations.filter(
      (quote) =>
        quote.text.toLowerCase().includes(q) ||
        quote.sourceFile.toLowerCase().includes(q) ||
        quote.category.toLowerCase().includes(q)
    );
  }, [state.quotations, searchQuery]);

  const isExtractingBusy =
    pipelineStage === 'uploading' ||
    pipelineStage === 'extracting_layout' ||
    pipelineStage === 'classifying' ||
    pipelineStage === 'interpreting' ||
    pipelineStage === 'validating';

  const isSupportedScheduleDoc =
    canonicalDoc !== null &&
    canonicalDoc.classification !== 'scanned_or_handwritten' &&
    canonicalDoc.classification !== 'unsupported_document';

  const recentBatches = state.importBatches ?? [];

  return (
    <div className="space-y-6">
      {/* Header + Clean Section Switch */}
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-[var(--df-text)] sm:text-3xl">
            Capture
          </h1>
          <p className="mt-0.5 text-xs text-[var(--df-text-muted)]">
            Parse multi-page PDF schedules with full preview &amp; rule controls, or jot down notes &amp; study quotes.
          </p>
        </div>

        <div className="inline-flex items-center rounded-xl bg-[var(--df-surface-subtle)] p-1 self-start">
          <button
            type="button"
            onClick={() => setActiveTab('pdf')}
            className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-lg px-4 text-xs font-semibold transition-colors whitespace-nowrap ${
              activeTab === 'pdf'
                ? 'bg-[var(--df-surface)] text-[var(--df-text)]'
                : 'text-[var(--df-text-muted)] hover:text-[var(--df-text)]'
            }`}
          >
            <BiIcon name="file-earmark-arrow-up" className="text-sm" />
            PDF to Schedule
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('notes')}
            className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-lg px-4 text-xs font-semibold transition-colors whitespace-nowrap ${
              activeTab === 'notes'
                ? 'bg-[var(--df-surface)] text-[var(--df-text)]'
                : 'text-[var(--df-text-muted)] hover:text-[var(--df-text)]'
            }`}
          >
            <BiIcon name="journal-text" className="text-sm" />
            Notes &amp; Quotes ({state.notes.length + state.quotations.length})
          </button>
        </div>
      </div>

      {/* SECTION A: UNIVERSAL PDF TO SCHEDULE */}
      {activeTab === 'pdf' && (
        <div className="space-y-6">
          {/* Upload Dropzone + Clipboard PDF Paste + Pipeline Progress */}
          <section
            tabIndex={0}
            onPaste={handleDropzonePaste}
            onDragOver={(e) => {
              e.preventDefault();
              setIsDraggingPdf(true);
            }}
            onDragLeave={() => setIsDraggingPdf(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDraggingPdf(false);
              handleFilePicked(e.dataTransfer.files?.[0] ?? null);
            }}
            className={`rounded-2xl border border-dashed p-6 text-center transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--df-accent)] ${
              isDraggingPdf
                ? 'border-[var(--df-accent)] bg-[var(--df-accent-soft)]'
                : 'border-[var(--df-border-strong)] bg-[var(--df-surface)]'
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept="application/pdf,.pdf"
              onChange={(e) => handleFilePicked(e.target.files?.[0] ?? null)}
              className="hidden"
            />
            <div className="mx-auto flex max-w-lg flex-col items-center">
              <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-[var(--df-accent-soft)] text-[var(--df-accent-soft-fg)]">
                <BiIcon name="file-earmark-text" className="text-xl" />
              </div>
              <h2 className="mt-3 font-display text-lg font-bold text-[var(--df-text)]">
                Upload or paste a study schedule PDF
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-[var(--df-text-muted)]">
                Supports dated schedules, relative Week 1–N plans, multi-page subject grids, recurring weekday timetables, and roadmaps (up to 250 pages). Nothing enters Calendar until you click Confirm &amp; Import.
              </p>

              <div className="mt-4 flex flex-wrap items-center justify-center gap-2.5">
                <button
                  type="button"
                  disabled={isExtractingBusy || aiAnalyzing || importingSchedule}
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex min-h-[42px] items-center gap-2 rounded-xl bg-[var(--df-accent)] px-5 text-xs font-semibold text-[var(--df-accent-fg)] transition-transform hover:brightness-95 active:scale-[0.98] disabled:opacity-60 whitespace-nowrap"
                >
                  <BiIcon name="file-earmark-arrow-up" className="text-sm" />
                  {isExtractingBusy ? STAGE_LABELS[pipelineStage] : 'Choose PDF file'}
                </button>

                {isExtractingBusy && (
                  <button
                    type="button"
                    onClick={handleCancelExtraction}
                    className="inline-flex min-h-[42px] items-center rounded-xl border border-[var(--df-border)] bg-[var(--df-bg)] px-4 text-xs font-semibold text-[var(--df-text)] hover:border-[var(--df-border-strong)] whitespace-nowrap"
                  >
                    Cancel
                  </button>
                )}
              </div>

              {pipelineStage !== 'idle' && (
                <p
                  aria-live="polite"
                  className="mt-3 font-mono text-xs tabular-nums text-[var(--df-text-muted)]"
                >
                  Stage: {STAGE_LABELS[pipelineStage]}
                  {isExtractingBusy && pageProgress
                    ? ` · Processing page ${pageProgress.processed} / ${pageProgress.total}`
                    : ''}
                </p>
              )}

              {precheckWarnings.length > 0 && (
                <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">
                  {precheckWarnings[0]}
                </p>
              )}

              {pdfError && (
                <p
                  role="alert"
                  className="mt-3 text-xs font-medium text-rose-600 dark:text-rose-400"
                >
                  {pdfError}
                </p>
              )}
            </div>
          </section>

          {/* SCANNED OR UNSUPPORTED DOCUMENT CARD + LIBRARY BRIDGE */}
          {pdfExtraction &&
            canonicalDoc &&
            (canonicalDoc.classification === 'scanned_or_handwritten' ||
              canonicalDoc.classification === 'unsupported_document') && (
              <section
                role="alert"
                className="space-y-4 rounded-2xl border border-amber-300 bg-amber-50/70 p-5 dark:border-amber-900/50 dark:bg-amber-950/25"
              >
                <div className="flex items-start gap-3">
                  <BiIcon
                    name={
                      canonicalDoc.classification === 'scanned_or_handwritten'
                        ? 'file-earmark-image'
                        : 'book-half'
                    }
                    className="mt-0.5 text-lg shrink-0 text-amber-700 dark:text-amber-300"
                  />
                  <div className="space-y-1">
                    <p className="text-xs font-semibold text-[var(--df-text-muted)]">
                      {canonicalDoc.fileName} · {canonicalDoc.classificationLabel}
                    </p>
                    <h3 className="text-sm font-bold leading-relaxed text-[var(--df-text)]">
                      {canonicalDoc.classification === 'scanned_or_handwritten'
                        ? 'No selectable schedule text found in this PDF'
                        : 'Non-schedule document rejected from Calendar import'}
                    </h3>
                    <p className="text-xs leading-relaxed text-[var(--df-text-muted)]">
                      {canonicalDoc.classificationReasons[0] ??
                        'Save this document to EKAGRA Library or retry with another PDF.'}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  {selectedFile && !savedToLibraryId && (
                    <button
                      type="button"
                      disabled={savingToLibrary}
                      onClick={() => void handleSaveRejectedPdfToLibrary()}
                      className="inline-flex min-h-[40px] items-center gap-2 rounded-xl bg-[var(--df-accent)] px-4 text-xs font-semibold text-[var(--df-accent-fg)] disabled:opacity-60 whitespace-nowrap"
                    >
                      <BiIcon
                        name={savingToLibrary ? 'arrow-repeat' : 'book'}
                        spin={savingToLibrary}
                        className="text-sm"
                      />
                      {savingToLibrary ? 'Saving to Library...' : 'Save to Library'}
                    </button>
                  )}

                  {savedToLibraryId && (
                    <button
                      type="button"
                      onClick={() => setActivePage('library')}
                      className="inline-flex min-h-[40px] items-center gap-2 rounded-xl bg-[var(--df-accent)] px-4 text-xs font-semibold text-[var(--df-accent-fg)] whitespace-nowrap"
                    >
                      <BiIcon name="journals" className="text-sm" />
                      Open in Library
                    </button>
                  )}

                  {canonicalDoc.classification === 'scanned_or_handwritten' && (
                    <>
                      <button
                        type="button"
                        disabled={aiAnalyzing}
                        onClick={() => void handleAnalyzeWithGemini(true)}
                        className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-[var(--df-border-strong)] bg-[var(--df-surface)] px-4 text-xs font-semibold text-[var(--df-text)] hover:border-[var(--df-accent)] disabled:opacity-60 whitespace-nowrap"
                      >
                        <BiIcon name="stars" className="text-xs" />
                        {aiAnalyzing
                          ? aiBatchProgress
                            ? `Scanning batch ${aiBatchProgress.completed}/${aiBatchProgress.total}...`
                            : 'Scanning pages...'
                          : 'Try Gemini Multimodal Scan'}
                      </button>
                      {aiAnalyzing && (
                        <button
                          type="button"
                          onClick={() => aiAbortRef.current?.abort()}
                          className="inline-flex min-h-[40px] items-center rounded-xl border border-[var(--df-border)] bg-[var(--df-surface)] px-3 text-xs font-semibold text-[var(--df-text)] whitespace-nowrap"
                        >
                          Cancel AI Scan
                        </button>
                      )}
                    </>
                  )}
                </div>

                {canonicalDoc.classification === 'scanned_or_handwritten' && (
                  <p className="text-[11px] text-[var(--df-text-subtle)]">
                    Consent notice: clicking Try Gemini Multimodal Scan renders up to 6 page snapshots and sends them to the configured server Gemini API.
                  </p>
                )}

                {savedToLibraryId && (
                  <p className="text-xs font-semibold text-[var(--df-accent-soft-fg)]">
                    Saved to your EKAGRA Library bookshelf without modifying Calendar.
                  </p>
                )}
                {librarySaveError && (
                  <p className="text-xs font-medium text-rose-600 dark:text-rose-400">
                    {librarySaveError}
                  </p>
                )}
                {aiError && (
                  <p role="alert" className="text-xs font-medium text-rose-600 dark:text-rose-400">
                    {aiError}
                  </p>
                )}
              </section>
            )}

          {/* MULTI-STAGE CANONICAL SCHEDULE PREVIEW + RULE EDITOR + EXPLICIT CONFIRM */}
          {pdfExtraction && canonicalDoc && isSupportedScheduleDoc && (
            <div className="space-y-6">
              <CanonicalSchedulePreview
                document={canonicalDoc}
                onChangeDocument={setCanonicalDoc}
                appState={state}
                timeFormat={timeFormat}
                importing={importingSchedule}
                importedBatch={importedBatch}
                onConfirmImport={handleConfirmCanonicalImport}
                onOpenCalendar={() => setActivePage('calendar')}
                onResetUpload={handleResetUpload}
              />

              {/* Optional Gemini AI Multi-Batch Verification */}
              <section className="rounded-2xl border border-[var(--df-border)] bg-[var(--df-surface)] p-5">
                <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
                  <div className="space-y-1">
                    <p className="text-xs leading-relaxed text-[var(--df-text-muted)]">
                      Optional AI assist: send extracted pages in chunked 5-page batches to{' '}
                      <span className="font-semibold text-[var(--df-text)]">Gemini AI</span>{' '}
                      with your global rules context. Deterministic validation still verifies dates, breaks, and overlaps.
                    </p>
                    <p className="text-[11px] text-[var(--df-text-subtle)]">
                      Consent notice: PDF content is sent to Gemini only when you explicitly click Analyze with Gemini AI.
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] font-medium text-[var(--df-text)]">
                      <input
                        type="checkbox"
                        checked={includeMultimodalSnapshots}
                        onChange={(e) => setIncludeMultimodalSnapshots(e.target.checked)}
                        className="h-3.5 w-3.5 rounded border-[var(--df-border-strong)] accent-[var(--df-accent)]"
                      />
                      <span>Page snapshots</span>
                    </label>

                    <button
                      type="button"
                      disabled={aiAnalyzing}
                      onClick={() => void handleAnalyzeWithGemini(false)}
                      className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border border-[var(--df-border)] bg-[var(--df-bg)] px-3.5 text-xs font-semibold text-[var(--df-text)] hover:border-[var(--df-border-strong)] disabled:opacity-60 whitespace-nowrap"
                    >
                      <BiIcon name="stars" className="text-xs" />
                      {aiAnalyzing
                        ? aiBatchProgress
                          ? `Batch ${aiBatchProgress.completed}/${aiBatchProgress.total}...`
                          : 'Analyzing...'
                        : 'Analyze with Gemini AI'}
                    </button>

                    {aiAnalyzing && (
                      <button
                        type="button"
                        onClick={() => aiAbortRef.current?.abort()}
                        className="inline-flex min-h-[38px] items-center rounded-xl border border-[var(--df-border)] bg-[var(--df-bg)] px-3 text-xs font-semibold text-[var(--df-text)] whitespace-nowrap"
                      >
                        Cancel
                      </button>
                    )}
                  </div>
                </div>
                {aiError && (
                  <p role="alert" className="mt-2.5 text-xs font-medium text-rose-600 dark:text-rose-400">
                    {aiError}
                  </p>
                )}
              </section>

              {/* Separate Quotations & Study Notes Review */}
              <section className="rounded-2xl border border-[var(--df-border)] bg-[var(--df-surface)] p-5">
                <div className="border-b border-[var(--df-border)] pb-3">
                  <h3 className="font-display text-base font-bold text-[var(--df-text)]">
                    Quotations &amp; study notes
                  </h3>
                  <p className="text-xs text-[var(--df-text-muted)]">
                    Kept separate from Calendar. Save key ideas or turn one into a study session.
                  </p>
                </div>

                {extractedQuotes.length === 0 ? (
                  <p className="py-5 text-center text-xs text-[var(--df-text-muted)]">
                    No distinct quotations or highlight notes detected in this PDF.
                  </p>
                ) : (
                  <div className="divide-y divide-[var(--df-border)]">
                    {extractedQuotes.map((q) => (
                      <div key={q.id} className="py-3.5">
                        <textarea
                          rows={2}
                          value={q.text}
                          onChange={(e) =>
                            setExtractedQuotes((prev) =>
                              prev.map((item) =>
                                item.id === q.id ? { ...item, text: e.target.value } : item
                              )
                            )
                          }
                          className="w-full resize-none rounded-lg border border-transparent bg-transparent text-xs leading-relaxed text-[var(--df-text)] focus:border-[var(--df-border-strong)] focus:bg-[var(--df-bg)] focus:p-2 focus:outline-none"
                        />
                        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                          <span className="font-mono text-[11px] tabular-nums text-[var(--df-text-muted)]">
                            {q.sourceFile} · p. {q.pageNumber} · {q.category}
                          </span>
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              disabled={q.saved}
                              onClick={() => handleSaveExtractedQuote(q)}
                              className="inline-flex h-8 items-center gap-1 rounded-lg border border-[var(--df-border)] bg-[var(--df-bg)] px-2.5 text-xs font-semibold text-[var(--df-text)] disabled:opacity-50 whitespace-nowrap"
                            >
                              <BiIcon name="quote" className="text-xs" />
                              {q.saved ? 'Saved' : 'Save quote'}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleSaveExtractedQuoteAsNote(q)}
                              className="inline-flex h-8 items-center gap-1 rounded-lg border border-[var(--df-border)] bg-[var(--df-bg)] px-2.5 text-xs font-semibold text-[var(--df-text)] whitespace-nowrap"
                            >
                              <BiIcon name="journal-text" className="text-xs" />
                              To note
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                handleScheduleQuotation(
                                  q.text,
                                  `${q.sourceFile} p.${q.pageNumber}`,
                                  q.category
                                )
                              }
                              className="inline-flex h-8 items-center gap-1 rounded-lg bg-[var(--df-accent)] px-2.5 text-xs font-semibold text-[var(--df-accent-fg)] whitespace-nowrap"
                            >
                              <BiIcon name="calendar-plus" className="text-xs" />
                              Schedule study
                            </button>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          )}

          {/* TRANSACTIONAL PDF IMPORT HISTORY + UNDO */}
          {recentBatches.length > 0 && (
            <section className="rounded-2xl border border-[var(--df-border)] bg-[var(--df-surface)] p-5">
              <div className="border-b border-[var(--df-border)] pb-3">
                <h3 className="font-display text-base font-bold text-[var(--df-text)]">
                  Schedule Import History
                </h3>
                <p className="text-xs text-[var(--df-text-muted)]">
                  Each confirmed PDF import creates an isolated batch you can revert cleanly without affecting other calendar blocks.
                </p>
              </div>
              <ul className="divide-y divide-[var(--df-border)]">
                {recentBatches.slice(0, 10).map((batch) => (
                  <li
                    key={batch.id}
                    className="flex flex-col justify-between gap-3 py-3 sm:flex-row sm:items-center"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <p className="truncate text-xs font-semibold text-[var(--df-text)]">
                        {batch.fileName}
                      </p>
                      <p className="font-mono text-[11px] tabular-nums text-[var(--df-text-muted)]">
                        Imported {batch.importedAt.slice(0, 10)} ·{' '}
                        {batch.startDate && batch.endDate
                          ? `${batch.startDate} to ${batch.endDate} · `
                          : ''}
                        {batch.sessionsCount} blocks · {batch.totalHours}h
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={undoingBatchId === batch.id}
                      onClick={() => void handleUndoImportBatch(batch)}
                      className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-[var(--df-border)] bg-[var(--df-bg)] px-3 text-xs font-semibold text-rose-600 hover:border-rose-400 disabled:opacity-50 dark:text-rose-400 whitespace-nowrap"
                    >
                      <BiIcon name="arrow-counterclockwise" className="text-xs" />
                      {undoingBatchId === batch.id ? 'Reverting...' : 'Undo Import'}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}


      {/* SECTION B: QUICK NOTES & SAVED QUOTATIONS */}
      {activeTab === 'notes' && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 lg:items-start">
          {/* Quick Note Composer */}
          <section className="rounded-3xl border border-[var(--df-border)] bg-[var(--df-surface)] p-5 lg:col-span-5">
            <div className="flex items-center justify-between">
              <h2 className="font-display text-base font-bold text-[var(--df-text)]">
                {editingNoteId ? 'Editing note' : 'New quick note'}
              </h2>
              {noteSaveFeedback && (
                <span className="text-[11px] font-medium text-[var(--df-text-muted)]">
                  {noteSaveFeedback}
                </span>
              )}
            </div>

            <form onSubmit={handleSubmitNewNote} className="mt-4 space-y-3">
              <input
                type="text"
                value={noteTitle}
                onChange={(e) => setNoteTitle(e.target.value)}
                placeholder="Note title"
                className="w-full rounded-xl border border-[var(--df-border)] bg-[var(--df-bg)] px-3 py-2.5 text-sm font-medium text-[var(--df-text)] placeholder:text-[var(--df-text-subtle)] focus:border-[var(--df-border-strong)] focus:outline-none"
              />

              <textarea
                rows={6}
                value={noteContent}
                onChange={(e) => setNoteContent(e.target.value)}
                placeholder="Write clearly without clutter..."
                className="w-full resize-y rounded-xl border border-[var(--df-border)] bg-[var(--df-bg)] px-3 py-2.5 text-sm leading-relaxed text-[var(--df-text)] placeholder:text-[var(--df-text-subtle)] focus:border-[var(--df-border-strong)] focus:outline-none"
              />

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <select
                  value={noteCategory}
                  onChange={(e) => setNoteCategory(e.target.value as ActivityCategory)}
                  aria-label="Note category"
                  className="rounded-xl border border-[var(--df-border)] bg-[var(--df-bg)] px-3 py-2 text-xs text-[var(--df-text)]"
                >
                  {CATEGORIES.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>

                <select
                  value={noteLink}
                  onChange={(e) => setNoteLink(e.target.value)}
                  aria-label="Link note"
                  className="rounded-xl border border-[var(--df-border)] bg-[var(--df-bg)] px-3 py-2 text-xs text-[var(--df-text)]"
                >
                  <option value="">No link</option>
                  {state.activities.slice(0, 12).map((a) => (
                    <option key={a.id} value={`activity:${a.id}`}>
                      Activity: {a.title}
                    </option>
                  ))}
                  {state.tasks.slice(0, 12).map((t) => (
                    <option key={t.id} value={`task:${t.id}`}>
                      Task: {t.title}
                    </option>
                  ))}
                  {state.focusSessions.slice(0, 8).map((s) => (
                    <option key={s.id} value={`session:${s.id}`}>
                      Session: {s.activityTitle || 'Deep Focus'} ({s.date})
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                {editingNoteId && (
                  <button
                    type="button"
                    onClick={() => {
                      setEditingNoteId(null);
                      setNoteTitle('');
                      setNoteContent('');
                      setNoteLink('');
                      setNoteSaveFeedback('');
                    }}
                    className="rounded-xl border border-[var(--df-border)] px-3.5 py-2 text-xs font-medium text-[var(--df-text-muted)]"
                  >
                    Done editing
                  </button>
                )}
                <button
                  type="submit"
                  className="rounded-xl bg-[var(--df-accent)] px-4 py-2 text-xs font-semibold text-[var(--df-accent-fg)]"
                >
                  {editingNoteId ? 'Save & close' : 'Save note'}
                </button>
              </div>
            </form>
          </section>

          {/* Searchable Notes & Quotations Feed */}
          <div className="space-y-5 lg:col-span-7">
            <div className="relative">
              <BiIcon
                name="search"
                className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-sm text-[var(--df-text-subtle)]"
              />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search notes and saved PDF quotations..."
                aria-label="Search saved notes and quotations"
                className="w-full rounded-2xl border border-[var(--df-border)] bg-[var(--df-surface)] py-3 pr-4 pl-10 text-sm text-[var(--df-text)] placeholder:text-[var(--df-text-subtle)] focus:border-[var(--df-border-strong)] focus:outline-none"
              />
            </div>

            {/* Saved Quick Notes */}
            <section className="space-y-2.5">
              <h3 className="text-xs font-semibold text-[var(--df-text-muted)]">
                Quick notes ({filteredNotes.length})
              </h3>
              {filteredNotes.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-[var(--df-border-strong)] p-6 text-center text-xs text-[var(--df-text-muted)]">
                  {searchQuery ? 'No matching notes.' : 'No quick notes yet. Jot something down on the left or during Focus Mode.'}
                </div>
              ) : (
                filteredNotes.map((note) => {
                  const linkText = resolveLinkLabel(note);
                  return (
                    <div
                      key={note.id}
                      className="rounded-2xl border border-[var(--df-border)] bg-[var(--df-surface)] p-4"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <button
                          type="button"
                          onClick={() => handleLoadNoteForEdit(note)}
                          className="min-w-0 flex-1 text-left"
                        >
                          <p className="truncate text-sm font-semibold text-[var(--df-text)]">
                            {note.title || 'Untitled note'}
                          </p>
                          <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-[var(--df-text-muted)]">
                            {note.content}
                          </p>
                          <p className="mt-2 text-[11px] text-[var(--df-text-subtle)]">
                            {note.category}
                            {linkText ? ` · ${linkText}` : ''}
                            {' · '}
                            {note.updatedAt.slice(0, 10)}
                          </p>
                        </button>

                        <button
                          type="button"
                          onClick={() => deleteNote(note.id)}
                          aria-label={`Delete ${note.title || 'note'}`}
                          className="rounded-lg p-1.5 text-[var(--df-text-subtle)] hover:text-rose-600"
                        >
                          <BiIcon name="trash3" className="text-xs" />
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </section>

            {/* Saved PDF Quotations */}
            <section className="space-y-2.5">
              <h3 className="text-xs font-semibold text-[var(--df-text-muted)]">
                Saved quotations ({filteredQuotes.length})
              </h3>
              {filteredQuotes.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-[var(--df-border-strong)] p-6 text-center text-xs text-[var(--df-text-muted)]">
                  {searchQuery ? 'No matching quotations.' : 'Import a PDF to extract and save study quotes here.'}
                </div>
              ) : (
                filteredQuotes.map((q: StudyQuotation) => (
                  <div
                    key={q.id}
                    className="rounded-2xl border border-[var(--df-border)] bg-[var(--df-surface)] p-4"
                  >
                    <p className="text-sm italic leading-relaxed text-[var(--df-text)]">
                      &ldquo;{q.text}&rdquo;
                    </p>
                    <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs text-[var(--df-text-muted)]">
                        {q.sourceFile}
                        {q.pageNumber ? ` · p. ${q.pageNumber}` : ''} · {q.category}
                      </span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() =>
                            handleScheduleQuotation(
                              q.text,
                              q.pageNumber ? `${q.sourceFile} p.${q.pageNumber}` : q.sourceFile,
                              q.category
                            )
                          }
                          className="inline-flex h-8 items-center gap-1 rounded-lg bg-[var(--df-accent-soft)] px-2.5 text-xs font-semibold text-[var(--df-accent-soft-fg)]"
                        >
                          <BiIcon name="calendar-plus" className="text-xs" />
                          Schedule review
                        </button>
                        <button
                          type="button"
                          onClick={() => deleteQuotation(q.id)}
                          aria-label="Delete quotation"
                          className="rounded-lg p-1.5 text-[var(--df-text-subtle)] hover:text-rose-600"
                        >
                          <BiIcon name="trash3" className="text-xs" />
                        </button>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </section>
          </div>
        </div>
      )}
    </div>
  );
};
