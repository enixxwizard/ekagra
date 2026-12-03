import type {
  ActivityColor,
  DayFlowState,
  PdfImportBatchRecord,
  QuickNote,
  ScheduleActivity,
  TaskItem,
} from '../../types/dayflow';
import type {
  CanonicalDocumentClassification,
  CanonicalScheduleDay,
  CanonicalScheduleDocument,
  CanonicalScheduleSession,
  CanonicalScheduleWeek,
  PdfDailyPlanItem,
  PdfRoadmapMilestoneItem,
  PdfWeeklyPlanItem,
  StructuredPdfPlan,
} from '../../types/pdfSchedule';
import { getActivityDurationMinutes, getLocalTimeZoneName } from '../dateTime';
import { computeImportFingerprint, WEEKDAY_FULL_NAMES } from '../pdfSchemaValidator';
import { CATEGORY_DEFAULT_COLORS } from '../colors';
import {
  recalculateCanonicalDocumentTotals,
  resolveCanonicalScheduleDates,
} from './dateRecurrenceResolver';
import { validateCanonicalDocument } from './validationEngine';

export interface DuplicateImportDetection {
  isDuplicate: boolean;
  matchType: 'exact_hash' | 'same_filename' | 'none';
  existingBatch: PdfImportBatchRecord | null;
  existingActivityCount: number;
  message: string;
}

export interface CanonicalImportDiff {
  addedCount: number;
  updatedCount: number;
  removedCount: number;
  unchangedCount: number;
  addedSamples: string[];
  changedSamples: string[];
  removedSamples: string[];
}

export type CanonicalImportMode = 'new' | 'copy' | 'replace_existing';

export interface CanonicalImportCommitPlan {
  batchRecord: PdfImportBatchRecord;
  activitiesToAdd: ScheduleActivity[];
  activityIdsToRemove: string[];
  notesToAdd: QuickNote[];
  noteIdsToRemove: string[];
  tasksToAdd: TaskItem[];
  fingerprintsToAdd: string[];
  mode: CanonicalImportMode;
}

function makeShortId(prefix: string, seed: string): string {
  const randomPart = Math.random().toString(36).slice(2, 8);
  const cleanSeed = seed.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 8) || 'item';
  return `${prefix}-${cleanSeed}-${Date.now().toString(36)}-${randomPart}`;
}

export function flattenIncludedSessions(doc: CanonicalScheduleDocument): CanonicalScheduleSession[] {
  const list: CanonicalScheduleSession[] = [];
  for (const w of doc.weeks) {
    for (const d of w.days) {
      if (d.dayType !== 'study') continue;
      for (const s of d.sessions) {
        if (s.included) list.push(s);
      }
    }
  }
  for (const s of doc.unassignedSessions) {
    if (s.included) list.push(s);
  }
  return list;
}

export function canonicalToStructuredPlan(doc: CanonicalScheduleDocument): StructuredPdfPlan {
  const dailyPlans: PdfDailyPlanItem[] = [];
  const weeklyPlans: PdfWeeklyPlanItem[] = [];
  const roadmapMilestones: PdfRoadmapMilestoneItem[] = [];

  if (doc.classification === 'recurring_timetable') {
    const w1 = doc.weeks[0];
    if (w1) {
      for (const day of w1.days) {
        if (day.weekday === null) continue;
        for (const s of day.sessions) {
          if (!s.startTime || !s.endTime) continue;
          weeklyPlans.push({
            id: s.sessionId,
            title: s.title,
            weekday: day.weekday,
            startTime: s.startTime,
            endTime: s.endTime,
            ...(s.endDayOffset ? { endDayOffset: 1 as const } : {}),
            recurrenceRule: {
              frequency: 'weekly',
              daysOfWeek: [day.weekday],
              endDate: doc.endDate,
            },
            startDate: doc.startDate,
            endDate: doc.endDate,
            category: s.category,
            priority: s.priority,
            sourcePage: s.sourcePage,
            provenance: s.provenance,
            notes: s.subtasks.length > 0 ? s.subtasks.join(' · ') : s.fullDescription,
            included: s.included,
            optional: s.optional,
          });
        }
      }
    }
  } else if (doc.classification === 'structured_roadmap') {
    doc.globalRules.notes.forEach((line, idx) => {
      const parts = line.split(/[:\-–—]/);
      const phaseLabel = parts[0]?.trim() || `Milestone ${idx + 1}`;
      const title = parts.slice(1).join(':').trim() || line;
      roadmapMilestones.push({
        id: `rm-${idx}-${doc.documentHash.slice(0, 6)}`,
        phaseLabel,
        title,
        targetMonth: null,
        targetYear: null,
        targetDate: null,
        category: 'Study',
        sourcePage: 1,
        provenance: 'explicit',
        included: true,
      });
    });
  } else {
    for (const s of flattenIncludedSessions(doc)) {
      if (!s.startTime || !s.endTime) continue;
      dailyPlans.push({
        id: s.sessionId,
        title: s.title,
        date: s.calendarDate,
        dateProvenance: doc.dateConfirmedByUser ? 'explicit' : 'suggested',
        startTime: s.startTime,
        endTime: s.endTime,
        ...(s.endDayOffset ? { endDayOffset: 1 as const } : {}),
        timeProvenance: s.provenance,
        category: s.category,
        priority: s.priority,
        sourcePage: s.sourcePage,
        notes: [s.fullDescription, s.subtasks.length > 0 ? `Subtasks: ${s.subtasks.join('; ')}` : '']
          .filter(Boolean)
          .join(' · '),
        included: s.included,
        optional: s.optional,
      });
    }
  }

  return {
    fileName: doc.fileName,
    documentHash: doc.documentHash,
    documentType:
      doc.classification === 'recurring_timetable'
        ? 'weekly'
        : doc.classification === 'structured_roadmap'
        ? 'roadmap'
        : doc.weeks.length > 1
        ? 'mixed'
        : 'daily',
    analysisSource: doc.analysisSource,
    dailyPlans,
    weeklyPlans,
    monthlyGoals: [],
    roadmapMilestones,
    deadlines: [],
    breakPeriods: doc.globalRules.breaks.map((b) => ({
      id: b.id,
      title: b.title,
      weekdays: b.weekdays,
      date: null,
      startTime: b.startTime,
      endTime: b.endTime,
      ...(b.endDayOffset ? { endDayOffset: 1 as const } : {}),
      isOptionalUnavailable: true as const,
      sourcePage: b.sourcePage,
      provenance: 'explicit' as const,
      included: b.included,
    })),
    quotations: [],
    warnings: doc.issues.map((iss) => ({
      id: iss.id,
      severity: iss.severity,
      section: 'general' as const,
      message: iss.message,
      sourcePage: iss.sourcePage,
    })),
    metadata: {
      suggestedStartDate: doc.startDate,
      suggestedEndDate: doc.endDate,
      dateRangeProvenance: doc.dateRangeProvenance,
      dateRangeLabel: doc.startDate && doc.endDate ? `${doc.startDate} to ${doc.endDate}` : null,
      studyWeekdays: doc.globalRules.studyWeekdays,
      sundayPolicy: doc.globalRules.sundayPolicy,
      declaredStudyWindow: null,
      missingInformation: doc.issues.filter((i) => i.code === 'MISSING_START_DATE').map((i) => i.message),
      clarificationReasons: [],
      validationStatus:
        doc.classification === 'unsupported_document'
          ? 'study_resource'
          : doc.classification === 'structured_roadmap'
          ? 'roadmap_detected'
          : doc.validationState === 'needs_review'
          ? 'clarification_required'
          : 'valid_schedule',
      validationMessage: doc.classificationLabel,
      isStudyResourceOnly: doc.classification === 'unsupported_document',
    },
    canonical: doc,
  };
}

export function detectDuplicatePdfImport(
  doc: CanonicalScheduleDocument,
  state: DayFlowState
): DuplicateImportDetection {
  const batches = state.importBatches ?? [];
  const activeActivityIds = new Set(state.activities.map((a) => a.id));
  const activeNoteIds = new Set(state.notes.map((n) => n.id));

  const exactHashBatch = batches.find(
    (b) =>
      b.documentHash === doc.documentHash &&
      (b.activityIds.some((id) => activeActivityIds.has(id)) ||
        b.noteIds.some((id) => activeNoteIds.has(id)))
  );
  if (exactHashBatch) {
    const count = exactHashBatch.activityIds.filter((id) => activeActivityIds.has(id)).length;
    return {
      isDuplicate: true,
      matchType: 'exact_hash',
      existingBatch: exactHashBatch,
      existingActivityCount: count,
      message: `This exact PDF ("${exactHashBatch.fileName}") was already imported on ${exactHashBatch.importedAt.slice(
        0,
        10
      )} (${count} scheduled block${count === 1 ? '' : 's'}).`,
    };
  }

  const normalizedName = doc.fileName.trim().toLowerCase();
  const sameNameBatch = batches.find(
    (b) =>
      b.fileName.trim().toLowerCase() === normalizedName &&
      (b.activityIds.some((id) => activeActivityIds.has(id)) ||
        b.noteIds.some((id) => activeNoteIds.has(id)))
  );
  if (sameNameBatch) {
    const count = sameNameBatch.activityIds.filter((id) => activeActivityIds.has(id)).length;
    return {
      isDuplicate: true,
      matchType: 'same_filename',
      existingBatch: sameNameBatch,
      existingActivityCount: count,
      message: `A schedule named "${sameNameBatch.fileName}" already has ${count} active session(s) on your calendar.`,
    };
  }

  // Legacy source tag check for schedules imported before importBatches existed
  const legacyMatched = state.activities.filter((a) =>
    (a.description ?? '').toLowerCase().includes(`source: ${normalizedName}`)
  );
  if (legacyMatched.length > 0) {
    return {
      isDuplicate: true,
      matchType: 'same_filename',
      existingBatch: null,
      existingActivityCount: legacyMatched.length,
      message: `Found ${legacyMatched.length} existing calendar session(s) tagged from "${doc.fileName}".`,
    };
  }

  return {
    isDuplicate: false,
    matchType: 'none',
    existingBatch: null,
    existingActivityCount: 0,
    message: '',
  };
}

export function computeImportDiff(
  doc: CanonicalScheduleDocument,
  existingActivities: ScheduleActivity[],
  existingBatch: PdfImportBatchRecord | null
): CanonicalImportDiff {
  const priorSet = existingBatch
    ? existingActivities.filter((a) => existingBatch.activityIds.includes(a.id))
    : existingActivities.filter((a) =>
        (a.description ?? '').toLowerCase().includes(`source: ${doc.fileName.trim().toLowerCase()}`)
      );

  const priorByKey = new Map<string, ScheduleActivity>();
  for (const act of priorSet) {
    priorByKey.set(`${act.date}::${act.startTime}::${act.endTime}`, act);
  }

  const incoming = flattenIncludedSessions(doc);
  const matchedPriorIds = new Set<string>();
  const addedSamples: string[] = [];
  const changedSamples: string[] = [];
  const removedSamples: string[] = [];

  let addedCount = 0;
  let updatedCount = 0;
  let unchangedCount = 0;

  for (const s of incoming) {
    if (!s.calendarDate || !s.startTime || !s.endTime) continue;
    const key = `${s.calendarDate}::${s.startTime}::${s.endTime}`;
    const match = priorByKey.get(key);
    if (!match) {
      addedCount += 1;
      if (addedSamples.length < 5) addedSamples.push(`${s.calendarDate} · ${s.title}`);
    } else {
      matchedPriorIds.add(match.id);
      if (match.title.trim().toLowerCase() !== s.title.trim().toLowerCase()) {
        updatedCount += 1;
        if (changedSamples.length < 5) {
          changedSamples.push(`${s.calendarDate}: "${match.title}" -> "${s.title}"`);
        }
      } else {
        unchangedCount += 1;
      }
    }
  }

  let removedCount = 0;
  for (const act of priorSet) {
    if (!matchedPriorIds.has(act.id)) {
      removedCount += 1;
      if (removedSamples.length < 5) removedSamples.push(`${act.date} · ${act.title}`);
    }
  }

  return {
    addedCount,
    updatedCount,
    removedCount,
    unchangedCount,
    addedSamples,
    changedSamples,
    removedSamples,
  };
}

export function buildImportCommitPayload(
  doc: CanonicalScheduleDocument,
  options: {
    mode: CanonicalImportMode;
    existingBatch?: PdfImportBatchRecord | null;
    existingActivities?: ScheduleActivity[];
  }
): CanonicalImportCommitPlan {
  const now = new Date().toISOString();
  const tzName = getLocalTimeZoneName();
  const batchId = makeShortId('batch', doc.fileName);

  const activityIdsToRemove: string[] = [];
  const noteIdsToRemove: string[] = [];

  if (options.mode === 'replace_existing') {
    if (options.existingBatch) {
      activityIdsToRemove.push(...options.existingBatch.activityIds);
      noteIdsToRemove.push(...options.existingBatch.noteIds);
    } else if (options.existingActivities) {
      const normalizedFile = doc.fileName.trim().toLowerCase();
      for (const act of options.existingActivities) {
        if ((act.description ?? '').toLowerCase().includes(`source: ${normalizedFile}`)) {
          activityIdsToRemove.push(act.id);
        }
      }
    }
  }

  const activitiesToAdd: ScheduleActivity[] = [];
  const notesToAdd: QuickNote[] = [];
  const tasksToAdd: TaskItem[] = [];
  const fingerprintsToAdd: string[] = [];

  if (doc.classification === 'structured_roadmap') {
    const roadmapTitle =
      options.mode === 'copy'
        ? `${doc.fileName.replace(/\.pdf$/i, '')} — Roadmap (Copy)`
        : `${doc.fileName.replace(/\.pdf$/i, '')} — Roadmap Milestones`;
    const noteId = makeShortId('note', roadmapTitle);
    const contentLines = [
      `Source: ${doc.fileName}`,
      '',
      ...doc.globalRules.notes.map((line) => (line.startsWith('•') ? line : `• ${line}`)),
    ];
    notesToAdd.push({
      id: noteId,
      title: roadmapTitle,
      content: contentLines.join('\n'),
      category: 'Study',
      linkedTaskId: null,
      linkedActivityId: null,
      linkedFocusSessionId: null,
      sourceQuotationId: null,
      createdAt: now,
      updatedAt: now,
    });
    fingerprintsToAdd.push(computeImportFingerprint(doc.fileName, roadmapTitle, null, 'roadmap'));
  } else {
    const sessions = flattenIncludedSessions(doc);
    for (const s of sessions) {
      if (!s.calendarDate || !s.startTime || !s.endTime || s.durationMinutes <= 0) continue;

      const color: ActivityColor = CATEGORY_DEFAULT_COLORS[s.category] ?? 'sky';
      const descParts = [
        s.fullDescription && s.fullDescription !== s.title ? s.fullDescription : null,
        s.subtasks.length > 0 ? `Subtasks: ${s.subtasks.join(' | ')}` : null,
        `Week ${s.weekIndex ?? 1}, Day ${s.studyDayIndex ?? s.relativeDayIndex ?? 1}`,
        `Source: ${doc.fileName} (p. ${s.sourcePage})`,
        `Batch: ${batchId}`,
        `TZ: ${tzName}`,
      ].filter(Boolean);

      const actId = makeShortId('act', `${s.weekIndex ?? 1}-${s.studyDayIndex ?? 1}-${s.subject}`);
      activitiesToAdd.push({
        id: actId,
        title: options.mode === 'copy' ? `${s.title} (Copy)` : s.title,
        description: descParts.join(' · '),
        date: s.calendarDate,
        startTime: s.startTime,
        endTime: s.endTime,
        ...(s.endDayOffset === 1 ? { endDayOffset: 1 as const } : {}),
        category: s.category,
        color,
        priority: s.priority,
        status: 'pending',
        linkedTaskId: null,
        recurrence: { frequency: 'none', endDate: null },
        excludedDates: [],
        occurrenceOverrides: {},
        ...(s.optional ? { isOptional: true } : {}),
        importBatchId: batchId,
        createdAt: now,
        updatedAt: now,
      });

      fingerprintsToAdd.push(
        computeImportFingerprint(doc.fileName, s.title, s.calendarDate, s.startTime)
      );
    }
  }

  const batchRecord: PdfImportBatchRecord = {
    id: batchId,
    fileName: doc.fileName,
    documentHash: doc.documentHash,
    scheduleType: doc.classificationLabel || doc.classification,
    importedAt: now,
    startDate: doc.startDate,
    endDate: doc.endDate,
    sessionsCount: activitiesToAdd.length,
    weeksCount: doc.weeks.length,
    totalHours: doc.totalHours,
    activityIds: activitiesToAdd.map((a) => a.id),
    taskIds: tasksToAdd.map((t) => t.id),
    noteIds: notesToAdd.map((n) => n.id),
    fingerprints: fingerprintsToAdd,
    mode: options.mode === 'replace_existing' ? 'replace' : options.mode,
  };

  return {
    batchRecord,
    activitiesToAdd,
    activityIdsToRemove,
    notesToAdd,
    noteIdsToRemove,
    tasksToAdd,
    fingerprintsToAdd,
    mode: options.mode,
  };
}

export function mergeGeminiPlanIntoCanonical(
  baseDoc: CanonicalScheduleDocument,
  geminiPlan: StructuredPdfPlan,
  existingActivities: ScheduleActivity[],
  options?: {
    partialCoverageWarning?: string | null;
  }
): CanonicalScheduleDocument {
  // If Gemini explicitly classifies the document as non-schedule study notes/material, preserve/mark unsupported
  if (geminiPlan.metadata?.isStudyResourceOnly) {
    return {
      ...baseDoc,
      classification: 'unsupported_document',
      classificationLabel: 'Study Notes / Non-Schedule Document (Verified by Gemini AI)',
      classificationReasons: [
        geminiPlan.metadata.validationMessage ||
          'Gemini AI verified this PDF is educational study material or non-schedule content.',
      ],
      analysisSource: geminiPlan.analysisSource,
      weeks: [],
      unassignedSessions: [],
      totalStudyDays: 0,
      totalRecoveryDays: 0,
      totalSessions: 0,
      totalHours: 0,
      validationState: 'invalid',
      canConfirmImport: false,
    };
  }

  const nextGlobalNotes = [...baseDoc.globalRules.notes];
  for (const rm of geminiPlan.roadmapMilestones ?? []) {
    const line = `${rm.phaseLabel}: ${rm.title}`.trim();
    if (line && !nextGlobalNotes.includes(line)) nextGlobalNotes.push(line);
  }

  // Roadmap-only response from Gemini
  if (
    geminiPlan.documentType === 'roadmap' &&
    geminiPlan.dailyPlans.length === 0 &&
    geminiPlan.weeklyPlans.length === 0
  ) {
    const roadmapDoc: CanonicalScheduleDocument = {
      ...baseDoc,
      classification: 'structured_roadmap',
      classificationLabel: 'Type D · Structured Roadmap (Gemini AI)',
      classificationReasons: [
        'Gemini AI extracted phase/milestone structure without inventing fake daily clock times.',
      ],
      analysisSource: geminiPlan.analysisSource,
      globalRules: {
        ...baseDoc.globalRules,
        notes: nextGlobalNotes,
      },
      weeks: [],
      unassignedSessions: [],
      totalStudyDays: 0,
      totalRecoveryDays: 0,
      totalSessions: 0,
      totalHours: 0,
    };
    return validateCanonicalDocument(roadmapDoc, existingActivities);
  }

  const nextDoc: CanonicalScheduleDocument = {
    ...baseDoc,
    analysisSource: geminiPlan.analysisSource,
    startDate: baseDoc.startDate ?? geminiPlan.metadata?.suggestedStartDate ?? null,
    endDate: baseDoc.endDate ?? geminiPlan.metadata?.suggestedEndDate ?? null,
    globalRules: {
      ...baseDoc.globalRules,
      notes: nextGlobalNotes,
    },
  };

  if (geminiPlan.dailyPlans.length > 0) {
    const dayGroups = new Map<string, CanonicalScheduleSession[]>();
    const unassigned: CanonicalScheduleSession[] = [];

    geminiPlan.dailyPlans.forEach((dp, idx) => {
      const endDayOffset: 0 | 1 =
        dp.endDayOffset === 1 || (dp.startTime >= '18:00' && dp.endTime <= dp.startTime) ? 1 : 0;
      const durationMinutes = getActivityDurationMinutes(dp.startTime, dp.endTime, endDayOffset);
      if (durationMinutes <= 0) return;

      const wd = dp.date ? new Date(`${dp.date}T00:00:00Z`).getUTCDay() : null;
      const session: CanonicalScheduleSession = {
        sessionId: `gem-d-${idx + 1}-${dp.id}`,
        weekIndex: 1,
        relativeDayIndex: null,
        studyDayIndex: null,
        calendarDayIndex: null,
        calendarDate: dp.date ?? null,
        weekday: wd,
        subject: dp.title.split(':')[0]?.trim() || dp.category,
        title: dp.title,
        topic: dp.title,
        fullDescription: dp.notes || dp.title,
        subtasks: [],
        startTime: dp.startTime,
        endTime: dp.endTime,
        endDayOffset,
        durationMinutes,
        category: dp.category,
        priority: dp.priority,
        optional: Boolean(dp.optional),
        included: dp.included !== false,
        sourcePage: dp.sourcePage || 1,
        sourceText: `${dp.title} (${dp.startTime}-${dp.endTime})`,
        confidence: 0.9,
        userEdited: false,
        provenance: dp.timeProvenance ?? 'explicit',
      };

      if (dp.date) {
        const list = dayGroups.get(dp.date) ?? [];
        list.push(session);
        dayGroups.set(dp.date, list);
      } else {
        unassigned.push(session);
      }
    });

    if (dayGroups.size > 0) {
      const sortedDates = Array.from(dayGroups.keys()).sort();
      const days: CanonicalScheduleDay[] = sortedDates.map((iso, idx) => {
        const sessions = (dayGroups.get(iso) ?? []).map((s) => ({
          ...s,
          relativeDayIndex: idx + 1,
          studyDayIndex: idx + 1,
          calendarDayIndex: idx + 1,
        }));
        const wd = new Date(`${iso}T00:00:00Z`).getUTCDay();
        return {
          dayKey: `gem-${iso}`,
          weekIndex: 1,
          relativeDayIndex: idx + 1,
          studyDayIndex: idx + 1,
          calendarDayIndex: idx + 1,
          calendarDate: iso,
          weekday: wd,
          dayType: 'study',
          label: `${iso} (${WEEKDAY_FULL_NAMES[wd]})`,
          sessions,
          breaks: nextDoc.globalRules.breaks,
          totalStudyMinutes: sessions
            .filter((s) => s.included)
            .reduce((sum, s) => sum + s.durationMinutes, 0),
          expectedDailyMinutes: null,
          sourcePage: sessions[0]?.sourcePage ?? 1,
        };
      });

      const week: CanonicalScheduleWeek = {
        weekIndex: 1,
        label: 'Gemini Extracted Sessions',
        days,
        studyDaysCount: days.length,
        recoveryDaysCount: 0,
        sessionsCount: days.reduce((sum, d) => sum + d.sessions.length, 0),
        totalStudyMinutes: days.reduce((sum, d) => sum + d.totalStudyMinutes, 0),
        expectedWeeklyMinutes: null,
      };

      nextDoc.classification =
        baseDoc.classification === 'scanned_or_handwritten'
          ? 'explicit_dated'
          : baseDoc.classification;
      nextDoc.classificationLabel = `Schedule Verified via ${
        geminiPlan.analysisSource === 'gemini-multimodal' ? 'Gemini Multimodal' : 'Gemini AI'
      }`;
      nextDoc.startDate = nextDoc.startDate ?? sortedDates[0];
      nextDoc.endDate = nextDoc.endDate ?? sortedDates[sortedDates.length - 1];
      nextDoc.dateConfirmedByUser = true;
      nextDoc.weeks = [week];
      nextDoc.unassignedSessions = unassigned;
    }
  } else if (geminiPlan.weeklyPlans.length > 0) {
    const byWd = new Map<number, CanonicalScheduleSession[]>();
    geminiPlan.weeklyPlans.forEach((wp, idx) => {
      const endDayOffset: 0 | 1 =
        wp.endDayOffset === 1 || (wp.startTime >= '18:00' && wp.endTime <= wp.startTime) ? 1 : 0;
      const durationMinutes = getActivityDurationMinutes(wp.startTime, wp.endTime, endDayOffset);
      if (durationMinutes <= 0) return;
      const list = byWd.get(wp.weekday) ?? [];
      list.push({
        sessionId: `gem-w-${wp.weekday}-${idx + 1}`,
        weekIndex: 1,
        relativeDayIndex: null,
        studyDayIndex: null,
        calendarDayIndex: null,
        calendarDate: null,
        weekday: wp.weekday,
        subject: wp.title.split(':')[0]?.trim() || wp.category,
        title: wp.title,
        topic: wp.title,
        fullDescription: wp.notes || wp.title,
        subtasks: [],
        startTime: wp.startTime,
        endTime: wp.endTime,
        endDayOffset,
        durationMinutes,
        category: wp.category,
        priority: wp.priority,
        optional: Boolean(wp.optional),
        included: wp.included !== false,
        sourcePage: wp.sourcePage || 1,
        sourceText: `${WEEKDAY_FULL_NAMES[wp.weekday]} | ${wp.title}`,
        confidence: 0.9,
        userEdited: false,
        provenance: wp.provenance ?? 'explicit',
      });
      byWd.set(wp.weekday, list);
    });

    if (byWd.size > 0) {
      const days: CanonicalScheduleDay[] = [1, 2, 3, 4, 5, 6, 0]
        .filter((wd) => byWd.has(wd))
        .map((wd, idx) => {
          const sessions = byWd.get(wd) ?? [];
          return {
            dayKey: `gem-wd-${wd}`,
            weekIndex: 1,
            relativeDayIndex: idx + 1,
            studyDayIndex: idx + 1,
            calendarDayIndex: idx + 1,
            calendarDate: null,
            weekday: wd,
            dayType: 'study',
            label: WEEKDAY_FULL_NAMES[wd],
            sessions,
            breaks: nextDoc.globalRules.breaks,
            totalStudyMinutes: sessions
              .filter((s) => s.included)
              .reduce((sum, s) => sum + s.durationMinutes, 0),
            expectedDailyMinutes: null,
            sourcePage: sessions[0]?.sourcePage ?? 1,
          };
        });

      nextDoc.classification =
        baseDoc.classification === 'scanned_or_handwritten'
          ? 'recurring_timetable'
          : baseDoc.classification;
      nextDoc.classificationLabel = `Timetable Verified via ${
        geminiPlan.analysisSource === 'gemini-multimodal' ? 'Gemini Multimodal' : 'Gemini AI'
      }`;
      nextDoc.weeks = [
        {
          weekIndex: 1,
          label: 'Gemini Weekly Timetable',
          days,
          studyDaysCount: days.length,
          recoveryDaysCount: 0,
          sessionsCount: days.reduce((sum, d) => sum + d.sessions.length, 0),
          totalStudyMinutes: days.reduce((sum, d) => sum + d.totalStudyMinutes, 0),
          expectedWeeklyMinutes: null,
        },
      ];
    }
  }

  const recalculated = recalculateCanonicalDocumentTotals(nextDoc);
  const resolved = recalculated.startDate ? resolveCanonicalScheduleDates(recalculated) : recalculated;
  const validated = validateCanonicalDocument(resolved, existingActivities);

  if (options?.partialCoverageWarning) {
    validated.issues = [
      {
        id: 'gemini-partial-coverage',
        severity: 'warning',
        code: 'PARTIAL_AI_COVERAGE',
        message: options.partialCoverageWarning,
      },
      ...validated.issues,
    ];
    if (validated.validationState === 'valid') {
      validated.validationState = 'needs_review';
    }
  }

  return validated;
}
