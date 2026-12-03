import type { ActivityCategory, PriorityLevel } from '../../types/dayflow';
import type {
  CanonicalGlobalRules,
  CanonicalScheduleDay,
  CanonicalScheduleDocument,
  CanonicalScheduleSession,
  CanonicalScheduleWeek,
  CanonicalTimeBlockTemplate,
  ExtractedPdfPage,
  PdfProvenance,
} from '../../types/pdfSchedule';
import { getActivityDurationMinutes, getTodayISO } from '../dateTime';
import {
  extractMonthYearRangeFromText,
  isBreakLabel,
  normalizeWeekdayNumber,
  parseTimeRangeString,
  WEEKDAY_FULL_NAMES,
} from '../pdfSchemaValidator';
import { extractExplicitDatesFromText } from '../strictScheduleValidator';
import {
  classifyScheduleDocument,
  type DocumentClassificationResult,
} from './documentClassifier';
import { extractGlobalRules, resolveTimeBlocksForWeek } from './globalRuleExtractor';
import { resolveCanonicalScheduleDates } from './dateRecurrenceResolver';
import { validateCanonicalDocument } from './validationEngine';
import type { ScheduleActivity } from '../../types/dayflow';

export interface InterpretPdfDocumentInput {
  fileName: string;
  fileSize: number;
  documentHash: string;
  pages: ExtractedPdfPage[];
  totalCharacters: number;
  isScannedOrEmpty: boolean;
  failedPages?: number[];
  referenceDateISO?: string;
  existingActivities?: ScheduleActivity[];
}

function makeSessionId(weekIdx: number | null, dayIdx: number | null, seq: number, seed: string): string {
  const clean = seed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 18);
  return `sess-w${weekIdx ?? 0}-d${dayIdx ?? 0}-${seq}-${clean || 'item'}`;
}

function inferCategory(text: string): ActivityCategory {
  const lower = text.toLowerCase();
  if (/\b(workout|gym|yoga|run|sleep|exercise|meditation|health|walk|recovery)\b/.test(lower)) {
    return 'Health';
  }
  if (/\b(night study|deep work|focus|pomodoro|coding sprint|mock test|problem solving)\b/.test(lower)) {
    return 'Deep Focus';
  }
  if (/\b(project|deploy|sprint|software engineering|architecture|system design|backend)\b/.test(lower)) {
    return 'Work';
  }
  if (/\b(submit|register|form|email|admin|syllabus|setup)\b/.test(lower)) {
    return 'Admin';
  }
  return 'Study';
}

function inferPriority(text: string): PriorityLevel {
  const lower = text.toLowerCase();
  if (/\b(exam|final|midterm|due|deadline|assessment|mock|milestone)\b/.test(lower)) {
    return 'high';
  }
  if (/\b(optional|light|review|bonus)\b/.test(lower)) {
    return 'low';
  }
  return 'medium';
}

function isEmptyOrSkippedCell(raw: string): boolean {
  const clean = raw.trim().toLowerCase();
  if (!clean) return true;
  return /^(?:[-–—]+|n\/a|none|off|nil|rest|recovery|no\s+night\s+study|no\s+session)$/i.test(
    clean
  );
}

function extractTopicAndSubtasks(rawText: string): {
  topic: string;
  fullDescription: string;
  subtasks: string[];
} {
  const fullDescription = rawText.replace(/\s+\n/g, '\n').replace(/\n\s+/g, '\n').trim();
  const segments = fullDescription
    .split(/\r?\n|\s*;\s*|\s*\|\s*|(?=\b\d{1,3}\s+(?:problems?|questions?|exercises?|tasks?)\b)/i)
    .map((s) => s.replace(/^[-*•\u2022]+\s*/, '').trim())
    .filter(Boolean);

  const topic = segments[0] ?? fullDescription;
  const subtasks = Array.from(
    new Set(
      segments
        .slice(1)
        .concat(
          Array.from(
            fullDescription.matchAll(
              /\b(?:\d{1,3}\s+(?:problems?|questions?|exercises?|mcqs?)|read\s+[^;,\n]+|implement\s+[^;,\n]+|solve\s+[^;,\n]+|practice\s+[^;,\n]+|review\s+[^;,\n]+)\b/gi
            )
          ).map((m) => m[0].trim())
        )
    )
  ).filter((st) => st && st !== topic);

  return {
    topic,
    fullDescription,
    subtasks,
  };
}

function matchTimeBlockForSubjectCell(
  subjectHeader: string,
  cellText: string,
  cellColPosInSubjects: number,
  weekTemplates: CanonicalTimeBlockTemplate[]
): {
  startTime: string | null;
  endTime: string | null;
  endDayOffset: 0 | 1;
  durationMinutes: number;
  timeAmbiguous?: boolean;
  optional: boolean;
} {
  // 1. Session-level explicit time inside the cell always wins (session > day > week > global)
  const cellTime = parseTimeRangeString(cellText);
  if (cellTime) {
    return {
      startTime: cellTime.startTime,
      endTime: cellTime.endTime,
      endDayOffset: cellTime.endDayOffset,
      durationMinutes: cellTime.durationMinutes,
      timeAmbiguous: cellTime.ambiguousMeridiem,
      optional: /\boptional\b/i.test(cellText),
    };
  }

  // 2. Match against week/global templates by subject name
  const normHeader = subjectHeader.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const headerWords = normHeader.split(/\s+/).filter((w) => w.length >= 2);

  let matched = weekTemplates.find((tpl) => {
    const tplName = (tpl.subject ?? tpl.label).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    return tplName === normHeader || tplName.includes(normHeader) || normHeader.includes(tplName);
  });

  if (!matched && headerWords.length > 0) {
    matched = weekTemplates.find((tpl) => {
      const tplName = (tpl.subject ?? tpl.label).toLowerCase();
      return headerWords.some((hw) => tplName.includes(hw));
    });
  }

  // 3. Fallback by column order if templates list all daily slots in order
  if (!matched && cellColPosInSubjects >= 0 && cellColPosInSubjects < weekTemplates.length) {
    matched = weekTemplates[cellColPosInSubjects];
  }

  if (matched) {
    return {
      startTime: matched.startTime,
      endTime: matched.endTime,
      endDayOffset: matched.endDayOffset,
      durationMinutes: matched.durationMinutes,
      optional: Boolean(matched.optional) || /\boptional\b/i.test(cellText),
    };
  }

  return {
    startTime: null,
    endTime: null,
    endDayOffset: 0,
    durationMinutes: 0,
    optional: /\boptional\b/i.test(cellText),
  };
}

function buildSessionsFromSubjectRow(params: {
  weekIndex: number;
  relativeDayIndex: number;
  studyDayIndex: number;
  calendarDayIndex: number;
  pageNumber: number;
  subjectColumns: Array<{ colIndex: number; subject: string; label: string }>;
  row: string[];
  globalRules: CanonicalGlobalRules;
}): CanonicalScheduleSession[] {
  const {
    weekIndex,
    relativeDayIndex,
    studyDayIndex,
    calendarDayIndex,
    pageNumber,
    subjectColumns,
    row,
    globalRules,
  } = params;

  const { timeBlocks } = resolveTimeBlocksForWeek(globalRules, weekIndex);
  const sessions: CanonicalScheduleSession[] = [];

  subjectColumns.forEach((sc, subjPos) => {
    const rawCell = (row[sc.colIndex] ?? '').trim();
    if (isEmptyOrSkippedCell(rawCell)) return;
    if (isBreakLabel(rawCell)) return;

    const timing = matchTimeBlockForSubjectCell(sc.subject, rawCell, subjPos, timeBlocks);
    if (!timing.startTime || !timing.endTime || timing.durationMinutes <= 0) {
      // Skip cells whose subject time block does not exist in this week (e.g. Night Study in Week 1 when not scheduled)
      if (/night\s*study/i.test(sc.subject) && timeBlocks.length > 0) {
        return;
      }
    }

    const { topic, fullDescription, subtasks } = extractTopicAndSubtasks(rawCell);
    const cleanedTopic = topic
      .replace(
        /\b\d{1,2}(?::[0-5]\d)?\s*(?:am|pm)?\s*(?:-|–|—|to)\s*\d{1,2}(?::[0-5]\d)?\s*(?:am|pm)?\b/gi,
        ''
      )
      .replace(/^[:\-–—|\s]+|[:\-–—|\s]+$/g, '')
      .trim();

    const titleTopic = cleanedTopic || topic;
    const title = titleTopic.toLowerCase().startsWith(sc.subject.toLowerCase())
      ? titleTopic
      : `${sc.subject}: ${titleTopic}`;

    sessions.push({
      sessionId: makeSessionId(weekIndex, studyDayIndex, subjPos + 1, `${sc.subject}-${titleTopic}`),
      weekIndex,
      relativeDayIndex,
      studyDayIndex,
      calendarDayIndex,
      calendarDate: null,
      weekday: null,
      subject: sc.subject,
      title: title.length > 120 ? `${title.slice(0, 117).trim()}...` : title,
      topic: titleTopic,
      fullDescription,
      subtasks,
      startTime: timing.startTime,
      endTime: timing.endTime,
      endDayOffset: timing.endDayOffset,
      durationMinutes: timing.durationMinutes,
      category: inferCategory(`${sc.subject} ${titleTopic}`),
      priority: inferPriority(`${sc.subject} ${titleTopic}`),
      optional: timing.optional,
      included: true,
      timeAmbiguous: timing.timeAmbiguous,
      sourcePage: pageNumber,
      sourceText: `${row[0] ?? ''} | ${sc.subject}: ${rawCell}`,
      confidence: timing.startTime ? 0.94 : 0.65,
      userEdited: false,
      provenance: 'explicit',
    });
  });

  return sessions;
}

function interpretSubjectColumnAndRelativeSchedule(
  pages: ExtractedPdfPage[],
  globalRules: CanonicalGlobalRules
): CanonicalScheduleWeek[] {
  const weekMap = new Map<number, CanonicalScheduleDay[]>();
  let currentWeek = 1;
  let runningStudyDay = 0;
  let runningCalDay = 0;

  const ensureWeekDays = (w: number): CanonicalScheduleDay[] => {
    let arr = weekMap.get(w);
    if (!arr) {
      arr = [];
      weekMap.set(w, arr);
    }
    return arr;
  };

  for (const page of pages) {
    // Track inline Week headings on this page
    const pageTextLines = (page.layoutText || page.text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    if (page.tables && page.tables.some((t) => t.tableType === 'subject')) {
      for (const tbl of page.tables) {
        if (tbl.tableType !== 'subject' || !tbl.subjectColumns || tbl.subjectColumns.length === 0) {
          continue;
        }

        // Check if page had a standalone "Week N" heading right above the table (before header/rows)
        const headerFirstCell = tbl.headers[0] ?? '';
        const headerLineIdx = headerFirstCell
          ? pageTextLines.findIndex((l) => l.toLowerCase().includes(headerFirstCell.toLowerCase()))
          : -1;
        const firstDataText = tbl.rows[0]?.[0]?.trim() ?? '';
        const firstDataLineIdx = firstDataText
          ? pageTextLines.findIndex((l) => l.toLowerCase().startsWith(firstDataText.toLowerCase()))
          : -1;
        const cutoffIdx =
          headerLineIdx >= 0
            ? headerLineIdx
            : firstDataLineIdx >= 0
            ? firstDataLineIdx
            : pageTextLines.length;

        const firstWeekHeading = pageTextLines
          .slice(0, cutoffIdx)
          .find((l) => /^week\s+(\d{1,3})\b/i.test(l) && !l.includes('|'));
        if (firstWeekHeading) {
          const hm = /^week\s+(\d{1,3})\b/i.exec(firstWeekHeading);
          if (hm) {
            const wNum = Number(hm[1]);
            if (wNum >= 1 && wNum <= 104 && ensureWeekDays(wNum).length === 0) {
              currentWeek = wNum;
            }
          }
        }

        for (const row of tbl.rows) {
          const firstCell = (row[0] ?? '').trim();
          const rowJoined = row.map((c) => c.trim()).filter(Boolean).join(' ');
          if (!rowJoined) continue;

          // 1. Week banner or week switch marker (e.g. "Week 3", "W3 D1", "Week 2 - Day 1")
          const explicitWeekMatch = /\bweek\s*(\d{1,3})\b/i.exec(firstCell) ?? /\bw(\d{1,2})d\d/i.exec(firstCell);
          if (explicitWeekMatch) {
            const wNum = Number(explicitWeekMatch[1]);
            if (wNum >= 1 && wNum <= 104) currentWeek = wNum;
          }

          // Pure week banner row without day marker or subject cells
          const restNonEmpty = row.slice(1).some((c) => !isEmptyOrSkippedCell(c));
          if (/^week\s*\d{1,3}\b/i.test(firstCell) && !/\bday\s*\d+/i.test(firstCell) && !restNonEmpty) {
            continue;
          }

          // 2. Recovery day row
          if (
            /\b(?:recovery|rest|off)\s*day\b/i.test(firstCell) ||
            (/\brecovery\b/i.test(rowJoined) && !restNonEmpty)
          ) {
            runningCalDay += 1;
            const days = ensureWeekDays(currentWeek);
            days.push({
              dayKey: `w${currentWeek}-rec-${runningCalDay}`,
              weekIndex: currentWeek,
              relativeDayIndex: days.length + 1,
              studyDayIndex: null,
              calendarDayIndex: runningCalDay,
              calendarDate: null,
              weekday: null,
              dayType: 'recovery',
              label: firstCell || 'Recovery Day',
              sessions: [],
              breaks: [],
              totalStudyMinutes: 0,
              expectedDailyMinutes: 0,
              sourcePage: page.pageNumber,
            });
            continue;
          }

          // 3. Study day row inside subject-column table
          if (!restNonEmpty) continue;

          // Auto-roll to next week if currentWeek already reached studyDaysPerWeek
          const targetStudyPerWeek = globalRules.studyDaysPerWeek ?? 6;
          if (!explicitWeekMatch && ensureWeekDays(currentWeek).filter((d) => d.dayType === 'study').length >= targetStudyPerWeek) {
            // Add recovery day if none yet & rule specifies recoveryDaysPerWeek === 1
            const currentDays = ensureWeekDays(currentWeek);
            if (
              (globalRules.recoveryDaysPerWeek ?? 0) >= 1 &&
              !currentDays.some((d) => d.dayType === 'recovery')
            ) {
              runningCalDay += 1;
              currentDays.push({
                dayKey: `w${currentWeek}-rec-${runningCalDay}`,
                weekIndex: currentWeek,
                relativeDayIndex: currentDays.length + 1,
                studyDayIndex: null,
                calendarDayIndex: runningCalDay,
                calendarDate: null,
                weekday: null,
                dayType: 'recovery',
                label: 'Recovery Day',
                sessions: [],
                breaks: [],
                totalStudyMinutes: 0,
                expectedDailyMinutes: 0,
                sourcePage: page.pageNumber,
              });
            }
            currentWeek += 1;
          }

          runningCalDay += 1;
          runningStudyDay += 1;
          const days = ensureWeekDays(currentWeek);
          const relDayIdx = days.length + 1;

          const sessions = buildSessionsFromSubjectRow({
            weekIndex: currentWeek,
            relativeDayIndex: relDayIdx,
            studyDayIndex: runningStudyDay,
            calendarDayIndex: runningCalDay,
            pageNumber: page.pageNumber,
            subjectColumns: tbl.subjectColumns,
            row,
            globalRules,
          });

          const { dailyStudyHours } = resolveTimeBlocksForWeek(globalRules, currentWeek);
          const totalStudyMinutes = sessions
            .filter((s) => s.included)
            .reduce((sum, s) => sum + s.durationMinutes, 0);

          days.push({
            dayKey: `w${currentWeek}-d${relDayIdx}-${runningStudyDay}`,
            weekIndex: currentWeek,
            relativeDayIndex: relDayIdx,
            studyDayIndex: runningStudyDay,
            calendarDayIndex: runningCalDay,
            calendarDate: null,
            weekday: null,
            dayType: 'study',
            label: firstCell || `Day ${relDayIdx}`,
            sessions,
            breaks: globalRules.breaks,
            totalStudyMinutes,
            expectedDailyMinutes: dailyStudyHours ? Math.round(dailyStudyHours * 60) : null,
            sourcePage: page.pageNumber,
          });
        }
      }
    } else {
      // Line-based relative weekly parser (Type B without tabular subject columns)
      let activeDay: CanonicalScheduleDay | null = null;
      let prevEndMin: number | undefined;

      for (const line of pageTextLines) {
        const wHeading = /\bweek\s*(\d{1,3})\b/i.exec(line);
        if (wHeading && !/\bday\s*\d+/i.test(line) && !parseTimeRangeString(line)) {
          currentWeek = Number(wHeading[1]);
          activeDay = null;
          prevEndMin = undefined;
          continue;
        }

        const isRuleOrPolicyLine =
          /\b(?:policy|rules?|duration|every\s+7th|per\s+week|default\s+(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday))\b/i.test(
            line
          );
        if (
          !isRuleOrPolicyLine &&
          /^(?:[-*•]\s*)?(?:day\s*\d+\s*[:\-–—]?\s*)?(?:recovery|rest)\s*day\b/i.test(line) &&
          !parseTimeRangeString(line)
        ) {
          runningCalDay += 1;
          const days = ensureWeekDays(currentWeek);
          days.push({
            dayKey: `w${currentWeek}-rec-${runningCalDay}`,
            weekIndex: currentWeek,
            relativeDayIndex: days.length + 1,
            studyDayIndex: null,
            calendarDayIndex: runningCalDay,
            calendarDate: null,
            weekday: null,
            dayType: 'recovery',
            label: line,
            sessions: [],
            breaks: [],
            totalStudyMinutes: 0,
            expectedDailyMinutes: 0,
            sourcePage: page.pageNumber,
          });
          activeDay = null;
          prevEndMin = undefined;
          continue;
        }

        const dayMatch = /\bday\s*(\d{1,3})\b/i.exec(line);
        const lineTime = parseTimeRangeString(line, prevEndMin);

        if (dayMatch) {
          runningCalDay += 1;
          runningStudyDay += 1;
          const days = ensureWeekDays(currentWeek);
          const { dailyStudyHours } = resolveTimeBlocksForWeek(globalRules, currentWeek);
          activeDay = {
            dayKey: `w${currentWeek}-d${days.length + 1}-${runningStudyDay}`,
            weekIndex: currentWeek,
            relativeDayIndex: days.length + 1,
            studyDayIndex: runningStudyDay,
            calendarDayIndex: runningCalDay,
            calendarDate: null,
            weekday: null,
            dayType: 'study',
            label: `Day ${dayMatch[1]}`,
            sessions: [],
            breaks: globalRules.breaks,
            totalStudyMinutes: 0,
            expectedDailyMinutes: dailyStudyHours ? Math.round(dailyStudyHours * 60) : null,
            sourcePage: page.pageNumber,
          };
          days.push(activeDay);
          prevEndMin = undefined;
        }

        if (lineTime && activeDay && !isBreakLabel(line)) {
          prevEndMin =
            lineTime.endDayOffset === 1
              ? 24 * 60
              : Number(lineTime.endTime.slice(0, 2)) * 60 + Number(lineTime.endTime.slice(3, 5));
          const titleClean = line
            .replace(/^[-*•\s]*day\s*\d+\s*[:\-–—]?\s*/i, '')
            .replace(
              /\b\d{1,2}(?::[0-5]\d)?\s*(?:am|pm)?\s*(?:-|–|—|to)\s*\d{1,2}(?::[0-5]\d)?\s*(?:am|pm)?\b/gi,
              ''
            )
            .replace(/^[:\-–—|\s]+|[:\-–—|\s]+$/g, '')
            .trim();
          const { topic, fullDescription, subtasks } = extractTopicAndSubtasks(titleClean || line);
          activeDay.sessions.push({
            sessionId: makeSessionId(
              currentWeek,
              activeDay.studyDayIndex,
              activeDay.sessions.length + 1,
              topic
            ),
            weekIndex: currentWeek,
            relativeDayIndex: activeDay.relativeDayIndex,
            studyDayIndex: activeDay.studyDayIndex,
            calendarDayIndex: activeDay.calendarDayIndex,
            calendarDate: null,
            weekday: null,
            subject: topic.split(':')[0]?.trim() || 'Study',
            title: topic,
            topic,
            fullDescription,
            subtasks,
            startTime: lineTime.startTime,
            endTime: lineTime.endTime,
            endDayOffset: lineTime.endDayOffset,
            durationMinutes: lineTime.durationMinutes,
            category: inferCategory(topic),
            priority: inferPriority(topic),
            optional: /\boptional\b/i.test(line),
            included: true,
            timeAmbiguous: lineTime.ambiguousMeridiem,
            sourcePage: page.pageNumber,
            sourceText: line,
            confidence: 0.9,
            userEdited: false,
            provenance: 'explicit',
          });
          activeDay.totalStudyMinutes += lineTime.durationMinutes;
        }
      }
    }
  }

  // Ensure every week that has study days but missed a trailing recovery row adds one if recoveryDaysPerWeek >= 1
  const sortedWeekNums = Array.from(weekMap.keys()).sort((a, b) => a - b);
  return sortedWeekNums.map((wNum) => {
    const days = weekMap.get(wNum) ?? [];
    if (
      (globalRules.recoveryDaysPerWeek ?? 0) >= 1 &&
      days.some((d) => d.dayType === 'study') &&
      !days.some((d) => d.dayType === 'recovery')
    ) {
      runningCalDay += 1;
      days.push({
        dayKey: `w${wNum}-rec-auto-${runningCalDay}`,
        weekIndex: wNum,
        relativeDayIndex: days.length + 1,
        studyDayIndex: null,
        calendarDayIndex: runningCalDay,
        calendarDate: null,
        weekday: null,
        dayType: 'recovery',
        label: 'Recovery Day',
        sessions: [],
        breaks: [],
        totalStudyMinutes: 0,
        expectedDailyMinutes: 0,
        sourcePage: days[days.length - 1]?.sourcePage ?? 1,
      });
    }

    const { dailyStudyHours } = resolveTimeBlocksForWeek(globalRules, wNum);
    const studyDaysCount = days.filter((d) => d.dayType === 'study').length;
    const recoveryDaysCount = days.filter((d) => d.dayType === 'recovery').length;
    const sessionsCount = days.reduce(
      (sum, d) => sum + d.sessions.filter((s) => s.included).length,
      0
    );
    const totalStudyMinutes = days.reduce((sum, d) => sum + d.totalStudyMinutes, 0);

    return {
      weekIndex: wNum,
      label: `Week ${wNum}`,
      days,
      studyDaysCount,
      recoveryDaysCount,
      sessionsCount,
      totalStudyMinutes,
      expectedWeeklyMinutes:
        dailyStudyHours !== null ? Math.round(dailyStudyHours * 60 * studyDaysCount) : null,
    };
  });
}

function interpretExplicitDatedSchedule(
  pages: ExtractedPdfPage[],
  referenceDateISO: string
): { weeks: CanonicalScheduleWeek[]; unassignedSessions: CanonicalScheduleSession[] } {
  const refYear = Number(referenceDateISO.slice(0, 4)) || new Date().getFullYear();
  const byDate = new Map<string, CanonicalScheduleSession[]>();
  const unassignedSessions: CanonicalScheduleSession[] = [];
  let seq = 0;

  for (const page of pages) {
    const lines = (page.layoutText || page.text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    let activeDate: string | null = null;
    let prevEndMin: number | undefined;

    for (const line of lines) {
      const dates = extractExplicitDatesFromText(line, refYear);
      const lineDate = dates[0]?.iso ?? null;
      if (lineDate && !parseTimeRangeString(line)) {
        activeDate = lineDate;
        prevEndMin = undefined;
        continue;
      }

      const targetDate = lineDate ?? activeDate;
      const tr = parseTimeRangeString(line, prevEndMin);
      if (!tr || isBreakLabel(line)) continue;

      prevEndMin =
        tr.endDayOffset === 1
          ? 24 * 60
          : Number(tr.endTime.slice(0, 2)) * 60 + Number(tr.endTime.slice(3, 5));

      const rawTitle = line
        .replace(/\b20\d{2}-\d{1,2}-\d{1,2}\b/g, '')
        .replace(
          /\b\d{1,2}(?:st|nd|rd|th)?\s+(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?(?:,?\s*20\d{2})?\b/gi,
          ''
        )
        .replace(
          /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s*20\d{2})?\b/gi,
          ''
        )
        .replace(
          /\b\d{1,2}(?::[0-5]\d)?\s*(?:am|pm)?\s*(?:-|–|—|to)\s*\d{1,2}(?::[0-5]\d)?\s*(?:am|pm)?\b/gi,
          ''
        )
        .replace(/\b(?:mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b/gi, '')
        .replace(/^[:\-–—|,\s]+|[:\-–—|,\s]+$/g, '')
        .trim();

      const { topic, fullDescription, subtasks } = extractTopicAndSubtasks(rawTitle || line);
      const session: CanonicalScheduleSession = {
        sessionId: makeSessionId(1, seq + 1, ++seq, topic),
        weekIndex: 1,
        relativeDayIndex: null,
        studyDayIndex: null,
        calendarDayIndex: null,
        calendarDate: targetDate,
        weekday: targetDate ? new Date(`${targetDate}T00:00:00Z`).getUTCDay() : null,
        subject: topic.split(':')[0]?.trim() || 'Study',
        title: topic || 'Study Session',
        topic: topic || 'Study Session',
        fullDescription,
        subtasks,
        startTime: tr.startTime,
        endTime: tr.endTime,
        endDayOffset: tr.endDayOffset,
        durationMinutes: tr.durationMinutes,
        category: inferCategory(topic),
        priority: inferPriority(topic),
        optional: /\boptional\b/i.test(line),
        included: true,
        timeAmbiguous: tr.ambiguousMeridiem,
        sourcePage: page.pageNumber,
        sourceText: line,
        confidence: 0.94,
        userEdited: false,
        provenance: 'explicit',
      };

      if (targetDate) {
        const list = byDate.get(targetDate) ?? [];
        list.push(session);
        byDate.set(targetDate, list);
      } else {
        unassignedSessions.push(session);
      }
    }
  }

  const sortedDates = Array.from(byDate.keys()).sort();
  if (sortedDates.length === 0) {
    return { weeks: [], unassignedSessions };
  }

  const days: CanonicalScheduleDay[] = sortedDates.map((iso, idx) => {
    const sessions = (byDate.get(iso) ?? []).map((s) => ({
      ...s,
      relativeDayIndex: idx + 1,
      studyDayIndex: idx + 1,
      calendarDayIndex: idx + 1,
    }));
    const wd = new Date(`${iso}T00:00:00Z`).getUTCDay();
    return {
      dayKey: `dated-${iso}`,
      weekIndex: 1,
      relativeDayIndex: idx + 1,
      studyDayIndex: idx + 1,
      calendarDayIndex: idx + 1,
      calendarDate: iso,
      weekday: wd,
      dayType: 'study',
      label: `${iso} (${WEEKDAY_FULL_NAMES[wd]})`,
      sessions,
      breaks: [],
      totalStudyMinutes: sessions.reduce((sum, s) => sum + s.durationMinutes, 0),
      expectedDailyMinutes: null,
      sourcePage: sessions[0]?.sourcePage ?? 1,
    };
  });

  return {
    weeks: [
      {
        weekIndex: 1,
        label: 'Scheduled Dates',
        days,
        studyDaysCount: days.length,
        recoveryDaysCount: 0,
        sessionsCount: days.reduce((sum, d) => sum + d.sessions.length, 0),
        totalStudyMinutes: days.reduce((sum, d) => sum + d.totalStudyMinutes, 0),
        expectedWeeklyMinutes: null,
      },
    ],
    unassignedSessions,
  };
}

function interpretRecurringWeekdayTimetable(
  pages: ExtractedPdfPage[],
  globalRules: CanonicalGlobalRules
): CanonicalScheduleWeek[] {
  const byWeekday = new Map<number, CanonicalScheduleSession[]>();
  const addSlot = (wd: number, session: CanonicalScheduleSession) => {
    const arr = byWeekday.get(wd) ?? [];
    const dup = arr.some(
      (s) =>
        s.startTime === session.startTime &&
        s.endTime === session.endTime &&
        s.title.toLowerCase() === session.title.toLowerCase()
    );
    if (!dup) {
      arr.push(session);
      byWeekday.set(wd, arr);
    }
  };

  let seq = 0;

  for (const page of pages) {
    for (const tbl of page.tables ?? []) {
      if (tbl.weekdayColumns.length === 0) continue;
      let prevEnd: number | undefined;
      for (const row of tbl.rows) {
        const tr = parseTimeRangeString(row[0] ?? '', prevEnd);
        if (!tr) continue;
        prevEnd =
          tr.endDayOffset === 1
            ? 24 * 60
            : Number(tr.endTime.slice(0, 2)) * 60 + Number(tr.endTime.slice(3, 5));

        for (const wc of tbl.weekdayColumns) {
          const cellText = (row[wc.colIndex] ?? '').trim();
          if (isEmptyOrSkippedCell(cellText) || isBreakLabel(cellText)) continue;
          if (wc.weekday === 0 && globalRules.sundayPolicy === 'rest') continue;

          const { topic, fullDescription, subtasks } = extractTopicAndSubtasks(cellText);
          addSlot(wc.weekday, {
            sessionId: makeSessionId(1, wc.weekday, ++seq, topic),
            weekIndex: 1,
            relativeDayIndex: null,
            studyDayIndex: null,
            calendarDayIndex: null,
            calendarDate: null,
            weekday: wc.weekday,
            subject: topic.split(':')[0]?.trim() || 'Study',
            title: topic,
            topic,
            fullDescription,
            subtasks,
            startTime: tr.startTime,
            endTime: tr.endTime,
            endDayOffset: tr.endDayOffset,
            durationMinutes: tr.durationMinutes,
            category: inferCategory(topic),
            priority: inferPriority(topic),
            optional:
              /\boptional\b/i.test(cellText) ||
              (wc.weekday === 0 && globalRules.sundayPolicy === 'optional_review'),
            included: !(wc.weekday === 0 && globalRules.sundayPolicy === 'optional_review'),
            timeAmbiguous: tr.ambiguousMeridiem,
            sourcePage: page.pageNumber,
            sourceText: `${WEEKDAY_FULL_NAMES[wc.weekday]} | ${row[0] ?? ''} | ${cellText}`,
            confidence: 0.92,
            userEdited: false,
            provenance: 'explicit',
          });
        }
      }
    }

    // Also inspect natural language weekday lines ("Monday: 9:00 AM–11:00 AM Java OOP")
    const lines = (page.layoutText || page.text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    let activeWeekdays: number[] =
      globalRules.studyWeekdays.length > 0 ? globalRules.studyWeekdays : [1, 2, 3, 4, 5, 6];

    for (const line of lines) {
      if (line.includes('|')) continue;
      if (/^(?:study\s*hours|study\s*days|duration|period|sunday)/i.test(line)) continue;
      const lineWdMatch =
        /^\s*(mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b/i.exec(
          line
        );
      if (lineWdMatch) {
        const wd = normalizeWeekdayNumber(lineWdMatch[1]);
        if (wd !== null) activeWeekdays = [wd];
      }
      const tr = parseTimeRangeString(line);
      if (!tr || isBreakLabel(line)) continue;
      const rawTitle = line
        .replace(
          /\b(?:every\s+)?(?:mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b[,:\-–—\s]*/gi,
          ''
        )
        .replace(
          /\b\d{1,2}(?::[0-5]\d)?\s*(?:am|pm)?\s*(?:-|–|—|to)\s*\d{1,2}(?::[0-5]\d)?\s*(?:am|pm)?\b/gi,
          ''
        )
        .replace(/^[:\-–—|\s]+|[:\-–—|\s]+$/g, '')
        .trim();
      if (rawTitle.length < 2) continue;
      const { topic, fullDescription, subtasks } = extractTopicAndSubtasks(rawTitle);

      for (const wd of activeWeekdays) {
        if (wd === 0 && globalRules.sundayPolicy === 'rest') continue;
        addSlot(wd, {
          sessionId: makeSessionId(1, wd, ++seq, topic),
          weekIndex: 1,
          relativeDayIndex: null,
          studyDayIndex: null,
          calendarDayIndex: null,
          calendarDate: null,
          weekday: wd,
          subject: topic.split(':')[0]?.trim() || 'Study',
          title: topic,
          topic,
          fullDescription,
          subtasks,
          startTime: tr.startTime,
          endTime: tr.endTime,
          endDayOffset: tr.endDayOffset,
          durationMinutes: tr.durationMinutes,
          category: inferCategory(topic),
          priority: inferPriority(topic),
          optional: /\boptional\b/i.test(line),
          included: true,
          timeAmbiguous: tr.ambiguousMeridiem,
          sourcePage: page.pageNumber,
          sourceText: line,
          confidence: 0.88,
          userEdited: false,
          provenance: 'explicit',
        });
      }
    }
  }

  const order = [1, 2, 3, 4, 5, 6, 0];
  const days: CanonicalScheduleDay[] = [];
  let relIdx = 0;

  for (const wd of order) {
    const sessions = (byWeekday.get(wd) ?? []).sort((a, b) =>
      (a.startTime ?? '').localeCompare(b.startTime ?? '')
    );
    const isRecovery =
      globalRules.recoveryWeekday === wd ||
      (wd === 0 && (globalRules.sundayPolicy === 'rest' || sessions.length === 0) && byWeekday.size >= 5);

    if (sessions.length === 0 && !isRecovery) continue;

    relIdx += 1;
    days.push({
      dayKey: `rec-wd-${wd}`,
      weekIndex: 1,
      relativeDayIndex: relIdx,
      studyDayIndex: isRecovery ? null : relIdx,
      calendarDayIndex: relIdx,
      calendarDate: null,
      weekday: wd,
      dayType: isRecovery ? 'recovery' : 'study',
      label: isRecovery ? `Recovery Day (${WEEKDAY_FULL_NAMES[wd]})` : WEEKDAY_FULL_NAMES[wd],
      sessions: isRecovery ? [] : sessions,
      breaks: isRecovery ? [] : globalRules.breaks,
      totalStudyMinutes: isRecovery
        ? 0
        : sessions.filter((s) => s.included).reduce((sum, s) => sum + s.durationMinutes, 0),
      expectedDailyMinutes: null,
      sourcePage: sessions[0]?.sourcePage ?? 1,
    });
  }

  if (days.length === 0) return [];
  const studyDaysCount = days.filter((d) => d.dayType === 'study').length;
  const recoveryDaysCount = days.filter((d) => d.dayType === 'recovery').length;
  const sessionsCount = days.reduce((sum, d) => sum + d.sessions.filter((s) => s.included).length, 0);
  const totalStudyMinutes = days.reduce((sum, d) => sum + d.totalStudyMinutes, 0);

  return [
    {
      weekIndex: 1,
      label: 'Weekly Timetable',
      days,
      studyDaysCount,
      recoveryDaysCount,
      sessionsCount,
      totalStudyMinutes,
      expectedWeeklyMinutes: null,
    },
  ];
}

function extractRoadmapNotes(pages: ExtractedPdfPage[]): string[] {
  const milestones: string[] = [];
  for (const page of pages) {
    const lines = (page.layoutText || page.text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (const line of lines) {
      if (
        /^(?:[-*•]\s*)?(?:week|phase|milestone|stage|module|sprint|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b.*(?::|-|–|—|\|)/i.test(
          line
        )
      ) {
        if (!milestones.includes(line)) milestones.push(line);
      }
    }
  }
  return milestones;
}

export function interpretPdfToCanonicalSchedule(
  input: InterpretPdfDocumentInput
): {
  classificationResult: DocumentClassificationResult;
  document: CanonicalScheduleDocument;
} {
  const referenceDateISO = input.referenceDateISO ?? getTodayISO();
  const refYear = Number(referenceDateISO.slice(0, 4)) || new Date().getFullYear();

  const classificationResult = classifyScheduleDocument({
    pages: input.pages,
    isScannedOrEmpty: input.isScannedOrEmpty,
    totalCharacters: input.totalCharacters,
  });

  const globalRules = extractGlobalRules(input.pages);
  const fullText = input.pages.map((p) => p.text).join('\n');
  const detectedRange = extractMonthYearRangeFromText(fullText, refYear);

  let startDate: string | null = detectedRange?.startDate ?? null;
  let endDate: string | null = detectedRange?.endDate ?? null;
  let dateRangeProvenance: PdfProvenance | null = detectedRange?.provenance ?? null;

  // Check explicit Start Date declaration inside document text
  const startLineMatch = /(?:start\s*date|starts?\s*(?:on|from)|effective\s*(?:from)?)\s*[:\-–—]\s*(.+)/i.exec(
    fullText
  );
  if (startLineMatch) {
    const explicit = extractExplicitDatesFromText(startLineMatch[1], refYear)[0]?.iso ?? null;
    if (explicit) {
      startDate = explicit;
      dateRangeProvenance = 'explicit';
    }
  }

  let weeks: CanonicalScheduleWeek[] = [];
  let unassignedSessions: CanonicalScheduleSession[] = [];

  if (
    classificationResult.classification === 'subject_column_timetable' ||
    classificationResult.classification === 'relative_weekly'
  ) {
    weeks = interpretSubjectColumnAndRelativeSchedule(input.pages, globalRules);
  } else if (classificationResult.classification === 'recurring_timetable') {
    weeks = interpretRecurringWeekdayTimetable(input.pages, globalRules);
  } else if (classificationResult.classification === 'explicit_dated') {
    const datedRes = interpretExplicitDatedSchedule(input.pages, referenceDateISO);
    weeks = datedRes.weeks;
    unassignedSessions = datedRes.unassignedSessions;
    const firstDated = weeks[0]?.days[0]?.calendarDate ?? null;
    const lastDated = weeks[0]?.days[weeks[0].days.length - 1]?.calendarDate ?? null;
    if (firstDated) {
      startDate = firstDated;
      endDate = lastDated;
      dateRangeProvenance = 'explicit';
    }
  } else if (classificationResult.classification === 'structured_roadmap') {
    const roadmapNotes = extractRoadmapNotes(input.pages);
    globalRules.notes = Array.from(new Set([...globalRules.notes, ...roadmapNotes]));
  }

  let totalStudyDays = 0;
  let totalRecoveryDays = 0;
  let totalSessions = 0;
  let totalMinutes = 0;
  for (const w of weeks) {
    totalStudyDays += w.studyDaysCount;
    totalRecoveryDays += w.recoveryDaysCount;
    totalSessions += w.sessionsCount;
    totalMinutes += w.totalStudyMinutes;
  }

  const baseDoc: CanonicalScheduleDocument = {
    documentId: `doc-${input.documentHash}`,
    fileName: input.fileName,
    fileSize: input.fileSize,
    documentHash: input.documentHash,
    classification: classificationResult.classification,
    classificationLabel: classificationResult.label,
    classificationReasons: classificationResult.reasons,
    analysisSource: 'local',
    startDate,
    endDate,
    dateRangeProvenance,
    dateConfirmedByUser: dateRangeProvenance === 'explicit',
    globalRules,
    weeks,
    unassignedSessions,
    validationState: 'valid',
    issues: [],
    expectedMetrics: {
      expectedWeeks: globalRules.totalWeeks,
      expectedStudyDays: globalRules.statedTotalStudyDays,
      expectedRecoveryDays: globalRules.statedTotalRecoveryDays,
      expectedSessions: globalRules.statedTotalSessions,
      expectedTotalHours: globalRules.statedTotalHours,
      processedPages: input.pages.length,
      totalPages: input.pages.length,
      failedPages: input.failedPages ?? [],
    },
    totalStudyDays,
    totalRecoveryDays,
    totalSessions,
    totalHours: Math.round((totalMinutes / 60) * 100) / 100,
    canConfirmImport: false,
  };

  const resolved = startDate ? resolveCanonicalScheduleDates(baseDoc) : baseDoc;
  const validated = validateCanonicalDocument(resolved, input.existingActivities ?? []);

  return {
    classificationResult,
    document: validated,
  };
}
