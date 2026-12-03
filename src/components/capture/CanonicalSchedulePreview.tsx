import React, { useEffect, useMemo, useState } from 'react';
import { BiIcon } from '../ui/BiIcon';
import type {
  ActivityCategory,
  DayFlowState,
  PdfImportBatchRecord,
  TimeFormat,
} from '../../types/dayflow';
import type {
  CanonicalRecoveryPolicy,
  CanonicalScheduleDocument,
  CanonicalScheduleSession,
} from '../../types/pdfSchedule';
import {
  formatDurationCompact,
  formatTimeDisplay,
  getActivityDurationMinutes,
} from '../../utils/dateTime';
import {
  computeImportDiff,
  detectDuplicatePdfImport,
  type CanonicalImportMode,
} from '../../utils/capture/canonicalBridge';
import {
  recalculateCanonicalDocumentTotals,
  resolveCanonicalScheduleDates,
} from '../../utils/capture/dateRecurrenceResolver';
import { validateCanonicalDocument } from '../../utils/capture/validationEngine';
import { WEEKDAY_FULL_NAMES } from '../../utils/pdfSchemaValidator';

const CATEGORIES: ActivityCategory[] = [
  'Study',
  'Work',
  'Deep Focus',
  'Health',
  'Personal',
  'Admin',
];

interface CanonicalSchedulePreviewProps {
  document: CanonicalScheduleDocument;
  onChangeDocument: (next: CanonicalScheduleDocument) => void;
  appState: DayFlowState;
  timeFormat: TimeFormat;
  importing: boolean;
  importedBatch: PdfImportBatchRecord | null;
  onConfirmImport: (
    doc: CanonicalScheduleDocument,
    mode: CanonicalImportMode,
    existingBatch: PdfImportBatchRecord | null
  ) => Promise<void>;
  onOpenCalendar: () => void;
  onResetUpload: () => void;
}

export const CanonicalSchedulePreview: React.FC<CanonicalSchedulePreviewProps> = ({
  document,
  onChangeDocument,
  appState,
  timeFormat,
  importing,
  importedBatch,
  onConfirmImport,
  onOpenCalendar,
  onResetUpload,
}) => {
  const [selectedWeekIndex, setSelectedWeekIndex] = useState<number>(
    document.weeks[0]?.weekIndex ?? 1
  );
  const [expandedSessionIds, setExpandedSessionIds] = useState<Record<string, boolean>>({});
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<{
    title: string;
    startTime: string;
    endTime: string;
    endDayOffset: 0 | 1;
    category: ActivityCategory;
    fullDescription: string;
  } | null>(null);
  const [customOffInput, setCustomOffInput] = useState<string>('');
  const [duplicateModalOpen, setDuplicateModalOpen] = useState(false);

  useEffect(() => {
    setSelectedWeekIndex(document.weeks[0]?.weekIndex ?? 1);
    setExpandedSessionIds({});
    setEditingSessionId(null);
    setEditDraft(null);
    setDuplicateModalOpen(false);
  }, [document.documentHash]);

  const activeWeek = useMemo(() => {
    if (document.weeks.length === 0) return null;
    return (
      document.weeks.find((w) => w.weekIndex === selectedWeekIndex) ?? document.weeks[0]
    );
  }, [document.weeks, selectedWeekIndex]);

  const duplicateCheck = useMemo(
    () => detectDuplicatePdfImport(document, appState),
    [document, appState]
  );

  const duplicateDiff = useMemo(() => {
    if (!duplicateCheck.isDuplicate) return null;
    return computeImportDiff(document, appState.activities, duplicateCheck.existingBatch);
  }, [duplicateCheck, document, appState.activities]);

  const applyResolvedAndValidate = (nextDoc: CanonicalScheduleDocument) => {
    const validated = validateCanonicalDocument(nextDoc, appState.activities);
    onChangeDocument(validated);
  };

  const handleStartDateChange = (nextStart: string) => {
    const clean = nextStart.trim() || null;
    const resolved = resolveCanonicalScheduleDates(document, {
      startDate: clean,
      dateConfirmedByUser: Boolean(clean),
    });
    applyResolvedAndValidate(resolved);
  };

  const handleRecoveryPolicyChange = (policy: CanonicalRecoveryPolicy) => {
    const nextWd =
      policy === 'fixed_weekday' && document.globalRules.recoveryWeekday === null
        ? 0
        : document.globalRules.recoveryWeekday;
    const resolved = resolveCanonicalScheduleDates(document, {
      recoveryPolicy: policy,
      recoveryWeekday: nextWd,
    });
    applyResolvedAndValidate(resolved);
  };

  const handleRecoveryWeekdayChange = (wd: number) => {
    const resolved = resolveCanonicalScheduleDates(document, {
      recoveryPolicy: 'fixed_weekday',
      recoveryWeekday: wd,
    });
    applyResolvedAndValidate(resolved);
  };

  const handleAddCustomOff = () => {
    if (!customOffInput.trim()) return;
    const nextOff = Array.from(
      new Set([...document.globalRules.customDaysOff, customOffInput.trim()])
    );
    const resolved = resolveCanonicalScheduleDates(document, { customDaysOff: nextOff });
    applyResolvedAndValidate(resolved);
    setCustomOffInput('');
  };

  const handleRemoveCustomOff = (iso: string) => {
    const nextOff = document.globalRules.customDaysOff.filter((d) => d !== iso);
    const resolved = resolveCanonicalScheduleDates(document, { customDaysOff: nextOff });
    applyResolvedAndValidate(resolved);
  };

  const handleUpdateBreakWindow = (
    breakId: string,
    patch: { startTime?: string; endTime?: string }
  ) => {
    const nextBreaks = document.globalRules.breaks.map((b) =>
      b.id === breakId ? { ...b, ...patch } : b
    );
    const updated: CanonicalScheduleDocument = {
      ...document,
      globalRules: {
        ...document.globalRules,
        breaks: nextBreaks,
      },
    };
    applyResolvedAndValidate(updated);
  };

  const handleToggleSession = (weekIdx: number, dayKey: string, sessionId: string) => {
    const nextWeeks = document.weeks.map((w) => {
      if (w.weekIndex !== weekIdx) return w;
      return {
        ...w,
        days: w.days.map((d) => {
          if (d.dayKey !== dayKey) return d;
          return {
            ...d,
            sessions: d.sessions.map((s) =>
              s.sessionId === sessionId ? { ...s, included: !s.included, userEdited: true } : s
            ),
          };
        }),
      };
    });
    const recalculated = recalculateCanonicalDocumentTotals({
      ...document,
      weeks: nextWeeks,
    });
    applyResolvedAndValidate(recalculated);
  };

  const beginEditSession = (s: CanonicalScheduleSession) => {
    setEditingSessionId(s.sessionId);
    setEditDraft({
      title: s.title,
      startTime: s.startTime ?? '09:00',
      endTime: s.endTime ?? '10:00',
      endDayOffset: s.endDayOffset,
      category: s.category,
      fullDescription: s.fullDescription,
    });
  };

  const saveEditSession = (weekIdx: number, dayKey: string, sessionId: string) => {
    if (!editDraft) return;
    const durationMinutes = getActivityDurationMinutes(
      editDraft.startTime,
      editDraft.endTime,
      editDraft.endDayOffset
    );
    const nextWeeks = document.weeks.map((w) => {
      if (w.weekIndex !== weekIdx) return w;
      return {
        ...w,
        days: w.days.map((d) => {
          if (d.dayKey !== dayKey) return d;
          return {
            ...d,
            sessions: d.sessions.map((s) =>
              s.sessionId === sessionId
                ? {
                    ...s,
                    title: editDraft.title.trim() || s.title,
                    startTime: editDraft.startTime,
                    endTime: editDraft.endTime,
                    endDayOffset: editDraft.endDayOffset,
                    durationMinutes,
                    category: editDraft.category,
                    fullDescription: editDraft.fullDescription.trim(),
                    timeAmbiguous: false,
                    userEdited: true,
                  }
                : s
            ),
          };
        }),
      };
    });
    const recalculated = recalculateCanonicalDocumentTotals({
      ...document,
      weeks: nextWeeks,
    });
    applyResolvedAndValidate(recalculated);
    setEditingSessionId(null);
    setEditDraft(null);
  };

  const handleConfirmClick = () => {
    if (!document.canConfirmImport || importing) return;
    if (duplicateCheck.isDuplicate) {
      setDuplicateModalOpen(true);
      return;
    }
    void onConfirmImport(document, 'new', null);
  };

  const errorCount = document.issues.filter((i) => i.severity === 'error').length;
  const warningCount = document.issues.filter((i) => i.severity === 'warning').length;

  return (
    <div className="space-y-6">
      {/* Stage 5: Schedule Summary & Rule Configuration */}
      <section className="rounded-2xl border border-[var(--df-border)] bg-[var(--df-surface)] p-5">
        <div className="flex flex-col justify-between gap-3 border-b border-[var(--df-border)] pb-4 sm:flex-row sm:items-start">
          <div className="space-y-1 min-w-0">
            <p className="text-xs font-medium text-[var(--df-text-muted)]">
              {document.classificationLabel} · {document.expectedMetrics.processedPages} /{' '}
              {document.expectedMetrics.totalPages} pages processed
            </p>
            <h2 className="truncate font-display text-lg font-bold text-[var(--df-text)]">
              {document.fileName}
            </h2>
            <p className="text-xs text-[var(--df-text-muted)]">
              {document.classificationReasons[0]}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onResetUpload}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-[var(--df-border)] bg-[var(--df-bg)] px-3 text-xs font-semibold text-[var(--df-text)] hover:border-[var(--df-border-strong)] whitespace-nowrap"
            >
              Upload Different PDF
            </button>
          </div>
        </div>

        {/* Metrics Strip (tabular-nums, flat surface) */}
        <div className="grid grid-cols-2 gap-4 border-b border-[var(--df-border)] py-4 sm:grid-cols-5">
          <div>
            <p className="text-[11px] font-medium text-[var(--df-text-muted)]">Weeks</p>
            <p className="mt-0.5 font-mono text-lg font-bold tabular-nums text-[var(--df-text)]">
              {document.weeks.length}
              {document.expectedMetrics.expectedWeeks !== null && (
                <span className="ml-1 text-xs font-normal text-[var(--df-text-muted)]">
                  / {document.expectedMetrics.expectedWeeks}
                </span>
              )}
            </p>
          </div>
          <div>
            <p className="text-[11px] font-medium text-[var(--df-text-muted)]">Study Days</p>
            <p className="mt-0.5 font-mono text-lg font-bold tabular-nums text-[var(--df-text)]">
              {document.totalStudyDays}
              {document.expectedMetrics.expectedStudyDays !== null && (
                <span className="ml-1 text-xs font-normal text-[var(--df-text-muted)]">
                  / {document.expectedMetrics.expectedStudyDays}
                </span>
              )}
            </p>
          </div>
          <div>
            <p className="text-[11px] font-medium text-[var(--df-text-muted)]">Recovery Days</p>
            <p className="mt-0.5 font-mono text-lg font-bold tabular-nums text-[var(--df-text)]">
              {document.totalRecoveryDays}
              {document.expectedMetrics.expectedRecoveryDays !== null && (
                <span className="ml-1 text-xs font-normal text-[var(--df-text-muted)]">
                  / {document.expectedMetrics.expectedRecoveryDays}
                </span>
              )}
            </p>
          </div>
          <div>
            <p className="text-[11px] font-medium text-[var(--df-text-muted)]">Sessions</p>
            <p className="mt-0.5 font-mono text-lg font-bold tabular-nums text-[var(--df-text)]">
              {document.totalSessions}
              {document.expectedMetrics.expectedSessions !== null && (
                <span className="ml-1 text-xs font-normal text-[var(--df-text-muted)]">
                  / {document.expectedMetrics.expectedSessions}
                </span>
              )}
            </p>
          </div>
          <div>
            <p className="text-[11px] font-medium text-[var(--df-text-muted)]">Total Hours</p>
            <p className="mt-0.5 font-mono text-lg font-bold tabular-nums text-[var(--df-text)]">
              {document.totalHours}h
              {document.expectedMetrics.expectedTotalHours !== null && (
                <span className="ml-1 text-xs font-normal text-[var(--df-text-muted)]">
                  / {document.expectedMetrics.expectedTotalHours}h
                </span>
              )}
            </p>
          </div>
        </div>

        {/* Date, Recovery Day & Custom Days Off Configuration */}
        {document.classification !== 'structured_roadmap' &&
          document.classification !== 'unsupported_document' && (
            <div className="grid grid-cols-1 gap-4 pt-4 md:grid-cols-3">
              {document.classification !== 'explicit_dated' && (
                <div className="space-y-1.5">
                  <label
                    htmlFor="canonical-start-date"
                    className="block text-xs font-semibold text-[var(--df-text)]"
                  >
                    Schedule Start Date
                  </label>
                  <input
                    id="canonical-start-date"
                    type="date"
                    value={document.startDate ?? ''}
                    onChange={(e) => handleStartDateChange(e.target.value)}
                    className="h-10 w-full rounded-xl border border-[var(--df-border)] bg-[var(--df-bg)] px-3 font-mono text-xs tabular-nums text-[var(--df-text)] focus:border-[var(--df-accent)] focus:outline-none"
                  />
                  <p className="text-[11px] text-[var(--df-text-muted)]">
                    {document.endDate ? (
                      <>
                        Resolves through{' '}
                        <span className="font-mono tabular-nums text-[var(--df-text)]">
                          {document.endDate}
                        </span>
                      </>
                    ) : (
                      'Required before adding relative weeks to calendar.'
                    )}
                  </p>
                </div>
              )}

              <div className="space-y-1.5">
                <label
                  htmlFor="canonical-recovery-policy"
                  className="block text-xs font-semibold text-[var(--df-text)]"
                >
                  Recovery Day Placement
                </label>
                <div className="flex items-center gap-2">
                  <select
                    id="canonical-recovery-policy"
                    value={document.globalRules.recoveryPolicy}
                    onChange={(e) =>
                      handleRecoveryPolicyChange(e.target.value as CanonicalRecoveryPolicy)
                    }
                    className="h-10 flex-1 rounded-xl border border-[var(--df-border)] bg-[var(--df-bg)] px-2.5 text-xs text-[var(--df-text)] focus:border-[var(--df-accent)] focus:outline-none"
                  >
                    <option value="every_7th_calendar_day">Every 7th Calendar Day</option>
                    <option value="fixed_weekday">Fixed Weekday</option>
                    <option value="none">No Recovery Days</option>
                    <option value="unspecified">Unspecified</option>
                  </select>
                  {document.globalRules.recoveryPolicy === 'fixed_weekday' && (
                    <select
                      aria-label="Recovery weekday"
                      value={document.globalRules.recoveryWeekday ?? 0}
                      onChange={(e) => handleRecoveryWeekdayChange(Number(e.target.value))}
                      className="h-10 rounded-xl border border-[var(--df-border)] bg-[var(--df-bg)] px-2.5 text-xs text-[var(--df-text)] focus:border-[var(--df-accent)] focus:outline-none"
                    >
                      {WEEKDAY_FULL_NAMES.map((name, idx) => (
                        <option key={name} value={idx}>
                          {name}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
                <p className="text-[11px] text-[var(--df-text-muted)]">
                  Movable recovery day automatically shifts study dates cleanly.
                </p>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="canonical-custom-off"
                  className="block text-xs font-semibold text-[var(--df-text)]"
                >
                  Custom Days Off
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="canonical-custom-off"
                    type="date"
                    value={customOffInput}
                    onChange={(e) => setCustomOffInput(e.target.value)}
                    className="h-10 flex-1 rounded-xl border border-[var(--df-border)] bg-[var(--df-bg)] px-2.5 font-mono text-xs tabular-nums text-[var(--df-text)] focus:border-[var(--df-accent)] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={handleAddCustomOff}
                    className="inline-flex h-10 items-center rounded-xl border border-[var(--df-border)] bg-[var(--df-bg)] px-3 text-xs font-semibold text-[var(--df-text)] hover:border-[var(--df-border-strong)] whitespace-nowrap"
                  >
                    Add Off
                  </button>
                </div>
                {document.globalRules.customDaysOff.length > 0 && (
                  <p className="text-[11px] text-[var(--df-text-muted)]">
                    Off dates:{' '}
                    {document.globalRules.customDaysOff.map((iso, i) => (
                      <span key={iso} className="inline-flex items-center gap-1 mr-2 font-mono">
                        {iso}
                        <button
                          type="button"
                          onClick={() => handleRemoveCustomOff(iso)}
                          aria-label={`Remove off date ${iso}`}
                          className="text-rose-600 hover:underline dark:text-rose-400"
                        >
                          ×
                        </button>
                        {i < document.globalRules.customDaysOff.length - 1 ? ',' : ''}
                      </span>
                    ))}
                  </p>
                )}
              </div>
            </div>
          )}

        {/* Break Windows Editor */}
        {document.globalRules.breaks.length > 0 && (
          <div className="mt-4 border-t border-[var(--df-border)] pt-3">
            <p className="text-xs font-semibold text-[var(--df-text)]">
              Detected Break Windows
            </p>
            <div className="mt-2 space-y-2">
              {document.globalRules.breaks.map((brk) => (
                <div
                  key={brk.id}
                  className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--df-text-muted)]"
                >
                  <span>
                    <span className="font-medium text-[var(--df-text)]">{brk.title}</span>
                    {brk.flexible ? ' (flexible · validated for session conflicts)' : ''} · p.{' '}
                    {brk.sourcePage}
                  </span>
                  <div className="flex items-center gap-1.5 font-mono tabular-nums">
                    <input
                      type="time"
                      aria-label={`${brk.title} start time`}
                      value={brk.startTime}
                      onChange={(e) =>
                        handleUpdateBreakWindow(brk.id, { startTime: e.target.value })
                      }
                      className="h-8 rounded-lg border border-[var(--df-border)] bg-[var(--df-bg)] px-2 text-xs text-[var(--df-text)]"
                    />
                    <span>–</span>
                    <input
                      type="time"
                      aria-label={`${brk.title} end time`}
                      value={brk.endTime}
                      onChange={(e) =>
                        handleUpdateBreakWindow(brk.id, { endTime: e.target.value })
                      }
                      className="h-8 rounded-lg border border-[var(--df-border)] bg-[var(--df-bg)] px-2 text-xs text-[var(--df-text)]"
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* Validation Status & Citations */}
      <section className="rounded-2xl border border-[var(--df-border)] bg-[var(--df-surface)] p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="font-display text-base font-bold text-[var(--df-text)]">
              {document.validationState === 'valid'
                ? 'Validation Passed — Ready to Import'
                : document.validationState === 'needs_review'
                ? `Needs Review (${warningCount} item${warningCount === 1 ? '' : 's'} flagged)`
                : `Validation Blocked (${errorCount} error${errorCount === 1 ? '' : 's'})`}
            </h3>
            <p className="text-xs text-[var(--df-text-muted)]">
              {document.validationState === 'valid'
                ? 'All dates, times, midnight-crossing windows, and week rules passed deterministic checks.'
                : document.validationState === 'needs_review'
                ? 'Review flagged warnings below or adjust times inline before confirming.'
                : 'Resolve blocking errors below before importing to calendar.'}
            </p>
          </div>
        </div>

        {document.issues.length > 0 && (
          <ul className="mt-3 divide-y divide-[var(--df-border)] border-t border-[var(--df-border)]">
            {document.issues.slice(0, 12).map((issue) => (
              <li
                key={issue.id}
                className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs"
              >
                <div className="flex items-start gap-2 min-w-0">
                  <span
                    className={`mt-1.5 h-2 w-2 shrink-0 rounded-sm ${
                      issue.severity === 'error'
                        ? 'bg-rose-500'
                        : issue.severity === 'warning'
                        ? 'bg-amber-500'
                        : 'bg-sky-500'
                    }`}
                  />
                  <span className="text-[var(--df-text)]">
                    {issue.message}
                    {issue.sourcePage ? (
                      <span className="ml-1.5 font-mono text-[11px] text-[var(--df-text-muted)]">
                        (p. {issue.sourcePage})
                      </span>
                    ) : null}
                  </span>
                </div>
                {typeof issue.weekIndex === 'number' && (
                  <button
                    type="button"
                    onClick={() => setSelectedWeekIndex(issue.weekIndex!)}
                    className="text-[11px] font-semibold text-[var(--df-accent-soft-fg)] hover:underline whitespace-nowrap shrink-0"
                  >
                    Jump to Week {issue.weekIndex}
                  </button>
                )}
              </li>
            ))}
            {document.issues.length > 12 && (
              <li className="py-2 text-[11px] text-[var(--df-text-muted)]">
                Showing first 12 of {document.issues.length} validation notices.
              </li>
            )}
          </ul>
        )}
      </section>

      {/* Stage 6: Week-Paginated Preview & Inline Edit */}
      {document.classification === 'structured_roadmap' ? (
        <section className="rounded-2xl border border-[var(--df-border)] bg-[var(--df-surface)] p-5">
          <h3 className="font-display text-base font-bold text-[var(--df-text)]">
            Roadmap Milestones ({document.globalRules.notes.length})
          </h3>
          <p className="mt-0.5 text-xs text-[var(--df-text-muted)]">
            Saved cleanly as structured Capture roadmap notes without inventing fake clock hours.
          </p>
          <ul className="mt-3 divide-y divide-[var(--df-border)] border-t border-[var(--df-border)]">
            {document.globalRules.notes.map((line, i) => (
              <li key={i} className="py-2 text-xs text-[var(--df-text)]">
                {line}
              </li>
            ))}
          </ul>
        </section>
      ) : (
        activeWeek && (
          <section className="rounded-2xl border border-[var(--df-border)] bg-[var(--df-surface)] p-5">
            {/* Week Paginator Bar */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--df-border)] pb-4">
              <div>
                <h3 className="font-display text-base font-bold text-[var(--df-text)]">
                  {activeWeek.label}
                </h3>
                <p className="text-xs font-mono tabular-nums text-[var(--df-text-muted)]">
                  {activeWeek.studyDaysCount} study day(s) · {activeWeek.recoveryDaysCount} recovery
                  day(s) · {activeWeek.sessionsCount} sessions ·{' '}
                  {(activeWeek.totalStudyMinutes / 60).toFixed(1)}h total
                </p>
              </div>

              {document.weeks.length > 1 && (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={activeWeek.weekIndex <= document.weeks[0].weekIndex}
                    onClick={() =>
                      setSelectedWeekIndex((prev) => Math.max(document.weeks[0].weekIndex, prev - 1))
                    }
                    className="inline-flex h-9 items-center rounded-xl border border-[var(--df-border)] bg-[var(--df-bg)] px-3 text-xs font-semibold text-[var(--df-text)] disabled:opacity-40 whitespace-nowrap"
                  >
                    Prev Week
                  </button>
                  <select
                    aria-label="Select week"
                    value={activeWeek.weekIndex}
                    onChange={(e) => setSelectedWeekIndex(Number(e.target.value))}
                    className="h-9 rounded-xl border border-[var(--df-border)] bg-[var(--df-bg)] px-2.5 font-mono text-xs tabular-nums text-[var(--df-text)]"
                  >
                    {document.weeks.map((w) => (
                      <option key={w.weekIndex} value={w.weekIndex}>
                        {w.label} ({w.sessionsCount} blocks)
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={
                      activeWeek.weekIndex >= document.weeks[document.weeks.length - 1].weekIndex
                    }
                    onClick={() =>
                      setSelectedWeekIndex((prev) =>
                        Math.min(document.weeks[document.weeks.length - 1].weekIndex, prev + 1)
                      )
                    }
                    className="inline-flex h-9 items-center rounded-xl border border-[var(--df-border)] bg-[var(--df-bg)] px-3 text-xs font-semibold text-[var(--df-text)] disabled:opacity-40 whitespace-nowrap"
                  >
                    Next Week
                  </button>
                </div>
              )}
            </div>

            {/* Day Rows inside Selected Week */}
            <div className="divide-y divide-[var(--df-border)]">
              {activeWeek.days.map((day) => (
                <div key={day.dayKey} className="py-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <h4 className="text-sm font-bold text-[var(--df-text)]">
                        {day.label}
                        {day.calendarDate ? (
                          <span className="ml-2 font-mono text-xs font-normal tabular-nums text-[var(--df-text-muted)]">
                            {day.calendarDate}
                            {day.weekday !== null ? ` (${WEEKDAY_FULL_NAMES[day.weekday]})` : ''}
                          </span>
                        ) : null}
                      </h4>
                    </div>
                    <span className="font-mono text-xs tabular-nums text-[var(--df-text-muted)]">
                      {day.dayType === 'study'
                        ? `${formatDurationCompact(day.totalStudyMinutes)} scheduled`
                        : day.dayType === 'recovery'
                        ? 'Recovery Day'
                        : 'Day Off'}
                    </span>
                  </div>

                  {day.dayType === 'study' && (
                    <div className="mt-2.5 divide-y divide-[var(--df-border)] border-t border-[var(--df-border)]">
                      {day.sessions.map((s) => {
                        const isExpanded = Boolean(expandedSessionIds[s.sessionId]);
                        const isEditing = editingSessionId === s.sessionId && editDraft !== null;
                        const isMidnightEnd = s.endDayOffset === 1 && s.endTime === '00:00';

                        return (
                          <div key={s.sessionId} className="py-2.5">
                            {isEditing && editDraft ? (
                              <div className="space-y-2.5 py-1">
                                <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
                                  <input
                                    type="text"
                                    aria-label="Session title"
                                    value={editDraft.title}
                                    onChange={(e) =>
                                      setEditDraft({ ...editDraft, title: e.target.value })
                                    }
                                    className="sm:col-span-2 h-9 rounded-lg border border-[var(--df-border)] bg-[var(--df-bg)] px-2.5 text-xs text-[var(--df-text)]"
                                  />
                                  <div className="flex items-center gap-1">
                                    <input
                                      type="time"
                                      aria-label="Session start time"
                                      value={editDraft.startTime}
                                      onChange={(e) =>
                                        setEditDraft({ ...editDraft, startTime: e.target.value })
                                      }
                                      className="h-9 flex-1 rounded-lg border border-[var(--df-border)] bg-[var(--df-bg)] px-2 font-mono text-xs text-[var(--df-text)]"
                                    />
                                    <span className="text-xs text-[var(--df-text-muted)]">–</span>
                                    <input
                                      type="time"
                                      aria-label="Session end time"
                                      value={editDraft.endTime}
                                      onChange={(e) => {
                                        const val = e.target.value;
                                        const cross =
                                          val < editDraft.startTime &&
                                          editDraft.startTime >= '18:00';
                                        setEditDraft({
                                          ...editDraft,
                                          endTime: val,
                                          endDayOffset: cross ? 1 : 0,
                                        });
                                      }}
                                      className="h-9 flex-1 rounded-lg border border-[var(--df-border)] bg-[var(--df-bg)] px-2 font-mono text-xs text-[var(--df-text)]"
                                    />
                                  </div>
                                  <select
                                    aria-label="Session category"
                                    value={editDraft.category}
                                    onChange={(e) =>
                                      setEditDraft({
                                        ...editDraft,
                                        category: e.target.value as ActivityCategory,
                                      })
                                    }
                                    className="h-9 rounded-lg border border-[var(--df-border)] bg-[var(--df-bg)] px-2 text-xs text-[var(--df-text)]"
                                  >
                                    {CATEGORIES.map((c) => (
                                      <option key={c} value={c}>
                                        {c}
                                      </option>
                                    ))}
                                  </select>
                                </div>
                                <textarea
                                  rows={2}
                                  aria-label="Session notes"
                                  value={editDraft.fullDescription}
                                  onChange={(e) =>
                                    setEditDraft({
                                      ...editDraft,
                                      fullDescription: e.target.value,
                                    })
                                  }
                                  className="w-full rounded-lg border border-[var(--df-border)] bg-[var(--df-bg)] p-2 text-xs text-[var(--df-text)]"
                                />
                                <div className="flex items-center gap-2">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      saveEditSession(activeWeek.weekIndex, day.dayKey, s.sessionId)
                                    }
                                    className="inline-flex h-8 items-center rounded-lg bg-[var(--df-accent)] px-3 text-xs font-semibold text-[var(--df-accent-fg)] whitespace-nowrap"
                                  >
                                    Save Changes
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingSessionId(null);
                                      setEditDraft(null);
                                    }}
                                    className="inline-flex h-8 items-center rounded-lg border border-[var(--df-border)] px-3 text-xs font-semibold text-[var(--df-text)] whitespace-nowrap"
                                  >
                                    Cancel
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <div className="flex flex-col justify-between gap-2 sm:flex-row sm:items-center">
                                <div className="flex items-start gap-2.5 min-w-0">
                                  <input
                                    type="checkbox"
                                    checked={s.included}
                                    onChange={() =>
                                      handleToggleSession(
                                        activeWeek.weekIndex,
                                        day.dayKey,
                                        s.sessionId
                                      )
                                    }
                                    aria-label={`Include ${s.title}`}
                                    className="mt-1 h-4 w-4 shrink-0 rounded border-[var(--df-border-strong)] accent-[var(--df-accent)]"
                                  />
                                  <div className="min-w-0">
                                    <p
                                      className={`text-xs font-semibold ${
                                        s.included
                                          ? 'text-[var(--df-text)]'
                                          : 'line-through text-[var(--df-text-subtle)]'
                                      }`}
                                    >
                                      {s.title}
                                    </p>
                                    <p className="text-[11px] font-mono tabular-nums text-[var(--df-text-muted)]">
                                      {s.startTime
                                        ? formatTimeDisplay(s.startTime, timeFormat)
                                        : '--'}
                                      {' – '}
                                      {s.endTime
                                        ? formatTimeDisplay(s.endTime, timeFormat, {
                                            isEndOfDayMidnight: isMidnightEnd,
                                          })
                                        : '--'}
                                      {s.endDayOffset === 1 ? ' (+1d)' : ''} ·{' '}
                                      {formatDurationCompact(s.durationMinutes)} · p. {s.sourcePage}
                                    </p>
                                  </div>
                                </div>

                                <div className="flex items-center gap-2 shrink-0">
                                  {(s.subtasks.length > 0 || s.fullDescription) && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setExpandedSessionIds((prev) => ({
                                          ...prev,
                                          [s.sessionId]: !prev[s.sessionId],
                                        }))
                                      }
                                      className="inline-flex h-7 items-center rounded-lg border border-[var(--df-border)] px-2 text-[11px] font-medium text-[var(--df-text-muted)] hover:text-[var(--df-text)] whitespace-nowrap"
                                    >
                                      {isExpanded ? 'Hide Details' : 'Details'}
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => beginEditSession(s)}
                                    className="inline-flex h-7 items-center rounded-lg border border-[var(--df-border)] px-2 text-[11px] font-medium text-[var(--df-text-muted)] hover:text-[var(--df-text)] whitespace-nowrap"
                                  >
                                    Edit
                                  </button>
                                </div>
                              </div>
                            )}

                            {isExpanded && !isEditing && (
                              <div className="mt-2 ml-6 border-t border-[var(--df-border)] pt-2 text-[11px] text-[var(--df-text-muted)] space-y-1">
                                <p className="whitespace-pre-line text-[var(--df-text)]">
                                  {s.fullDescription}
                                </p>
                                {s.subtasks.length > 0 && (
                                  <p>
                                    <span className="font-semibold">Subtasks:</span>{' '}
                                    {s.subtasks.join(' · ')}
                                  </p>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </section>
        )
      )}

      {/* Stage 7: Explicit Confirmation & Import Action Bar */}
      <section className="rounded-2xl border border-[var(--df-border)] bg-[var(--df-surface)] p-5">
        <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
          <div className="space-y-0.5">
            <p className="text-sm font-bold text-[var(--df-text)]">
              {importedBatch
                ? `Imported Batch: ${importedBatch.sessionsCount} sessions saved to Calendar`
                : 'Ready to Commit to EKAGRA Calendar'}
            </p>
            <p className="text-xs text-[var(--df-text-muted)] font-mono tabular-nums">
              {document.classification === 'structured_roadmap'
                ? 'Will save structured roadmap milestones to Capture Notes.'
                : document.startDate && document.endDate
                ? `${document.startDate} to ${document.endDate} · ${document.totalSessions} blocks · ${document.totalHours}h`
                : 'Select a valid Start Date above to resolve exact calendar dates.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            {importedBatch && (
              <button
                type="button"
                onClick={onOpenCalendar}
                className="inline-flex min-h-[42px] items-center gap-1.5 rounded-xl border border-[var(--df-border)] bg-[var(--df-bg)] px-4 text-xs font-semibold text-[var(--df-text)] hover:border-[var(--df-border-strong)] whitespace-nowrap"
              >
                <BiIcon name="calendar3" className="text-sm" />
                View in Calendar
              </button>
            )}
            <button
              type="button"
              disabled={!document.canConfirmImport || importing}
              onClick={handleConfirmClick}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[var(--df-accent)] px-5 text-sm font-semibold text-[var(--df-accent-fg)] transition-transform hover:brightness-95 active:scale-[0.99] disabled:opacity-50 whitespace-nowrap"
            >
              <BiIcon name="calendar-check" className="text-base" />
              {importing ? 'Importing Schedule...' : 'Confirm & Import'}
            </button>
          </div>
        </div>
      </section>

      {/* Duplicate Upload Action Modal */}
      {duplicateModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="duplicate-schedule-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
        >
          <div className="w-full max-w-lg rounded-2xl border border-[var(--df-border)] bg-[var(--df-surface)] p-6 space-y-4">
            <div>
              <h3
                id="duplicate-schedule-title"
                className="font-display text-lg font-bold text-[var(--df-text)]"
              >
                Schedule Already Imported
              </h3>
              <p className="mt-1 text-xs leading-relaxed text-[var(--df-text-muted)]">
                {duplicateCheck.message}
              </p>
            </div>

            {duplicateDiff && (
              <div className="border-t border-b border-[var(--df-border)] py-3 text-xs font-mono tabular-nums text-[var(--df-text-muted)]">
                <p>
                  Diff vs existing: +{duplicateDiff.addedCount} new ·{' '}
                  {duplicateDiff.updatedCount} updated · -{duplicateDiff.removedCount} removed ·{' '}
                  {duplicateDiff.unchangedCount} unchanged
                </p>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setDuplicateModalOpen(false);
                  onOpenCalendar();
                }}
                className="inline-flex h-10 items-center rounded-xl border border-[var(--df-border)] px-3.5 text-xs font-semibold text-[var(--df-text)] hover:border-[var(--df-border-strong)] whitespace-nowrap"
              >
                View Existing
              </button>
              <button
                type="button"
                disabled={importing}
                onClick={() => {
                  setDuplicateModalOpen(false);
                  void onConfirmImport(document, 'copy', null);
                }}
                className="inline-flex h-10 items-center rounded-xl border border-[var(--df-border)] px-3.5 text-xs font-semibold text-[var(--df-text)] hover:border-[var(--df-border-strong)] whitespace-nowrap"
              >
                Import as Copy
              </button>
              <button
                type="button"
                disabled={importing}
                onClick={() => {
                  setDuplicateModalOpen(false);
                  void onConfirmImport(
                    document,
                    'replace_existing',
                    duplicateCheck.existingBatch
                  );
                }}
                className="inline-flex h-10 items-center rounded-xl bg-[var(--df-accent)] px-4 text-xs font-semibold text-[var(--df-accent-fg)] whitespace-nowrap"
              >
                Update Existing
              </button>
              <button
                type="button"
                onClick={() => setDuplicateModalOpen(false)}
                className="inline-flex h-10 items-center rounded-xl px-3 text-xs font-semibold text-[var(--df-text-muted)] hover:text-[var(--df-text)] whitespace-nowrap"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
