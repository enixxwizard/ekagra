import type { ScheduleActivity } from '../../types/dayflow';
import type {
  CanonicalScheduleDocument,
  CanonicalScheduleSession,
  CanonicalValidationIssue,
  CanonicalValidationState,
} from '../../types/pdfSchedule';
import { getActivityDurationMinutes, getEffectiveEndMinutes } from '../dateTime';
import { WEEKDAY_FULL_NAMES } from '../pdfSchemaValidator';
import { resolveActivitiesForDate } from '../recurrence';

function sessionTimeInterval(session: CanonicalScheduleSession): {
  startMin: number;
  endMin: number;
} | null {
  if (!session.startTime || !session.endTime) return null;
  const sm = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(session.startTime.trim());
  const em = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(session.endTime.trim());
  if (!sm || !em) return null;
  const startMin = Number(sm[1]) * 60 + Number(sm[2]);
  const endMin = getEffectiveEndMinutes(session.startTime, session.endTime, session.endDayOffset);
  if (endMin <= startMin) return null;
  return { startMin, endMin };
}

export function validateCanonicalDocument(
  doc: CanonicalScheduleDocument,
  existingActivities: ScheduleActivity[] = []
): CanonicalScheduleDocument {
  const issues: CanonicalValidationIssue[] = [];
  let hasBlockingError = false;
  let hasWarning = false;

  const pushIssue = (issue: CanonicalValidationIssue) => {
    issues.push(issue);
    if (issue.severity === 'error') hasBlockingError = true;
    else if (issue.severity === 'warning') hasWarning = true;
  };

  if (doc.classification === 'unsupported_document') {
    pushIssue({
      id: 'issue-unsupported',
      severity: 'error',
      code: 'UNSUPPORTED_DOCUMENT',
      message:
        doc.classificationReasons[0] ??
        'This document does not appear to contain an actionable study schedule, timetable, or roadmap.',
    });
  } else if (
    doc.classification === 'scanned_or_handwritten' &&
    doc.weeks.every((w) => w.sessionsCount === 0) &&
    doc.unassignedSessions.length === 0
  ) {
    pushIssue({
      id: 'issue-scanned-empty',
      severity: 'error',
      code: 'SCANNED_NEEDS_AI',
      message:
        'Scanned or handwritten PDF has no readable text layer. Run optional Gemini Multimodal Scan or convert with OCR before importing.',
    });
  }

  if (doc.expectedMetrics.failedPages.length > 0) {
    pushIssue({
      id: 'issue-failed-pages',
      severity: 'warning',
      code: 'INCOMPLETE_PDF_EXTRACTION',
      message: `Failed to read ${doc.expectedMetrics.failedPages.length} PDF page(s): ${doc.expectedMetrics.failedPages.join(
        ', '
      )}. Verify completeness before importing.`,
      sourcePage: doc.expectedMetrics.failedPages[0],
    });
  }

  const allIncludedSessions: CanonicalScheduleSession[] = [];
  for (const w of doc.weeks) {
    for (const d of w.days) {
      for (const s of d.sessions) {
        if (s.included) allIncludedSessions.push(s);
      }
    }
  }
  for (const s of doc.unassignedSessions) {
    if (s.included) allIncludedSessions.push(s);
  }

  const hasMilestonesOrNotes =
    doc.classification === 'structured_roadmap' && doc.globalRules.notes.length > 0;

  if (
    doc.classification !== 'unsupported_document' &&
    doc.classification !== 'scanned_or_handwritten' &&
    allIncludedSessions.length === 0 &&
    !hasMilestonesOrNotes
  ) {
    pushIssue({
      id: 'issue-no-sessions',
      severity: 'error',
      code: 'NO_SESSIONS_EXTRACTED',
      message: 'No study sessions or milestones remain enabled for import.',
    });
  }

  // Check whether any included timed session is missing a resolved calendarDate
  const undatedIncluded = allIncludedSessions.filter((s) => !s.calendarDate);
  if (undatedIncluded.length > 0 && doc.classification !== 'structured_roadmap') {
    pushIssue({
      id: 'issue-missing-start-date',
      severity: 'warning',
      code: 'MISSING_START_DATE',
      field: 'startDate',
      message: doc.startDate
        ? `${undatedIncluded.length} session(s) could not be mapped to a calendar date.`
        : 'Select a Start Date to map relative weeks & study days onto your calendar.',
      sourcePage: undatedIncluded[0].sourcePage,
    });
  }

  // Compare expected metrics stated inside the PDF against actual extracted metrics
  const exp = doc.expectedMetrics;
  if (exp.expectedWeeks !== null && doc.weeks.length !== exp.expectedWeeks) {
    pushIssue({
      id: 'issue-mismatch-weeks',
      severity: 'warning',
      code: 'METRICS_MISMATCH_WEEKS',
      message: `PDF states ${exp.expectedWeeks} weeks, but extracted ${doc.weeks.length} week(s).`,
    });
  }
  if (exp.expectedStudyDays !== null && doc.totalStudyDays !== exp.expectedStudyDays) {
    pushIssue({
      id: 'issue-mismatch-study-days',
      severity: 'warning',
      code: 'METRICS_MISMATCH_STUDY_DAYS',
      message: `PDF states ${exp.expectedStudyDays} study days, but extracted ${doc.totalStudyDays}.`,
    });
  }
  if (exp.expectedRecoveryDays !== null && doc.totalRecoveryDays !== exp.expectedRecoveryDays) {
    pushIssue({
      id: 'issue-mismatch-recovery-days',
      severity: 'warning',
      code: 'METRICS_MISMATCH_RECOVERY_DAYS',
      message: `PDF states ${exp.expectedRecoveryDays} recovery days, but extracted ${doc.totalRecoveryDays}.`,
    });
  }
  if (exp.expectedSessions !== null && doc.totalSessions !== exp.expectedSessions) {
    pushIssue({
      id: 'issue-mismatch-sessions',
      severity: 'warning',
      code: 'METRICS_MISMATCH_SESSIONS',
      message: `PDF states ${exp.expectedSessions} study sessions, but extracted ${doc.totalSessions}.`,
    });
  }
  if (
    exp.expectedTotalHours !== null &&
    Math.abs(doc.totalHours - exp.expectedTotalHours) > 0.25
  ) {
    pushIssue({
      id: 'issue-mismatch-hours',
      severity: 'warning',
      code: 'METRICS_MISMATCH_HOURS',
      message: `PDF states ${exp.expectedTotalHours} total hours, but extracted schedule totals ${doc.totalHours}h.`,
    });
  }

  // Build existing calendar lookup by date only for dates present in document (fast for 600+ sessions!)
  const existingByDate = new Map<string, ReturnType<typeof resolveActivitiesForDate>>();
  if (existingActivities.length > 0) {
    const distinctDates = new Set(
      allIncludedSessions.map((s) => s.calendarDate).filter((d): d is string => Boolean(d))
    );
    for (const dt of distinctDates) {
      existingByDate.set(
        dt,
        resolveActivitiesForDate(existingActivities, dt).filter((a) => a.status !== 'skipped')
      );
    }
  }

  let issueCounter = 0;

  for (const week of doc.weeks) {
    for (const day of week.days) {
      if (day.dayType !== 'study') continue;
      const includedDaySessions = day.sessions.filter((s) => s.included);
      const validIntervals: Array<{ session: CanonicalScheduleSession; startMin: number; endMin: number }> = [];

      // Validate individual sessions
      for (const session of includedDaySessions) {
        if (!session.title.trim()) {
          pushIssue({
            id: `issue-title-${++issueCounter}`,
            severity: 'error',
            code: 'MISSING_SESSION_TITLE',
            weekIndex: week.weekIndex,
            dayIndex: day.relativeDayIndex ?? undefined,
            sessionId: session.sessionId,
            sourcePage: session.sourcePage,
            field: 'title',
            message: `Week ${week.weekIndex}, Day ${day.relativeDayIndex ?? '?'}: a session is missing a title.`,
          });
        }

        const interval =
          doc.classification === 'structured_roadmap' ? null : sessionTimeInterval(session);

        if (doc.classification !== 'structured_roadmap' && !interval) {
          pushIssue({
            id: `issue-time-${++issueCounter}`,
            severity: 'error',
            code: 'INVALID_TIME_RANGE',
            weekIndex: week.weekIndex,
            dayIndex: day.relativeDayIndex ?? undefined,
            sessionId: session.sessionId,
            sourcePage: session.sourcePage,
            field: 'startTime',
            message: `Week ${week.weekIndex}, Day ${day.relativeDayIndex ?? '?'} ("${
              session.title || 'Session'
            }") has invalid or missing times (${session.startTime ?? '--'}–${
              session.endTime ?? '--'
            }).`,
          });
          continue;
        }

        if (session.timeAmbiguous) {
          pushIssue({
            id: `issue-ampm-${++issueCounter}`,
            severity: 'warning',
            code: 'AMBIGUOUS_MERIDIEM',
            weekIndex: week.weekIndex,
            dayIndex: day.relativeDayIndex ?? undefined,
            sessionId: session.sessionId,
            sourcePage: session.sourcePage,
            message: `Week ${week.weekIndex}, Day ${day.relativeDayIndex ?? '?'}: "${
              session.title
            }" (${session.startTime}–${session.endTime}) had ambiguous AM/PM.`,
          });
        }

        if (session.dateMismatchWarning) {
          pushIssue({
            id: `issue-mismatch-wd-${++issueCounter}`,
            severity: 'warning',
            code: 'DATE_WEEKDAY_MISMATCH',
            weekIndex: week.weekIndex,
            dayIndex: day.relativeDayIndex ?? undefined,
            sessionId: session.sessionId,
            sourcePage: session.sourcePage,
            message: session.dateMismatchWarning,
          });
        }

        if (interval) {
          validIntervals.push({ session, ...interval });

          // Break window conflict check
          for (const brk of doc.globalRules.breaks) {
            if (brk.weekStart && week.weekIndex < brk.weekStart) continue;
            if (brk.weekEnd && week.weekIndex > brk.weekEnd) continue;
            const brkStartParts = brk.startTime.split(':').map(Number);
            const brkStartMin = (brkStartParts[0] || 0) * 60 + (brkStartParts[1] || 0);
            const brkEndMin = getEffectiveEndMinutes(brk.startTime, brk.endTime, brk.endDayOffset);
            const overlap = Math.min(interval.endMin, brkEndMin) - Math.max(interval.startMin, brkStartMin);
            if (overlap > 0) {
              pushIssue({
                id: `issue-brk-${++issueCounter}`,
                severity: 'warning',
                code: 'BREAK_CONFLICT',
                weekIndex: week.weekIndex,
                dayIndex: day.relativeDayIndex ?? undefined,
                sessionId: session.sessionId,
                sourcePage: session.sourcePage,
                message: `Week ${week.weekIndex}, Day ${day.relativeDayIndex ?? '?'}: "${
                  session.title
                }" (${session.startTime}–${session.endTime}) overlaps ${
                  brk.flexible ? 'flexible ' : ''
                }${brk.title} (${brk.startTime}–${brk.endTime}) by ${overlap}m.`,
              });
            }
          }

          // Existing calendar overlap check
          if (session.calendarDate) {
            const existingDay = existingByDate.get(session.calendarDate) ?? [];
            for (const ex of existingDay) {
              const exStartParts = ex.startTime.split(':').map(Number);
              const exStart = (exStartParts[0] || 0) * 60 + (exStartParts[1] || 0);
              const exEnd = getEffectiveEndMinutes(ex.startTime, ex.endTime, ex.endDayOffset);
              const overlap = Math.min(interval.endMin, exEnd) - Math.max(interval.startMin, exStart);
              if (overlap > 0) {
                pushIssue({
                  id: `issue-cal-${++issueCounter}`,
                  severity: 'warning',
                  code: 'CALENDAR_CONFLICT',
                  weekIndex: week.weekIndex,
                  dayIndex: day.relativeDayIndex ?? undefined,
                  sessionId: session.sessionId,
                  sourcePage: session.sourcePage,
                  message: `On ${session.calendarDate}, "${session.title}" overlaps existing "${ex.title}" (${overlap}m).`,
                });
              }
            }
          }
        }
      }

      // Intra-day session overlap check
      const sorted = [...validIntervals].sort((a, b) => a.startMin - b.startMin);
      for (let i = 0; i < sorted.length - 1; i++) {
        const a = sorted[i];
        const b = sorted[i + 1];
        const overlap = Math.min(a.endMin, b.endMin) - Math.max(a.startMin, b.startMin);
        if (overlap > 0) {
          pushIssue({
            id: `issue-overlap-${++issueCounter}`,
            severity: 'warning',
            code: 'INTRADAY_OVERLAP',
            weekIndex: week.weekIndex,
            dayIndex: day.relativeDayIndex ?? undefined,
            sessionId: a.session.sessionId,
            sourcePage: a.session.sourcePage,
            message: `Week ${week.weekIndex}, Day ${day.relativeDayIndex ?? '?'} (${
              day.weekday !== null ? WEEKDAY_FULL_NAMES[day.weekday] : 'Day'
            }): "${a.session.title}" (${a.session.startTime}–${a.session.endTime}) overlaps "${
              b.session.title
            }" (${b.session.startTime}–${b.session.endTime}) by ${overlap}m.`,
          });
        }
      }

      // Daily expected vs actual duration check
      if (day.expectedDailyMinutes && day.expectedDailyMinutes > 0) {
        const diff = Math.abs(day.totalStudyMinutes - day.expectedDailyMinutes);
        if (diff > 30) {
          pushIssue({
            id: `issue-hrs-${++issueCounter}`,
            severity: 'warning',
            code: 'DAILY_HOURS_VARIANCE',
            weekIndex: week.weekIndex,
            dayIndex: day.relativeDayIndex ?? undefined,
            sourcePage: day.sourcePage,
            message: `Week ${week.weekIndex}, Day ${day.relativeDayIndex ?? '?'}: scheduled ${(
              day.totalStudyMinutes / 60
            ).toFixed(1)}h vs expected ${(day.expectedDailyMinutes / 60).toFixed(1)}h.`,
          });
        }
      }
    }
  }

  // Cap per-issue duplicate floods cleanly if needed, keeping errors and representative warnings
  const dedupedIssues: CanonicalValidationIssue[] = [];
  const seenKeys = new Set<string>();
  for (const iss of issues) {
    const k = `${iss.code}::${iss.weekIndex ?? ''}::${iss.dayIndex ?? ''}::${iss.sessionId ?? ''}::${iss.message}`;
    if (!seenKeys.has(k)) {
      seenKeys.add(k);
      dedupedIssues.push(iss);
    }
  }

  const validationState: CanonicalValidationState = hasBlockingError
    ? 'invalid'
    : hasWarning
    ? 'needs_review'
    : 'valid';

  // Ensure every duration is synced with startTime/endTime/endDayOffset
  const canConfirmImport =
    validationState !== 'invalid' &&
    (doc.classification === 'structured_roadmap' ||
      allIncludedSessions.every(
        (s) =>
          Boolean(s.calendarDate) &&
          getActivityDurationMinutes(s.startTime ?? '00:00', s.endTime ?? '00:00', s.endDayOffset) > 0
      ));

  return {
    ...doc,
    validationState,
    issues: dedupedIssues,
    canConfirmImport,
  };
}
