import type {
  CanonicalBreakRule,
  CanonicalGlobalRules,
  CanonicalRecoveryPolicy,
  CanonicalTimeBlockTemplate,
  CanonicalWeeklyRule,
  ExtractedPdfPage,
  PdfSundayPolicy,
} from '../../types/pdfSchedule';
import {
  expandWeekdayRange,
  isBreakLabel,
  normalizeWeekdayNumber,
  parseTimeRangeString,
} from '../pdfSchemaValidator';

function makeRuleId(prefix: string, idx: number, seed: string): string {
  const clean = seed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 20);
  return `${prefix}-${idx}-${clean || 'rule'}`;
}

function parseWeekdaysList(raw: string): number[] {
  const days: number[] = [];
  const rangeRegex =
    /\b(mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\s*(?:-|–|—|to|through)\s*(mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b/gi;
  let rm: RegExpExecArray | null;
  while ((rm = rangeRegex.exec(raw)) !== null) {
    const s = normalizeWeekdayNumber(rm[1]);
    const e = normalizeWeekdayNumber(rm[2]);
    if (s !== null && e !== null) {
      for (const wd of expandWeekdayRange(s, e)) {
        if (!days.includes(wd)) days.push(wd);
      }
    }
  }
  const singleRegex =
    /\b(mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b/gi;
  let sm: RegExpExecArray | null;
  while ((sm = singleRegex.exec(raw)) !== null) {
    const wd = normalizeWeekdayNumber(sm[1]);
    if (wd !== null && !days.includes(wd)) days.push(wd);
  }
  return days;
}

function extractSubjectLabelNearTime(segment: string, knownSubjects: string[]): string {
  // Check exact match against known subject columns first (longest match first)
  const sortedSubjects = [...knownSubjects].sort((a, b) => b.length - a.length);
  const lowerSeg = segment.toLowerCase();
  for (const subj of sortedSubjects) {
    if (lowerSeg.includes(subj.toLowerCase())) {
      return subj;
    }
  }

  // Fallback: strip the time expression & common prepositions/parentheses
  const stripped = segment
    .replace(
      /\b\d{1,2}(?::[0-5]\d)?\s*(?:am|pm)?\s*(?:-|–|—|to)\s*\d{1,2}(?::[0-5]\d)?\s*(?:am|pm)?\b/gi,
      ''
    )
    .replace(/\b\d+(?:\.\d+)?\s*(?:hrs?|hours?)(?:\s*\/\s*day)?\b/gi, '')
    .replace(/\bweeks?\s*\d+(?:\s*(?:-|–|—|to)\s*\d+)?\b/gi, '')
    .replace(/[:()[\]|•*-]+/g, ' ')
    .replace(/\b(?:same\s+base\s+schedule|plus|with|and|daily|study|hours?)\b/gi, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (stripped.length >= 2 && stripped.length <= 48) {
    return stripped;
  }

  if (/\bnight\b/i.test(segment)) return 'Night Study';
  if (/\bmorning\b/i.test(segment)) return 'Morning Study';
  if (/\bafternoon\b/i.test(segment)) return 'Afternoon Study';
  if (/\bevening\b/i.test(segment)) return 'Evening Study';
  return 'Study Block';
}

function parseTimeBlocksInSegment(
  segment: string,
  pageNumber: number,
  knownSubjects: string[],
  ruleSeedIdx: number
): CanonicalTimeBlockTemplate[] {
  const blocks: CanonicalTimeBlockTemplate[] = [];
  // Split on semicolons, commas, pluses, bullets, pipes when multiple time ranges appear on a line
  const pieces = segment
    .split(/\s*[;|•+]\s*|\s*,\s*(?=[a-zA-Z0-9].*\d{1,2}(?::\d{2})?\s*(?:am|pm)?\s*(?:-|–|—|to))/i)
    .map((s) => s.trim())
    .filter(Boolean);

  let prevEnd: number | undefined;
  let idx = 0;

  for (const piece of pieces) {
    // Also support a single piece containing two adjacent time phrases separated by spaces
    const rangeMatches = Array.from(
      piece.matchAll(
        /\b\d{1,2}(?::[0-5]\d)?\s*(?:am|pm)?\s*(?:-|–|—|to)\s*\d{1,2}(?::[0-5]\d)?\s*(?:am|pm)?\b/gi
      )
    );

    if (rangeMatches.length <= 1) {
      const parsed = parseTimeRangeString(piece, prevEnd);
      if (!parsed) continue;
      // Ignore whole-day declaration envelopes like "9:00 AM to 4:00 PM" only if labeled study hours window
      if (/^(?:total\s+)?(?:daily\s+)?study\s*hours?\s*[:\-–—]/i.test(piece)) continue;
      if (isBreakLabel(piece) || /\b(?:flexible|break|lunch|dinner|recess)\b/i.test(piece)) {
        continue;
      }

      const subject = extractSubjectLabelNearTime(piece, knownSubjects);
      blocks.push({
        id: makeRuleId('blk', ruleSeedIdx * 20 + idx, subject),
        label: subject,
        subject,
        startTime: parsed.startTime,
        endTime: parsed.endTime,
        endDayOffset: parsed.endDayOffset,
        durationMinutes: parsed.durationMinutes,
        sourcePage: pageNumber,
        sourceText: piece,
      });
      prevEnd =
        parsed.endDayOffset === 1
          ? 24 * 60
          : Number(parsed.endTime.slice(0, 2)) * 60 + Number(parsed.endTime.slice(3, 5));
      idx++;
    } else {
      for (const m of rangeMatches) {
        const subSliceStart = Math.max(0, (m.index ?? 0) - 36);
        const subSliceEnd = Math.min(piece.length, (m.index ?? 0) + m[0].length + 36);
        const localWindow = piece.slice(subSliceStart, subSliceEnd);
        const parsed = parseTimeRangeString(m[0], prevEnd);
        if (!parsed) continue;
        if (/\b(?:flexible|break|lunch|dinner|recess)\b/i.test(localWindow)) continue;

        const subject = extractSubjectLabelNearTime(localWindow, knownSubjects);
        blocks.push({
          id: makeRuleId('blk', ruleSeedIdx * 20 + idx, subject),
          label: subject,
          subject,
          startTime: parsed.startTime,
          endTime: parsed.endTime,
          endDayOffset: parsed.endDayOffset,
          durationMinutes: parsed.durationMinutes,
          sourcePage: pageNumber,
          sourceText: localWindow.trim(),
        });
        prevEnd =
          parsed.endDayOffset === 1
            ? 24 * 60
            : Number(parsed.endTime.slice(0, 2)) * 60 + Number(parsed.endTime.slice(3, 5));
        idx++;
      }
    }
  }

  return blocks;
}

export function extractGlobalRules(pages: ExtractedPdfPage[]): CanonicalGlobalRules {
  const fullText = pages.map((p) => p.text).join('\n');

  // Collect all subject column names detected across tables
  const subjectSet = new Set<string>();
  for (const page of pages) {
    for (const tbl of page.tables ?? []) {
      for (const sc of tbl.subjectColumns ?? []) {
        if (sc.subject.trim()) subjectSet.add(sc.subject.trim());
      }
    }
  }
  const knownSubjects = Array.from(subjectSet);

  let totalWeeks: number | null = null;
  let studyDaysPerWeek: number | null = null;
  let recoveryDaysPerWeek: number | null = null;
  let recoveryPolicy: CanonicalRecoveryPolicy = 'unspecified';
  let recoveryWeekday: number | null = null;
  let statedTotalStudyDays: number | null = null;
  let statedTotalRecoveryDays: number | null = null;
  let statedTotalHours: number | null = null;
  let statedTotalSessions: number | null = null;
  let studyWeekdays: number[] = [];
  let sundayPolicy: PdfSundayPolicy = 'unspecified';

  const weeklyRules: CanonicalWeeklyRule[] = [];
  const breaks: CanonicalBreakRule[] = [];
  const notes: string[] = [];
  const sourcePagesSet = new Set<number>();

  // Helper: extract stated metrics cleanly without hardcoding any fixture constants
  const totalWeeksMatch =
    /\b(\d{1,3})\s*-?\s*weeks?\b(?:\s*(?:total|plan|schedule|program|duration|curriculum))?|\b(?:total\s*weeks|duration)\s*[:\-–—]\s*(\d{1,3})\s*weeks?\b/i.exec(
      fullText
    );
  if (totalWeeksMatch) {
    const val = Number(totalWeeksMatch[1] ?? totalWeeksMatch[2]);
    if (val >= 1 && val <= 104) totalWeeks = val;
  }

  const ratioStudyRecMatch =
    /\b(\d)\s*(?:active\s+)?study\s+days?(?:\s*(?:\+|plus|and|,)\s*|\s+per\s+week\s*(?:and|,|\+)\s*)(\d)\s*(?:recovery|rest|off)\s+day/i.exec(
      fullText
    );
  if (ratioStudyRecMatch) {
    studyDaysPerWeek = Number(ratioStudyRecMatch[1]);
    recoveryDaysPerWeek = Number(ratioStudyRecMatch[2]);
  } else {
    const studyPerWeekMatch = /\b(\d)\s*study\s*days?\s*(?:\/|per)\s*week\b/i.exec(fullText);
    if (studyPerWeekMatch) studyDaysPerWeek = Number(studyPerWeekMatch[1]);
    const recPerWeekMatch = /\b(\d)\s*(?:recovery|rest)\s*days?\s*(?:\/|per)\s*week\b/i.exec(
      fullText
    );
    if (recPerWeekMatch) recoveryDaysPerWeek = Number(recPerWeekMatch[1]);
  }

  const totalStudyDaysMatch = /\b(\d{1,4})\s*(?:total\s+)?study\s+days\b/i.exec(fullText);
  if (totalStudyDaysMatch) {
    const v = Number(totalStudyDaysMatch[1].replace(/,/g, ''));
    if (v > 0) statedTotalStudyDays = v;
  }

  const totalRecoveryDaysMatch = /\b(\d{1,3})\s*(?:total\s+)?(?:recovery|rest)\s+days\b/i.exec(
    fullText
  );
  if (totalRecoveryDaysMatch) {
    const v = Number(totalRecoveryDaysMatch[1].replace(/,/g, ''));
    if (v > 0) statedTotalRecoveryDays = v;
  }

  const totalHoursMatch =
    /\b([\d,]{1,6}(?:\.\d+)?)\s*(?:total\s+)?(?:study\s+)?hours\b/i.exec(fullText) ??
    /\btotal\s*(?:study\s*)?hours\s*[:\-–—]\s*([\d,]{1,6}(?:\.\d+)?)\b/i.exec(fullText);
  if (totalHoursMatch) {
    const v = Number((totalHoursMatch[1] ?? '').replace(/,/g, ''));
    if (v > 0) statedTotalHours = v;
  }

  const totalSessionsMatch =
    /\b([\d,]{1,5})\s*(?:total\s+)?(?:study\s+)?sessions\b/i.exec(fullText) ??
    /\btotal\s*sessions\s*[:\-–—]\s*([\d,]{1,5})\b/i.exec(fullText);
  if (totalSessionsMatch) {
    const v = Number((totalSessionsMatch[1] ?? '').replace(/,/g, ''));
    if (v > 0) statedTotalSessions = v;
  }

  // Scan page by page for recovery policies, breaks, study weekdays, and week-range slot rules
  let activeWeekScope: { weekStart: number; weekEnd: number; dailyHours: number | null } | null =
    null;

  for (const page of pages) {
    const lines = (page.layoutText || page.text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];

      // 1. Study days rule
      const studyDaysLineMatch =
        /^(?:study\s*days|active\s*days|working\s*days|schedule\s*days)\s*[:\-–—]\s*(.+)$/i.exec(
          line
        );
      if (studyDaysLineMatch) {
        const parsedDays = parseWeekdaysList(studyDaysLineMatch[1]);
        if (parsedDays.length > 0) {
          studyWeekdays = parsedDays;
          sourcePagesSet.add(page.pageNumber);
        }
      }

      // 2. Recovery day / Sunday policy
      if (/\b(?:recovery|rest|off)\s*day\b/i.test(line) || /^sunday\s*[:\-–—|]/i.test(line)) {
        const mentionedDay = parseWeekdaysList(line)[0] ?? null;
        if (/\bevery\s+7th\s+(?:calendar\s+)?day\b|\bafter\s+(?:each\s+)?6\s+study\s+days\b/i.test(line)) {
          recoveryPolicy = 'every_7th_calendar_day';
          if (mentionedDay !== null && recoveryWeekday === null) recoveryWeekday = mentionedDay;
          sourcePagesSet.add(page.pageNumber);
        } else if (mentionedDay !== null) {
          recoveryPolicy = 'fixed_weekday';
          recoveryWeekday = mentionedDay;
          if (mentionedDay === 0) {
            sundayPolicy = /\boptional\b|\breview\b/i.test(line) ? 'optional_review' : 'rest';
          }
          sourcePagesSet.add(page.pageNumber);
        } else if (recoveryPolicy === 'unspecified' && /\b(?:optional|no\s+compulsory|rest|recovery)\b/i.test(line)) {
          recoveryPolicy = 'every_7th_calendar_day';
          sourcePagesSet.add(page.pageNumber);
        }
      }

      // 3. Break rule detection ("Flexible 2-hour break from 6:00 PM to 8:00 PM", "Lunch Break 12:00 PM - 1:00 PM")
      if (/\b(?:break|lunch|dinner|recess)\b/i.test(line) && !line.includes('| Week ')) {
        const breakRange = parseTimeRangeString(line);
        if (breakRange) {
          const isFlex = /\bflexible\b|\boptional\b|\bapprox\b/i.test(line);
          const already = breaks.some(
            (b) => b.startTime === breakRange.startTime && b.endTime === breakRange.endTime
          );
          if (!already) {
            const weekSpan = /\bweeks?\s*(\d{1,2})(?:\s*(?:-|–|—|to)\s*(\d{1,2}))?\b/i.exec(line);
            const titleMatch =
              /\b((?:flexible\s+)?(?:2-?hour\s+|1-?hour\s+)?(?:lunch|tea|coffee|dinner|evening|afternoon|study)?\s*break|lunch|dinner|recess)\b/i.exec(
                line
              );
            breaks.push({
              id: makeRuleId('gbrk', breaks.length, titleMatch?.[1] ?? 'Break'),
              title: titleMatch?.[1]?.trim() || 'Break',
              startTime: breakRange.startTime,
              endTime: breakRange.endTime,
              endDayOffset: breakRange.endDayOffset,
              durationMinutes: breakRange.durationMinutes,
              flexible: isFlex,
              weekdays: parseWeekdaysList(line),
              ...(weekSpan
                ? {
                    weekStart: Number(weekSpan[1]),
                    weekEnd: Number(weekSpan[2] ?? weekSpan[1]),
                  }
                : {}),
              sourcePage: page.pageNumber,
              sourceText: line,
              included: !isFlex,
            });
            sourcePagesSet.add(page.pageNumber);
          }
          continue;
        }
      }

      // 4. Week-specific or week-range study hours & session blocks
      // e.g. "Week 1 (8 hours/day): 9:00 AM–12:00 PM Mathematics; 1:00 PM–4:00 PM DSA; 4:00 PM–6:00 PM Software Engineering"
      // or "Weeks 3–26 (10 hours/day): ..."
      const weekRangeMatch =
        /\bweeks?\s*(\d{1,2})(?:\s*(?:-|–|—|to|through)\s*(\d{1,2}))?\b/i.exec(line);
      const dailyHoursMatch =
        /\b(\d{1,2}(?:\.\d+)?)\s*(?:hrs?|hours?)(?:\s*(?:\/|per)\s*day|\s+daily)?\b/i.exec(line);

      if (weekRangeMatch && (dailyHoursMatch || parseTimeRangeString(line) || /schedule|rule|progression|tier|phase/i.test(line))) {
        const wStart = Number(weekRangeMatch[1]);
        const wEnd = Number(weekRangeMatch[2] ?? weekRangeMatch[1]);
        const dHours = dailyHoursMatch ? Number(dailyHoursMatch[1]) : null;
        if (wStart >= 1 && wEnd >= wStart && wEnd <= 104) {
          sourcePagesSet.add(page.pageNumber);
          const inlineBlocks = parseTimeBlocksInSegment(
            line,
            page.pageNumber,
            knownSubjects,
            weeklyRules.length
          );
          let targetRule = weeklyRules.find(
            (r) => r.weekStart === wStart && r.weekEnd === wEnd
          );
          if (!targetRule) {
            targetRule = {
              weekStart: wStart,
              weekEnd: wEnd,
              dailyStudyHours: dHours,
              timeBlocks: [...inlineBlocks],
              sourcePage: page.pageNumber,
              sourceText: line,
            };
            weeklyRules.push(targetRule);
          } else {
            if (dHours !== null) targetRule.dailyStudyHours = dHours;
            for (const b of inlineBlocks) {
              if (!targetRule.timeBlocks.some((eb) => eb.startTime === b.startTime && eb.endTime === b.endTime)) {
                targetRule.timeBlocks.push(b);
              }
            }
          }
          activeWeekScope = { weekStart: wStart, weekEnd: wEnd, dailyHours: dHours };
          continue;
        }
      }

      // 5. Continuation sub-lines under an active Week-range rule heading
      // e.g. "- Mathematics: 9:00 AM - 12:00 PM"
      if (activeWeekScope) {
        if (/^(?:page\s+\d+|day\s+\d+|recovery|notes?|summary|roadmap)/i.test(line) || line.includes('|')) {
          activeWeekScope = null;
        } else {
          const subBlocks = parseTimeBlocksInSegment(
            line,
            page.pageNumber,
            knownSubjects,
            weeklyRules.length + li
          );
          if (subBlocks.length > 0) {
            const rule = weeklyRules.find(
              (r) => r.weekStart === activeWeekScope!.weekStart && r.weekEnd === activeWeekScope!.weekEnd
            );
            if (rule) {
              for (const b of subBlocks) {
                if (!rule.timeBlocks.some((eb) => eb.startTime === b.startTime && eb.endTime === b.endTime)) {
                  rule.timeBlocks.push(b);
                }
              }
            }
          }
        }
      }

      // 6. Standalone subject-window lines when no week range prefix was present on the line
      // e.g., "Mathematics: 9:00 AM – 12:00 PM (3 hrs)" or "Night Study: 9:00 PM – 12:00 AM"
      if (!activeWeekScope && !weekRangeMatch && !line.includes('|')) {
        const hasSubjectMention = knownSubjects.some((s) =>
          line.toLowerCase().includes(s.toLowerCase())
        );
        const hasSlotCue =
          hasSubjectMention ||
          /\b(?:morning|afternoon|evening|night\s*study|session\s*\d|block\s*\d)\b/i.test(line);

        if (hasSlotCue && parseTimeRangeString(line)) {
          const blocks = parseTimeBlocksInSegment(
            line,
            page.pageNumber,
            knownSubjects,
            weeklyRules.length + 50 + li
          );
          if (blocks.length > 0) {
            let globalRule = weeklyRules.find((r) => r.weekStart === 1 && r.weekEnd === (totalWeeks ?? 999));
            if (!globalRule) {
              globalRule = {
                weekStart: 1,
                weekEnd: totalWeeks ?? 999,
                dailyStudyHours: null,
                timeBlocks: [],
                sourcePage: page.pageNumber,
                sourceText: line,
              };
              weeklyRules.push(globalRule);
            }
            for (const b of blocks) {
              if (!globalRule.timeBlocks.some((eb) => eb.startTime === b.startTime && eb.endTime === b.endTime)) {
                globalRule.timeBlocks.push(b);
              }
            }
            sourcePagesSet.add(page.pageNumber);
          }
        }
      }
    }
  }

  // Sort weeklyRules cleanly by specificity (narrow ranges first, ascending weekStart)
  weeklyRules.sort((a, b) => {
    const spanA = a.weekEnd - a.weekStart;
    const spanB = b.weekEnd - b.weekStart;
    if (a.weekStart !== b.weekStart) return a.weekStart - b.weekStart;
    return spanA - spanB;
  });

  // Resolve incremental rules: if Week 2 declares only "+ Night Study (8 PM–9 PM)" alongside dailyStudyHours: 9
  // and Week 1 had base morning/afternoon/evening blocks totaling 8h, inherit missing base blocks!
  if (weeklyRules.length > 1) {
    const baseRule = weeklyRules.find((r) => r.weekStart === 1 && r.timeBlocks.length >= 2);
    if (baseRule) {
      for (const rule of weeklyRules) {
        if (rule === baseRule) continue;
        const sumRuleMinutes = rule.timeBlocks.reduce((s, b) => s + b.durationMinutes, 0);
        const expectedMin = rule.dailyStudyHours ? rule.dailyStudyHours * 60 : 0;
        const mentionsIncremental =
          /\b(?:plus|add|addition|same\s+base|extend|including)\b/i.test(rule.sourceText) ||
          (expectedMin > sumRuleMinutes && rule.timeBlocks.length < baseRule.timeBlocks.length);

        if (mentionsIncremental && rule.timeBlocks.length > 0) {
          for (const baseBlk of baseRule.timeBlocks) {
            const overlapsOrMatches = rule.timeBlocks.some(
              (rb) =>
                rb.subject?.toLowerCase() === baseBlk.subject?.toLowerCase() ||
                rb.startTime === baseBlk.startTime
            );
            if (!overlapsOrMatches) {
              rule.timeBlocks.push({ ...baseBlk });
            }
          }
          rule.timeBlocks.sort((a, b) => a.startTime.localeCompare(b.startTime));
        }
      }
    }
  }

  // Fill in default study weekdays if unspecified when studyDaysPerWeek === 6 or 5
  if (studyWeekdays.length === 0) {
    if (recoveryWeekday !== null && recoveryPolicy === 'fixed_weekday') {
      studyWeekdays = [1, 2, 3, 4, 5, 6, 0].filter((d) => d !== recoveryWeekday);
    } else if (studyDaysPerWeek === 6) {
      studyWeekdays = [1, 2, 3, 4, 5, 6];
    } else if (studyDaysPerWeek === 5) {
      studyWeekdays = [1, 2, 3, 4, 5];
    }
  }

  if (recoveryDaysPerWeek === 1 && recoveryPolicy === 'unspecified') {
    recoveryPolicy = recoveryWeekday !== null ? 'fixed_weekday' : 'every_7th_calendar_day';
  }

  if (notes.length === 0 && breaks.length > 0) {
    for (const brk of breaks) {
      notes.push(
        `${brk.flexible ? 'Flexible break' : 'Break'}: ${brk.title} (${brk.startTime}–${brk.endTime})`
      );
    }
  }

  return {
    totalWeeks,
    studyDaysPerWeek,
    recoveryDaysPerWeek,
    recoveryPolicy,
    recoveryWeekday,
    statedTotalStudyDays,
    statedTotalRecoveryDays,
    statedTotalHours,
    statedTotalSessions,
    studyWeekdays,
    sundayPolicy,
    subjectColumns: knownSubjects,
    weeklyRules,
    breaks,
    customDaysOff: [],
    sourcePages: Array.from(sourcePagesSet).sort((a, b) => a - b),
    notes,
  };
}

/**
 * Resolves the effective weekly rule (precedence: exact week range > broader global rule)
 * for a given 1-based weekIndex.
 */
export function resolveTimeBlocksForWeek(
  rules: CanonicalGlobalRules,
  weekIndex: number
): { dailyStudyHours: number | null; timeBlocks: CanonicalTimeBlockTemplate[] } {
  const matching = rules.weeklyRules.filter(
    (r) => weekIndex >= r.weekStart && weekIndex <= r.weekEnd && r.timeBlocks.length > 0
  );
  if (matching.length === 0) {
    return { dailyStudyHours: null, timeBlocks: [] };
  }
  // Prefer most specific rule (smallest span)
  matching.sort((a, b) => a.weekEnd - a.weekStart - (b.weekEnd - b.weekStart));
  const best = matching[0];
  return {
    dailyStudyHours: best.dailyStudyHours,
    timeBlocks: best.timeBlocks,
  };
}
