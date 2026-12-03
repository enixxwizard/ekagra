import type {
  CanonicalDocumentClassification,
  ExtractedPdfPage,
} from '../../types/pdfSchedule';
import {
  extractMonthYearRangeFromText,
  normalizeMonthNumber,
  normalizeWeekdayNumber,
  parseTimeRangeString,
} from '../pdfSchemaValidator';
import { extractExplicitDatesFromText } from '../strictScheduleValidator';

export interface DocumentClassificationResult {
  classification: CanonicalDocumentClassification;
  label: string;
  confidence: number;
  reasons: string[];
  signals: {
    hasExplicitDates: boolean;
    explicitDatesCount: number;
    hasTimeRanges: boolean;
    timeRangesCount: number;
    hasRelativeWeekMarkers: boolean;
    relativeWeekCount: number;
    hasRelativeDayMarkers: boolean;
    hasSubjectColumns: boolean;
    hasWeekdayColumns: boolean;
    hasWeekdayNames: boolean;
    hasRoadmapMarkers: boolean;
    hasStudyHoursRule: boolean;
    proseNoiseRatio: number;
    totalNonWhitespaceChars: number;
    isUnsupportedNonSchedule: boolean;
  };
}

const CLASSIFICATION_LABELS: Record<CanonicalDocumentClassification, string> = {
  explicit_dated: 'Type A — Explicit Date-Based Schedule',
  relative_weekly: 'Type B — Relative Weekly Schedule',
  recurring_timetable: 'Type C — Recurring Weekly Timetable',
  structured_roadmap: 'Type D — Structured Study Roadmap',
  subject_column_timetable: 'Type E — Multi-Column Subject Timetable',
  scanned_or_handwritten: 'Type F — Scanned or Handwritten PDF',
  unsupported_document: 'Type G — Non-Schedule Study Document',
};

const CODE_OR_ACADEMIC_NOISE_RE =
  /^(?:import\s+|export\s+|const\s+|let\s+|var\s+|function\s+|class\s+|public\s+|private\s+|def\s+|return\s+|SELECT\s+|FROM\s+|WHERE\s+|#include\b|Q\.?\s*\d+[.)]|Question\s+\d+|Answer\s+all\s+questions|Abstract\b|Bibliography\b|References\b|Certificate\s+of\b|Curriculum\s+Vitae\b|Work\s+Experience\b|Education\b)/i;

export function classifyScheduleDocument(params: {
  pages: ExtractedPdfPage[];
  isScannedOrEmpty: boolean;
  totalCharacters: number;
}): DocumentClassificationResult {
  const { pages, isScannedOrEmpty, totalCharacters } = params;

  if (isScannedOrEmpty || pages.length === 0 || totalCharacters < 25) {
    return {
      classification: 'scanned_or_handwritten',
      label: CLASSIFICATION_LABELS.scanned_or_handwritten,
      confidence: 0.95,
      reasons: [
        'No selectable text layer was detected. This document looks scanned or image-based.',
      ],
      signals: {
        hasExplicitDates: false,
        explicitDatesCount: 0,
        hasTimeRanges: false,
        timeRangesCount: 0,
        hasRelativeWeekMarkers: false,
        relativeWeekCount: 0,
        hasRelativeDayMarkers: false,
        hasSubjectColumns: false,
        hasWeekdayColumns: false,
        hasWeekdayNames: false,
        hasRoadmapMarkers: false,
        hasStudyHoursRule: false,
        proseNoiseRatio: 0,
        totalNonWhitespaceChars: totalCharacters,
        isUnsupportedNonSchedule: false,
      },
    };
  }

  let explicitDatesCount = 0;
  let timeRangesCount = 0;
  const relativeWeekSet = new Set<number>();
  let relativeDayCount = 0;
  let hasSubjectColumns = false;
  let hasWeekdayColumns = false;
  let weekdayNamesCount = 0;
  let roadmapMarkerCount = 0;
  let hasStudyHoursRule = false;
  let totalLines = 0;
  let longProseLines = 0;
  let codeOrNonScheduleHits = 0;
  let resumeHits = 0;
  let questionPaperHits = 0;
  let certificateHits = 0;
  let academicPaperHits = 0;

  for (const page of pages) {
    for (const tbl of page.tables ?? []) {
      if (tbl.tableType === 'subject' || (tbl.subjectColumns?.length ?? 0) >= 2) {
        hasSubjectColumns = true;
      }
      if (tbl.weekdayColumns.length >= 2) {
        hasWeekdayColumns = true;
      }
    }

    const lines = (page.layoutText || page.text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    for (const line of lines) {
      totalLines += 1;

      // Ignore copyright/publication footer dates when counting schedule dates
      const isCopyrightOrFooter =
        /\b(?:copyright|©|all rights reserved|isbn|published\s+by|invoice|receipt|certif(?:icate|ied)|awarded\s+to)\b/i.test(
          line
        );

      if (!isCopyrightOrFooter) {
        const dates = extractExplicitDatesFromText(line);
        explicitDatesCount += dates.length;
      }

      if (parseTimeRangeString(line)) {
        timeRangesCount += 1;
      }

      const weekMatch = /\bweek\s*(\d{1,2})\b/gi;
      let wm: RegExpExecArray | null;
      while ((wm = weekMatch.exec(line)) !== null) {
        relativeWeekSet.add(Number(wm[1]));
      }

      if (/\b(?:day\s*\d{1,3}|recovery\s*day)\b/i.test(line)) {
        relativeDayCount += 1;
      }

      const words = line.split(/[\s|,:;-]+/).filter(Boolean);
      if (words.some((w) => normalizeWeekdayNumber(w) !== null)) {
        weekdayNamesCount += 1;
      }

      if (
        /^(?:[-*•]\s*)?(?:phase|milestone|stage|module|sprint)\s*\d+/i.test(line) ||
        /^(?:[-*•]\s*)?(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?(?:\s+20\d{2})?\s*[:\-–—]/i.test(
          line
        )
      ) {
        roadmapMarkerCount += 1;
      }

      if (
        /\b(?:study\s*(?:hours|days|schedule|plan|timetable)|hours\s*\/\s*day|daily\s*hours|morning\b.*am|night\s*study|recovery\s*day|flexible\b.*break)\b/i.test(
          line
        )
      ) {
        hasStudyHoursRule = true;
      }

      if (CODE_OR_ACADEMIC_NOISE_RE.test(line) || /\(\s*\d+\s*marks?\s*\)$/i.test(line)) {
        codeOrNonScheduleHits += 1;
      }
      if (/\b(?:curriculum vitae|resume|work experience|skills summary|linkedin\.com|github\.com)\b/i.test(line)) {
        resumeHits += 1;
      }
      if (/^(?:Q\.?\s*\d+[.)]|Question\s+\d+|Attempt\s+any|Section\s+[A-D]\b.*marks)/i.test(line)) {
        questionPaperHits += 1;
      }
      if (/\b(?:certificate\s+of\s+completion|hereby\s+certified|successfully\s+completed\s+the\s+course|signed\s+on)\b/i.test(line)) {
        certificateHits += 1;
      }
      if (/\b(?:abstract|introduction|methodology|literature\s+review|et\s+al\.|doi:|arxiv:)\b/i.test(line)) {
        academicPaperHits += 1;
      }

      if (
        line.length > 130 &&
        !line.includes('|') &&
        /[.;?!]$/.test(line) &&
        !parseTimeRangeString(line)
      ) {
        longProseLines += 1;
      }
    }
  }

  const fullText = pages.map((p) => p.text).join('\n');
  const monthYearSpan = extractMonthYearRangeFromText(fullText, new Date().getFullYear());
  const proseNoiseRatio = totalLines > 0 ? (longProseLines + codeOrNonScheduleHits) / totalLines : 0;

  const hasRelativeWeekMarkers = relativeWeekSet.size > 0;
  const hasRelativeDayMarkers = relativeDayCount >= 2;
  const hasExplicitDates = explicitDatesCount > 0;
  const hasTimeRanges = timeRangesCount > 0;
  const hasWeekdayNames = weekdayNamesCount >= 2;
  const hasRoadmapMarkers = roadmapMarkerCount >= 2 || (Boolean(monthYearSpan) && roadmapMarkerCount >= 1);

  const hasStrongScheduleStructure =
    hasSubjectColumns ||
    hasWeekdayColumns ||
    (hasRelativeWeekMarkers && hasRelativeDayMarkers && (hasTimeRanges || hasStudyHoursRule)) ||
    (hasExplicitDates && hasTimeRanges) ||
    (hasWeekdayColumns && timeRangesCount >= 1) ||
    (hasWeekdayNames && hasTimeRanges && timeRangesCount >= 2) ||
    (hasRoadmapMarkers && !longProseLines);

  const looksLikeNonScheduleDoc =
    resumeHits >= 2 ||
    questionPaperHits >= 2 ||
    certificateHits >= 1 ||
    (academicPaperHits >= 2 && !hasSubjectColumns && !hasWeekdayColumns) ||
    (codeOrNonScheduleHits >= 4 && !hasSubjectColumns && !hasWeekdayColumns && timeRangesCount < 2) ||
    (proseNoiseRatio >= 0.45 && !hasSubjectColumns && !hasWeekdayColumns && !hasRelativeDayMarkers && timeRangesCount <= 1);

  const baseSignals = {
    hasExplicitDates,
    explicitDatesCount,
    hasTimeRanges,
    timeRangesCount,
    hasRelativeWeekMarkers,
    relativeWeekCount: relativeWeekSet.size,
    hasRelativeDayMarkers,
    hasSubjectColumns,
    hasWeekdayColumns,
    hasWeekdayNames,
    hasRoadmapMarkers,
    hasStudyHoursRule,
    proseNoiseRatio,
    totalNonWhitespaceChars: totalCharacters,
    isUnsupportedNonSchedule: false,
  };

  // Type G: Unsupported non-schedule document
  if (
    (looksLikeNonScheduleDoc && !hasStrongScheduleStructure) ||
    (!hasStrongScheduleStructure && !hasTimeRanges && !hasRoadmapMarkers && !hasRelativeWeekMarkers) ||
    (!hasSubjectColumns && !hasWeekdayColumns && !hasExplicitDates && !hasTimeRanges && !hasRoadmapMarkers && !hasRelativeDayMarkers)
  ) {
    const reasons: string[] = [];
    if (questionPaperHits >= 2) reasons.push('Detected exam/question-paper formatting with no study timetable.');
    else if (resumeHits >= 2) reasons.push('Detected resume/CV sections rather than a study schedule.');
    else if (certificateHits >= 1) reasons.push('Detected certificate text rather than an actionable schedule.');
    else if (academicPaperHits >= 2 || proseNoiseRatio >= 0.35) {
      reasons.push('Detected dense lecture notes, textbook prose, or research paper content without structured schedule slots.');
    } else if (hasExplicitDates && !hasTimeRanges && !hasRoadmapMarkers) {
      reasons.push('Found calendar dates without study times, timetable rows, or roadmap milestones.');
    } else {
      reasons.push('No structured schedule dates, timetable grid, weekly progression, or roadmap milestones were detected.');
    }

    return {
      classification: 'unsupported_document',
      label: CLASSIFICATION_LABELS.unsupported_document,
      confidence: 0.9,
      reasons,
      signals: { ...baseSignals, isUnsupportedNonSchedule: true },
    };
  }

  // Note: Check month headers alone vs genuine roadmap
  const explicitMonthCount = fullText
    .split(/\r?\n/)
    .filter((l) => {
      const first = l.trim().split(/[\s:|-]+/)[0];
      return Boolean(first && normalizeMonthNumber(first));
    }).length;

  // Type E: Multi-column subject-column timetable
  if (hasSubjectColumns) {
    const reasons = [
      'Detected structured multi-column subject timetable with per-day or per-week rows.',
    ];
    if (hasRelativeWeekMarkers) {
      reasons.push(`Detected ${relativeWeekSet.size} relative week block(s) and daily subject assignments.`);
    }
    if (hasStudyHoursRule) {
      reasons.push('Detected explicit daily study hour rules and subject time windows.');
    }
    return {
      classification: 'subject_column_timetable',
      label: CLASSIFICATION_LABELS.subject_column_timetable,
      confidence: 0.95,
      reasons,
      signals: baseSignals,
    };
  }

  // Type B: Relative weekly schedule (Week 1, Day 1..6, Recovery Day) without explicit calendar dates per row
  if (
    hasRelativeWeekMarkers &&
    hasRelativeDayMarkers &&
    (hasStudyHoursRule || hasTimeRanges) &&
    explicitDatesCount < Math.max(3, relativeDayCount / 3)
  ) {
    return {
      classification: 'relative_weekly',
      label: CLASSIFICATION_LABELS.relative_weekly,
      confidence: 0.92,
      reasons: [
        `Detected relative week & day schedule (${relativeWeekSet.size} week markers, ${relativeDayCount} day rows).`,
        'Needs a user-confirmed start date to resolve calendar dates.',
      ],
      signals: baseSignals,
    };
  }

  // Type C: Recurring weekday timetable (Mon-Sat / Mon-Fri grid or weekday-grouped lines)
  if (
    hasWeekdayColumns ||
    (hasWeekdayNames && hasTimeRanges && explicitDatesCount < 2)
  ) {
    return {
      classification: 'recurring_timetable',
      label: CLASSIFICATION_LABELS.recurring_timetable,
      confidence: 0.91,
      reasons: [
        hasWeekdayColumns
          ? 'Detected weekday-column timetable matrix (e.g. Mon–Sat / Mon–Sun).'
          : 'Detected weekday-based recurring time blocks.',
        monthYearSpan
          ? `Detected schedule span (${monthYearSpan.label}).`
          : 'Requires start/end date or duration confirmation before adding recurring blocks.',
      ],
      signals: baseSignals,
    };
  }

  // Type A: Explicit date-based schedule
  if (hasExplicitDates && hasTimeRanges) {
    return {
      classification: 'explicit_dated',
      label: CLASSIFICATION_LABELS.explicit_dated,
      confidence: 0.93,
      reasons: [
        `Detected ${explicitDatesCount} explicit calendar date(s) paired with ${timeRangesCount} timed study block(s).`,
      ],
      signals: baseSignals,
    };
  }

  // Type D: Structured roadmap / milestones without daily clock times
  if (hasRoadmapMarkers || (hasRelativeWeekMarkers && !hasTimeRanges) || explicitMonthCount >= 2) {
    return {
      classification: 'structured_roadmap',
      label: CLASSIFICATION_LABELS.structured_roadmap,
      confidence: 0.87,
      reasons: [
        'Detected topic roadmap / monthly milestones without per-session clock times.',
        'Can be saved cleanly as roadmap notes & milestones without inventing fake daily hours.',
      ],
      signals: baseSignals,
    };
  }

  // Fallback check: daily routine with timed entries but no dates/weekdays
  if (hasTimeRanges && timeRangesCount >= 2) {
    return {
      classification: 'recurring_timetable',
      label: CLASSIFICATION_LABELS.recurring_timetable,
      confidence: 0.78,
      reasons: ['Detected timed daily study routine; choose a start date to apply to your calendar.'],
      signals: baseSignals,
    };
  }

  return {
    classification: 'unsupported_document',
    label: CLASSIFICATION_LABELS.unsupported_document,
    confidence: 0.82,
    reasons: [
      'Could not verify clear schedule times, recurring timetable rows, or roadmap milestones.',
    ],
    signals: { ...baseSignals, isUnsupportedNonSchedule: true },
  };
}
