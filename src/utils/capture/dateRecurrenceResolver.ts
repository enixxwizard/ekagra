import type {
  CanonicalRecoveryPolicy,
  CanonicalScheduleDay,
  CanonicalScheduleDocument,
  CanonicalScheduleSession,
  CanonicalScheduleWeek,
} from '../../types/pdfSchedule';
import { getActivityDurationMinutes, shiftDateISO } from '../dateTime';
import {
  normalizeWeekdayNumber,
  sanitizeIsoDate,
  WEEKDAY_FULL_NAMES,
} from '../pdfSchemaValidator';

export interface RecurrenceResolutionOverrides {
  startDate?: string | null;
  recoveryPolicy?: CanonicalRecoveryPolicy;
  recoveryWeekday?: number | null;
  customDaysOff?: string[];
  dateConfirmedByUser?: boolean;
}

export function getIsoWeekdayUTC(isoDate: string): number {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y, (m || 1) - 1, d || 1)).getUTCDay();
}

function findMentionedWeekdayMismatch(
  sourceText: string,
  resolvedWeekday: number,
  isoDate: string
): string | null {
  const match =
    /\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i.exec(sourceText);
  if (!match) return null;
  const statedDay = normalizeWeekdayNumber(match[1]);
  if (statedDay === null || statedDay === resolvedWeekday) return null;
  return `Date ${isoDate} is ${WEEKDAY_FULL_NAMES[resolvedWeekday]}, but source text stated "${match[1]}".`;
}

function recalculateDayMetrics(day: CanonicalScheduleDay): CanonicalScheduleDay {
  const activeSessions = day.sessions.filter((s) => s.included);
  const totalStudyMinutes = activeSessions.reduce((sum, s) => sum + s.durationMinutes, 0);
  return {
    ...day,
    totalStudyMinutes,
  };
}

function recalculateWeekMetrics(week: CanonicalScheduleWeek): CanonicalScheduleWeek {
  const days = week.days.map(recalculateDayMetrics);
  let studyDaysCount = 0;
  let recoveryDaysCount = 0;
  let sessionsCount = 0;
  let totalStudyMinutes = 0;

  for (const d of days) {
    if (d.dayType === 'study') studyDaysCount += 1;
    else if (d.dayType === 'recovery') recoveryDaysCount += 1;
    const includedSessions = d.sessions.filter((s) => s.included);
    sessionsCount += includedSessions.length;
    totalStudyMinutes += d.totalStudyMinutes;
  }

  return {
    ...week,
    days,
    studyDaysCount,
    recoveryDaysCount,
    sessionsCount,
    totalStudyMinutes,
  };
}

export function recalculateCanonicalDocumentTotals(
  doc: CanonicalScheduleDocument
): CanonicalScheduleDocument {
  const weeks = doc.weeks.map(recalculateWeekMetrics);
  let totalStudyDays = 0;
  let totalRecoveryDays = 0;
  let totalSessions = 0;
  let totalMinutes = 0;
  let maxResolvedDate: string | null = null;

  for (const w of weeks) {
    totalStudyDays += w.studyDaysCount;
    totalRecoveryDays += w.recoveryDaysCount;
    totalSessions += w.sessionsCount;
    totalMinutes += w.totalStudyMinutes;
    for (const d of w.days) {
      if (d.calendarDate && (!maxResolvedDate || d.calendarDate > maxResolvedDate)) {
        maxResolvedDate = d.calendarDate;
      }
    }
  }

  for (const s of doc.unassignedSessions) {
    if (s.included) {
      totalSessions += 1;
      totalMinutes += s.durationMinutes;
      if (s.calendarDate && (!maxResolvedDate || s.calendarDate > maxResolvedDate)) {
        maxResolvedDate = s.calendarDate;
      }
    }
  }

  return {
    ...doc,
    weeks,
    endDate: maxResolvedDate ?? doc.endDate,
    totalStudyDays,
    totalRecoveryDays,
    totalSessions,
    totalHours: Math.round((totalMinutes / 60) * 100) / 100,
  };
}

export function resolveCanonicalScheduleDates(
  doc: CanonicalScheduleDocument,
  overrides?: RecurrenceResolutionOverrides
): CanonicalScheduleDocument {
  const startDate =
    overrides && 'startDate' in overrides
      ? sanitizeIsoDate(overrides.startDate)
      : sanitizeIsoDate(doc.startDate);
  const recoveryPolicy = overrides?.recoveryPolicy ?? doc.globalRules.recoveryPolicy;
  const recoveryWeekday =
    overrides && 'recoveryWeekday' in overrides
      ? overrides.recoveryWeekday ?? null
      : doc.globalRules.recoveryWeekday;
  const customDaysOff = Array.from(
    new Set(
      (overrides?.customDaysOff ?? doc.globalRules.customDaysOff)
        .map((d) => sanitizeIsoDate(d))
        .filter((d): d is string => Boolean(d))
    )
  ).sort();
  const customOffSet = new Set(customDaysOff);

  const nextRules = {
    ...doc.globalRules,
    recoveryPolicy,
    recoveryWeekday,
    customDaysOff,
  };

  // Explicit dated documents preserve their calendarDate per session/day and verify weekdays
  if (doc.classification === 'explicit_dated') {
    const nextWeeks = doc.weeks.map((week) => {
      const nextDays = week.days.map((day) => {
        const iso = sanitizeIsoDate(day.calendarDate);
        const weekday = iso ? getIsoWeekdayUTC(iso) : day.weekday;
        const sessions = day.sessions.map((s) => {
          const sDate = sanitizeIsoDate(s.calendarDate) ?? iso;
          const sWd = sDate ? getIsoWeekdayUTC(sDate) : weekday;
          const mismatch =
            sDate && sWd !== null ? findMentionedWeekdayMismatch(s.sourceText, sWd, sDate) : null;
          const duration =
            s.startTime && s.endTime
              ? getActivityDurationMinutes(s.startTime, s.endTime, s.endDayOffset)
              : s.durationMinutes;
          return {
            ...s,
            calendarDate: sDate,
            weekday: sWd,
            dateMismatchWarning: mismatch,
            durationMinutes: duration,
          };
        });
        return {
          ...day,
          calendarDate: iso,
          weekday,
          dayType: (iso && customOffSet.has(iso) ? 'off' : day.dayType) as CanonicalScheduleDay['dayType'],
          sessions,
        };
      });
      return { ...week, days: nextDays };
    });

    return recalculateCanonicalDocumentTotals({
      ...doc,
      startDate,
      dateConfirmedByUser: overrides?.dateConfirmedByUser ?? doc.dateConfirmedByUser,
      globalRules: nextRules,
      weeks: nextWeeks,
    });
  }

  // Relative weekly, subject-column timetable, or recurring weekly schedules:
  // Re-index calendarDayIndex vs studyDayIndex and resolve calendarDate when startDate exists.
  let runningCalendarIdx = 0;
  let runningStudyIdx = 0;
  let dateCursor = startDate;

  const nextWeeks: CanonicalScheduleWeek[] = doc.weeks.map((week) => {
    // Separate study day templates from template recovery day rows so moving recovery weekday never shifts topics
    const studyDaysInWeek = week.days.filter((d) => d.dayType === 'study');
    const templateRecoveryDay = week.days.find((d) => d.dayType === 'recovery') ?? null;
    const weekBreaks = doc.globalRules.breaks.filter(
      (b) => (!b.weekStart || week.weekIndex >= b.weekStart) && (!b.weekEnd || week.weekIndex <= b.weekEnd)
    );

    const rebuiltDays: CanonicalScheduleDay[] = [];
    let relIdx = 0;

    if (!startDate) {
      // Unresolved calendar dates: keep deterministic relative sequence (6 study + recovery)
      for (const sDay of studyDaysInWeek) {
        relIdx += 1;
        runningCalendarIdx += 1;
        runningStudyIdx += 1;
        const sessions: CanonicalScheduleSession[] = sDay.sessions.map((s) => ({
          ...s,
          weekIndex: week.weekIndex,
          relativeDayIndex: relIdx,
          studyDayIndex: runningStudyIdx,
          calendarDayIndex: runningCalendarIdx,
          calendarDate: null,
          weekday: sDay.weekday,
          dateMismatchWarning: null,
        }));
        rebuiltDays.push({
          ...sDay,
          weekIndex: week.weekIndex,
          relativeDayIndex: relIdx,
          studyDayIndex: runningStudyIdx,
          calendarDayIndex: runningCalendarIdx,
          calendarDate: null,
          breaks: weekBreaks,
          sessions,
        });
      }

      if (templateRecoveryDay) {
        relIdx += 1;
        runningCalendarIdx += 1;
        rebuiltDays.push({
          ...templateRecoveryDay,
          weekIndex: week.weekIndex,
          relativeDayIndex: relIdx,
          studyDayIndex: null,
          calendarDayIndex: runningCalendarIdx,
          calendarDate: null,
          weekday:
            recoveryPolicy === 'fixed_weekday' ? recoveryWeekday : templateRecoveryDay.weekday,
          sessions: [],
          breaks: [],
          totalStudyMinutes: 0,
        });
      }

      return { ...week, days: rebuiltDays };
    }

    // With confirmed/provided startDate: step calendar date forward chronologically
    let studyQueueIdx = 0;
    let placedRecoveryThisWeek = false;
    let safety = 0;

    while ((studyQueueIdx < studyDaysInWeek.length || (templateRecoveryDay && !placedRecoveryThisWeek)) && safety < 31) {
      safety += 1;
      const currentIso = dateCursor!;
      const wd = getIsoWeekdayUTC(currentIso);

      const isCustomOff = customOffSet.has(currentIso);
      const isFixedRecoveryHit =
        recoveryPolicy === 'fixed_weekday' &&
        recoveryWeekday !== null &&
        wd === recoveryWeekday &&
        !placedRecoveryThisWeek;
      const isSeventhDayRecoveryHit =
        (recoveryPolicy === 'every_7th_calendar_day' || (recoveryPolicy === 'fixed_weekday' && recoveryWeekday === null)) &&
        studyQueueIdx >= studyDaysInWeek.length &&
        templateRecoveryDay !== null &&
        !placedRecoveryThisWeek;

      if (isCustomOff) {
        relIdx += 1;
        runningCalendarIdx += 1;
        rebuiltDays.push({
          dayKey: `w${week.weekIndex}-off-${currentIso}`,
          weekIndex: week.weekIndex,
          relativeDayIndex: relIdx,
          studyDayIndex: null,
          calendarDayIndex: runningCalendarIdx,
          calendarDate: currentIso,
          weekday: wd,
          dayType: 'off',
          label: `Day Off (${WEEKDAY_FULL_NAMES[wd]})`,
          sessions: [],
          breaks: [],
          totalStudyMinutes: 0,
          expectedDailyMinutes: 0,
          sourcePage: studyDaysInWeek[0]?.sourcePage ?? 1,
        });
        dateCursor = shiftDateISO(currentIso, 1);
        continue;
      }

      if (isFixedRecoveryHit || isSeventhDayRecoveryHit) {
        relIdx += 1;
        runningCalendarIdx += 1;
        placedRecoveryThisWeek = true;
        rebuiltDays.push({
          dayKey: `w${week.weekIndex}-rec-${currentIso}`,
          weekIndex: week.weekIndex,
          relativeDayIndex: relIdx,
          studyDayIndex: null,
          calendarDayIndex: runningCalendarIdx,
          calendarDate: currentIso,
          weekday: wd,
          dayType: 'recovery',
          label: `Recovery Day (${WEEKDAY_FULL_NAMES[wd]})`,
          sessions: [],
          breaks: [],
          totalStudyMinutes: 0,
          expectedDailyMinutes: 0,
          sourcePage: templateRecoveryDay?.sourcePage ?? studyDaysInWeek[0]?.sourcePage ?? 1,
        });
        dateCursor = shiftDateISO(currentIso, 1);
        continue;
      }

      if (studyQueueIdx < studyDaysInWeek.length) {
        const sDay = studyDaysInWeek[studyQueueIdx];
        studyQueueIdx += 1;
        relIdx += 1;
        runningCalendarIdx += 1;
        runningStudyIdx += 1;

        const sessions: CanonicalScheduleSession[] = sDay.sessions.map((s) => ({
          ...s,
          weekIndex: week.weekIndex,
          relativeDayIndex: relIdx,
          studyDayIndex: runningStudyIdx,
          calendarDayIndex: runningCalendarIdx,
          calendarDate: currentIso,
          weekday: wd,
          dateMismatchWarning: null,
        }));

        rebuiltDays.push({
          ...sDay,
          dayKey: `w${week.weekIndex}-sd${runningStudyIdx}-${currentIso}`,
          weekIndex: week.weekIndex,
          relativeDayIndex: relIdx,
          studyDayIndex: runningStudyIdx,
          calendarDayIndex: runningCalendarIdx,
          calendarDate: currentIso,
          weekday: wd,
          dayType: 'study',
          breaks: weekBreaks,
          sessions,
        });
        dateCursor = shiftDateISO(currentIso, 1);
        continue;
      }

      // Remaining case: fixed_weekday recovery not yet reached after all 6 study days placed -> advance calendar
      // day by day until reaching the recoveryWeekday
      relIdx += 1;
      runningCalendarIdx += 1;
      const isTargetRecovery = recoveryWeekday === null || wd === recoveryWeekday;
      if (isTargetRecovery) placedRecoveryThisWeek = true;
      rebuiltDays.push({
        dayKey: `w${week.weekIndex}-rec-${currentIso}`,
        weekIndex: week.weekIndex,
        relativeDayIndex: relIdx,
        studyDayIndex: null,
        calendarDayIndex: runningCalendarIdx,
        calendarDate: currentIso,
        weekday: wd,
        dayType: 'recovery',
        label: `Recovery Day (${WEEKDAY_FULL_NAMES[wd]})`,
        sessions: [],
        breaks: [],
        totalStudyMinutes: 0,
        expectedDailyMinutes: 0,
        sourcePage: templateRecoveryDay?.sourcePage ?? 1,
      });
      dateCursor = shiftDateISO(currentIso, 1);
    }

    return { ...week, days: rebuiltDays };
  });

  // Update active studyWeekdays when recoveryWeekday is fixed
  if (recoveryPolicy === 'fixed_weekday' && recoveryWeekday !== null) {
    nextRules.studyWeekdays = [1, 2, 3, 4, 5, 6, 0].filter((d) => d !== recoveryWeekday);
  }

  return recalculateCanonicalDocumentTotals({
    ...doc,
    startDate,
    dateRangeProvenance: overrides?.dateConfirmedByUser ? 'explicit' : doc.dateRangeProvenance,
    dateConfirmedByUser: overrides?.dateConfirmedByUser ?? doc.dateConfirmedByUser,
    globalRules: nextRules,
    weeks: nextWeeks,
  });
}
