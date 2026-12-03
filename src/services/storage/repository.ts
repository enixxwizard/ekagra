import {
  ActiveTimerState,
  ActivityCategory,
  AppSettings,
  DayFlowState,
  FocusSession,
  HabitItem,
  PdfImportBatchRecord,
  QuickNote,
  ScheduleActivity,
  StudyQuotation,
  TaskItem,
} from '../../types/dayflow';
import { generateId, getTodayISO, shiftDateISO } from '../../utils/dateTime';
import { normalizeThemeMode } from '../../utils/theme';
import type { LibraryResource } from '../../types/library';
import {
  idbGet,
  idbGetAll,
  idbPut,
  idbReplaceStore,
  idbSaveWorkspaceBundle,
  STORE_NAMES,
} from './indexedDb';
import { preferencesStore } from './preferencesStore';
import { publishSyncEvent } from './syncChannel';
import type {
  BackupBundleV2,
  EkuConversationRecord,
  HabitLogRecord,
  ReminderStoreRecord,
  SavedResearchRecord,
  WorkspaceMetaRecord,
} from './types';

export const STORAGE_KEY = 'dayflow_app_state_v1';
export const CURRENT_SCHEMA_VERSION = 1;

export const DEFAULT_SETTINGS: AppSettings = {
  userName: 'Alex',
  theme: 'paper',
  timeFormat: '12h',
  weekStart: 'monday',
  defaultFocusMinutes: 25,
  shortBreakMinutes: 5,
  longBreakMinutes: 15,
  soundAlerts: true,
  notificationsEnabled: false,
  reminderLeadMinutes: 10,
  dailyCapacityHours: 8,
  preferredMusicUrl: null,
  autoSyncPdfSchedule: false,
  preferredResourceLanguage: null,
  ekuMuted: false,
};

export const DEFAULT_ACTIVE_TIMER: ActiveTimerState = {
  mode: 'focus',
  status: 'idle',
  durationSeconds: 25 * 60,
  startedAtMs: null,
  elapsedBeforePauseMs: 0,
  linkedActivityId: null,
};

export interface IDataRepository {
  load(): { state: DayFlowState; recoveredFromCorruption: boolean };
  save(state: DayFlowState): void;
  exportJSON(state: DayFlowState): string;
  parseAndValidateImport(rawJson: string): DayFlowState;
  clear(): DayFlowState;
}

export function createEmptyState(settingsOverride?: Partial<AppSettings>): DayFlowState {
  const settings = { ...DEFAULT_SETTINGS, ...settingsOverride };
  return {
    version: CURRENT_SCHEMA_VERSION,
    tasks: [],
    activities: [],
    focusSessions: [],
    activeTimer: {
      ...DEFAULT_ACTIVE_TIMER,
      durationSeconds: settings.defaultFocusMinutes * 60,
    },
    habits: [],
    habitLogs: {},
    notes: [],
    quotations: [],
    importedFingerprints: [],
    importBatches: [],
    settings,
  };
}

export function createSeedState(): DayFlowState {
  const today = getTodayISO();
  const yesterday = shiftDateISO(today, -1);
  const twoDaysAgo = shiftDateISO(today, -2);
  const threeDaysAgo = shiftDateISO(today, -3);
  const fourDaysAgo = shiftDateISO(today, -4);
  const fiveDaysAgo = shiftDateISO(today, -5);
  const sixDaysAgo = shiftDateISO(today, -6);
  const tomorrow = shiftDateISO(today, 1);
  const nextWeek = shiftDateISO(today, 4);
  const nowISO = new Date().toISOString();

  const codingId = generateId();
  const jecaId = generateId();
  const englishId = generateId();
  const exerciseId = generateId();
  const morningId = generateId();
  const readingId = generateId();

  const activities: ScheduleActivity[] = [
    {
      id: morningId,
      title: 'Morning routine',
      description: 'Hydration, light stretching, and reviewing the daily plan.',
      date: sixDaysAgo,
      startTime: '07:00',
      endTime: '07:45',
      category: 'Personal',
      color: 'amber',
      priority: 'medium',
      status: 'pending',
      linkedTaskId: null,
      recurrence: { frequency: 'daily', endDate: null },
      excludedDates: [],
      occurrenceOverrides: {
        [yesterday]: { status: 'completed' },
        [twoDaysAgo]: { status: 'completed' },
      },
      createdAt: nowISO,
      updatedAt: nowISO,
    },
    {
      id: codingId,
      title: 'Coding practice',
      description: 'Data structures, algorithms, and TypeScript component architecture.',
      date: sixDaysAgo,
      startTime: '09:00',
      endTime: '10:30',
      category: 'Work',
      color: 'indigo',
      priority: 'high',
      status: 'pending',
      linkedTaskId: null,
      recurrence: { frequency: 'weekdays', endDate: null },
      excludedDates: [],
      occurrenceOverrides: {
        [yesterday]: { status: 'completed' },
        [twoDaysAgo]: { status: 'completed' },
      },
      createdAt: nowISO,
      updatedAt: nowISO,
    },
    {
      id: jecaId,
      title: 'JECA preparation',
      description: 'Focused problem solving on C, OS concepts, and quantitative aptitude.',
      date: sixDaysAgo,
      startTime: '11:00',
      endTime: '13:00',
      category: 'Study',
      color: 'sky',
      priority: 'high',
      status: 'pending',
      linkedTaskId: null,
      recurrence: { frequency: 'weekdays', endDate: null },
      excludedDates: [],
      occurrenceOverrides: {
        [yesterday]: { status: 'completed' },
      },
      createdAt: nowISO,
      updatedAt: nowISO,
    },
    {
      id: englishId,
      title: 'English speaking',
      description: 'Structured conversation drills, clarity practice, and vocabulary notes.',
      date: sixDaysAgo,
      startTime: '15:00',
      endTime: '16:00',
      category: 'Study',
      color: 'violet',
      priority: 'medium',
      status: 'pending',
      linkedTaskId: null,
      recurrence: { frequency: 'daily', endDate: null },
      excludedDates: [],
      occurrenceOverrides: {
        [yesterday]: { status: 'completed' },
      },
      createdAt: nowISO,
      updatedAt: nowISO,
    },
    {
      id: exerciseId,
      title: 'Exercise',
      description: 'Strength & mobility session followed by a 20-minute cooldown walk.',
      date: sixDaysAgo,
      startTime: '18:00',
      endTime: '19:00',
      category: 'Health',
      color: 'emerald',
      priority: 'high',
      status: 'pending',
      linkedTaskId: null,
      recurrence: { frequency: 'daily', endDate: null },
      excludedDates: [],
      occurrenceOverrides: {
        [yesterday]: { status: 'completed' },
        [twoDaysAgo]: { status: 'completed' },
      },
      createdAt: nowISO,
      updatedAt: nowISO,
    },
    {
      id: readingId,
      title: 'Reading',
      description: 'Uninterrupted technical or non-fiction reading before winding down.',
      date: sixDaysAgo,
      startTime: '21:00',
      endTime: '22:00',
      category: 'Personal',
      color: 'slate',
      priority: 'low',
      status: 'pending',
      linkedTaskId: null,
      recurrence: { frequency: 'daily', endDate: null },
      excludedDates: [],
      occurrenceOverrides: {
        [twoDaysAgo]: { status: 'completed' },
      },
      createdAt: nowISO,
      updatedAt: nowISO,
    },
  ];

  const tasks: TaskItem[] = [
    {
      id: generateId(),
      title: 'Solve 15 dynamic programming problems',
      description: 'Focus on memoization patterns and state transitions.',
      priority: 'high',
      dueDate: today,
      category: 'Study',
      completed: false,
      completedAt: null,
      estimatedMinutes: 60,
      scheduledActivityId: codingId,
      createdAt: nowISO,
      updatedAt: nowISO,
    },
    {
      id: generateId(),
      title: 'Review OS virtual memory & paging notes',
      description: 'Summarize page replacement algorithms and solve mock questions.',
      priority: 'high',
      dueDate: today,
      category: 'Study',
      completed: false,
      completedAt: null,
      estimatedMinutes: 45,
      scheduledActivityId: null,
      createdAt: nowISO,
      updatedAt: nowISO,
    },
    {
      id: generateId(),
      title: 'Refactor portfolio project API client',
      description: 'Extract storage interface and add strict TypeScript response guards.',
      priority: 'medium',
      dueDate: tomorrow,
      category: 'Work',
      completed: false,
      completedAt: null,
      estimatedMinutes: 60,
      scheduledActivityId: null,
      createdAt: nowISO,
      updatedAt: nowISO,
    },
    {
      id: generateId(),
      title: 'Take full-length JECA practice paper',
      description: 'Timed 2-hour simulation under exam conditions.',
      priority: 'high',
      dueDate: nextWeek,
      category: 'Study',
      completed: false,
      completedAt: null,
      estimatedMinutes: 120,
      scheduledActivityId: null,
      createdAt: nowISO,
      updatedAt: nowISO,
    },
    {
      id: generateId(),
      title: 'Organize weekly desk & backup study notes',
      description: 'Export JSON backup and archive completed weekly checklists.',
      priority: 'low',
      dueDate: today,
      category: 'Admin',
      completed: true,
      completedAt: nowISO,
      estimatedMinutes: 20,
      scheduledActivityId: null,
      createdAt: yesterday,
      updatedAt: nowISO,
    },
  ];

  const habit1 = generateId();
  const habit2 = generateId();
  const habit3 = generateId();
  const habit4 = generateId();

  const habits: HabitItem[] = [
    {
      id: habit1,
      title: 'Morning planning & hydration',
      description: 'Review day blocks before 8 AM with a full glass of water.',
      frequency: 'daily',
      targetPerWeek: 7,
      category: 'Personal',
      color: 'amber',
      createdAt: sixDaysAgo,
    },
    {
      id: habit2,
      title: '90 min uninterrupted deep work',
      description: 'At least one distraction-free study or coding block.',
      frequency: 'daily',
      targetPerWeek: 7,
      category: 'Deep Focus',
      color: 'indigo',
      createdAt: sixDaysAgo,
    },
    {
      id: habit3,
      title: 'Evening physical exercise',
      description: '45+ minutes of strength, cardio, or mobility training.',
      frequency: 'daily',
      targetPerWeek: 7,
      category: 'Health',
      color: 'emerald',
      createdAt: sixDaysAgo,
    },
    {
      id: habit4,
      title: 'Weekly retrospective & review',
      description: 'Audit unfinished tasks and set next week priorities.',
      frequency: 'weekly',
      targetPerWeek: 2,
      category: 'Admin',
      color: 'sky',
      createdAt: sixDaysAgo,
    },
  ];

  const habitLogs: Record<string, string[]> = {
    [sixDaysAgo]: [habit1, habit2, habit3],
    [fiveDaysAgo]: [habit1, habit2, habit4],
    [fourDaysAgo]: [habit1, habit3],
    [threeDaysAgo]: [habit1, habit2, habit3],
    [twoDaysAgo]: [habit1, habit2, habit3],
    [yesterday]: [habit1, habit2, habit3, habit4],
  };

  const focusSessions: FocusSession[] = [
    {
      id: generateId(),
      activityId: codingId,
      activityTitle: 'Coding practice',
      category: 'Work',
      mode: 'focus',
      plannedMinutes: 50,
      actualMinutes: 50,
      startedAt: `${fiveDaysAgo}T09:05:00.000Z`,
      endedAt: `${fiveDaysAgo}T09:55:00.000Z`,
      date: fiveDaysAgo,
      completed: true,
    },
    {
      id: generateId(),
      activityId: jecaId,
      activityTitle: 'JECA preparation',
      category: 'Study',
      mode: 'focus',
      plannedMinutes: 60,
      actualMinutes: 60,
      startedAt: `${fourDaysAgo}T11:00:00.000Z`,
      endedAt: `${fourDaysAgo}T12:00:00.000Z`,
      date: fourDaysAgo,
      completed: true,
    },
    {
      id: generateId(),
      activityId: codingId,
      activityTitle: 'Coding practice',
      category: 'Work',
      mode: 'focus',
      plannedMinutes: 45,
      actualMinutes: 45,
      startedAt: `${threeDaysAgo}T09:15:00.000Z`,
      endedAt: `${threeDaysAgo}T10:00:00.000Z`,
      date: threeDaysAgo,
      completed: true,
    },
    {
      id: generateId(),
      activityId: jecaId,
      activityTitle: 'JECA preparation',
      category: 'Study',
      mode: 'focus',
      plannedMinutes: 50,
      actualMinutes: 50,
      startedAt: `${twoDaysAgo}T11:10:00.000Z`,
      endedAt: `${twoDaysAgo}T12:00:00.000Z`,
      date: twoDaysAgo,
      completed: true,
    },
    {
      id: generateId(),
      activityId: englishId,
      activityTitle: 'English speaking',
      category: 'Study',
      mode: 'focus',
      plannedMinutes: 30,
      actualMinutes: 30,
      startedAt: `${yesterday}T15:00:00.000Z`,
      endedAt: `${yesterday}T15:30:00.000Z`,
      date: yesterday,
      completed: true,
    },
    {
      id: generateId(),
      activityId: codingId,
      activityTitle: 'Coding practice',
      category: 'Work',
      mode: 'focus',
      plannedMinutes: 60,
      actualMinutes: 60,
      startedAt: `${yesterday}T09:00:00.000Z`,
      endedAt: `${yesterday}T10:00:00.000Z`,
      date: yesterday,
      completed: true,
    },
  ];

  const notes: QuickNote[] = [
    {
      id: generateId(),
      title: 'DP state transition checklist',
      content: 'Define base case first, then verify subproblem ordering before writing memoization.',
      category: 'Study',
      linkedTaskId: tasks[0].id,
      linkedActivityId: codingId,
      linkedFocusSessionId: null,
      createdAt: nowISO,
      updatedAt: nowISO,
    },
  ];

  const quotations: StudyQuotation[] = [
    {
      id: generateId(),
      text: 'Amortized analysis measures the average cost per operation over a worst-case sequence of operations, not an average input.',
      sourceFile: 'Algorithms_Notes.pdf',
      pageNumber: 14,
      category: 'Study',
      dateCaptured: yesterday,
      createdAt: nowISO,
    },
  ];

  return {
    version: CURRENT_SCHEMA_VERSION,
    tasks,
    activities,
    focusSessions,
    activeTimer: { ...DEFAULT_ACTIVE_TIMER },
    habits,
    habitLogs,
    notes,
    quotations,
    importedFingerprints: [],
    settings: { ...DEFAULT_SETTINGS },
  };
}

function isObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function sanitizeCategoryValue(val: unknown): ActivityCategory {
  if (
    val === 'Work' ||
    val === 'Study' ||
    val === 'Health' ||
    val === 'Personal' ||
    val === 'Deep Focus' ||
    val === 'Admin'
  ) {
    return val;
  }
  return 'Study';
}

function validateAndSanitizeState(raw: unknown): DayFlowState {
  if (!isObject(raw)) {
    throw new Error('Root storage payload must be a JSON object.');
  }

  if (
    !Array.isArray(raw.tasks) ||
    !Array.isArray(raw.activities) ||
    !Array.isArray(raw.focusSessions) ||
    !Array.isArray(raw.habits) ||
    !isObject(raw.habitLogs) ||
    !isObject(raw.settings)
  ) {
    throw new Error('Backup data is missing required DayFlow collections.');
  }

  const validTasks: TaskItem[] = raw.tasks
    .filter((t): t is TaskItem => isObject(t) && typeof t.id === 'string' && typeof t.title === 'string')
    .map((t) => ({
      id: t.id,
      title: t.title,
      description: typeof t.description === 'string' ? t.description : '',
      priority: t.priority === 'low' || t.priority === 'medium' || t.priority === 'high' ? t.priority : 'medium',
      dueDate: typeof t.dueDate === 'string' ? t.dueDate : null,
      category: sanitizeCategoryValue(t.category),
      completed: Boolean(t.completed),
      completedAt: typeof t.completedAt === 'string' ? t.completedAt : null,
      estimatedMinutes: typeof t.estimatedMinutes === 'number' && t.estimatedMinutes > 0 ? t.estimatedMinutes : 30,
      scheduledActivityId: typeof t.scheduledActivityId === 'string' ? t.scheduledActivityId : null,
      createdAt: typeof t.createdAt === 'string' ? t.createdAt : new Date().toISOString(),
      updatedAt: typeof t.updatedAt === 'string' ? t.updatedAt : new Date().toISOString(),
    }));

  const validActivities: ScheduleActivity[] = raw.activities
    .filter(
      (a): a is ScheduleActivity =>
        isObject(a) &&
        typeof a.id === 'string' &&
        typeof a.title === 'string' &&
        typeof a.date === 'string' &&
        typeof a.startTime === 'string' &&
        typeof a.endTime === 'string'
    )
    .map((a) => ({
      ...a,
      description: typeof a.description === 'string' ? a.description : '',
      category: sanitizeCategoryValue(a.category),
      color: typeof a.color === 'string' ? a.color : 'indigo',
      priority: a.priority === 'low' || a.priority === 'medium' || a.priority === 'high' ? a.priority : 'medium',
      status: a.status === 'completed' || a.status === 'skipped' || a.status === 'pending' ? a.status : 'pending',
      linkedTaskId: typeof a.linkedTaskId === 'string' ? a.linkedTaskId : null,
      recurrence: isObject(a.recurrence)
        ? {
            frequency:
              a.recurrence.frequency === 'daily' ||
              a.recurrence.frequency === 'weekdays' ||
              a.recurrence.frequency === 'weekends' ||
              a.recurrence.frequency === 'custom_weekdays' ||
              a.recurrence.frequency === 'weekly'
                ? a.recurrence.frequency
                : 'none',
            daysOfWeek: Array.isArray(a.recurrence.daysOfWeek) ? a.recurrence.daysOfWeek : undefined,
            endDate: typeof a.recurrence.endDate === 'string' ? a.recurrence.endDate : null,
          }
        : { frequency: 'none', endDate: null },
      excludedDates: Array.isArray(a.excludedDates) ? a.excludedDates : [],
      occurrenceOverrides: isObject(a.occurrenceOverrides) ? a.occurrenceOverrides : {},
      ...(a.endDayOffset === 1 ? { endDayOffset: 1 as const } : {}),
      ...(typeof a.importBatchId === 'string' ? { importBatchId: a.importBatchId } : {}),
      createdAt: typeof a.createdAt === 'string' ? a.createdAt : new Date().toISOString(),
      updatedAt: typeof a.updatedAt === 'string' ? a.updatedAt : new Date().toISOString(),
    }));

  const validSessions: FocusSession[] = raw.focusSessions
    .filter(
      (s): s is FocusSession =>
        isObject(s) &&
        typeof s.id === 'string' &&
        typeof s.date === 'string' &&
        typeof s.actualMinutes === 'number'
    )
    .map((s) => ({
      ...s,
      reflection: typeof s.reflection === 'string' ? s.reflection : null,
    }));

  const validHabits: HabitItem[] = raw.habits.filter(
    (h): h is HabitItem => isObject(h) && typeof h.id === 'string' && typeof h.title === 'string'
  );

  const validHabitLogs: Record<string, string[]> = {};
  for (const [dateKey, list] of Object.entries(raw.habitLogs)) {
    if (Array.isArray(list)) {
      validHabitLogs[dateKey] = list.filter((id): id is string => typeof id === 'string');
    }
  }

  // Backward-compatible optional collections (notes, quotations, importedFingerprints)
  const validNotes: QuickNote[] = Array.isArray(raw.notes)
    ? raw.notes
        .filter((n): n is QuickNote => isObject(n) && typeof n.id === 'string' && typeof n.content === 'string')
        .map((n) => ({
          id: n.id,
          title: typeof n.title === 'string' ? n.title : '',
          content: n.content,
          category: sanitizeCategoryValue(n.category),
          linkedTaskId: typeof n.linkedTaskId === 'string' ? n.linkedTaskId : null,
          linkedActivityId: typeof n.linkedActivityId === 'string' ? n.linkedActivityId : null,
          linkedFocusSessionId: typeof n.linkedFocusSessionId === 'string' ? n.linkedFocusSessionId : null,
          sourceQuotationId: typeof n.sourceQuotationId === 'string' ? n.sourceQuotationId : null,
          createdAt: typeof n.createdAt === 'string' ? n.createdAt : new Date().toISOString(),
          updatedAt: typeof n.updatedAt === 'string' ? n.updatedAt : new Date().toISOString(),
        }))
    : [];

  const validQuotations: StudyQuotation[] = Array.isArray(raw.quotations)
    ? raw.quotations
        .filter((q): q is StudyQuotation => isObject(q) && typeof q.id === 'string' && typeof q.text === 'string')
        .map((q) => ({
          id: q.id,
          text: q.text,
          sourceFile: typeof q.sourceFile === 'string' ? q.sourceFile : 'Imported PDF',
          pageNumber: typeof q.pageNumber === 'number' ? q.pageNumber : null,
          category: sanitizeCategoryValue(q.category),
          dateCaptured: typeof q.dateCaptured === 'string' ? q.dateCaptured : getTodayISO(),
          createdAt: typeof q.createdAt === 'string' ? q.createdAt : new Date().toISOString(),
        }))
    : [];

  const validFingerprints: string[] = Array.isArray(raw.importedFingerprints)
    ? raw.importedFingerprints.filter((f): f is string => typeof f === 'string')
    : [];

  const validImportBatches: PdfImportBatchRecord[] = Array.isArray(raw.importBatches)
    ? raw.importBatches
        .filter(
          (b): b is PdfImportBatchRecord =>
            isObject(b) && typeof b.id === 'string' && typeof b.fileName === 'string'
        )
        .map((b) => ({
          id: b.id,
          fileName: b.fileName,
          documentHash: typeof b.documentHash === 'string' ? b.documentHash : '',
          scheduleType: typeof b.scheduleType === 'string' ? b.scheduleType : 'Study Schedule',
          importedAt: typeof b.importedAt === 'string' ? b.importedAt : new Date().toISOString(),
          startDate: typeof b.startDate === 'string' ? b.startDate : null,
          endDate: typeof b.endDate === 'string' ? b.endDate : null,
          sessionsCount: typeof b.sessionsCount === 'number' ? b.sessionsCount : 0,
          weeksCount: typeof b.weeksCount === 'number' ? b.weeksCount : 0,
          totalHours: typeof b.totalHours === 'number' ? b.totalHours : 0,
          activityIds: Array.isArray(b.activityIds)
            ? b.activityIds.filter((id): id is string => typeof id === 'string')
            : [],
          taskIds: Array.isArray(b.taskIds)
            ? b.taskIds.filter((id): id is string => typeof id === 'string')
            : [],
          noteIds: Array.isArray(b.noteIds)
            ? b.noteIds.filter((id): id is string => typeof id === 'string')
            : [],
          fingerprints: Array.isArray(b.fingerprints)
            ? b.fingerprints.filter((fp): fp is string => typeof fp === 'string')
            : [],
          mode:
            b.mode === 'replace' || b.mode === 'copy' || b.mode === 'merge' ? b.mode : 'new',
        }))
    : [];

  const rawSettings = raw.settings as Partial<AppSettings>;
  const settings: AppSettings = {
    userName: typeof rawSettings.userName === 'string' && rawSettings.userName.trim() ? rawSettings.userName : DEFAULT_SETTINGS.userName,
    theme: rawSettings.theme !== undefined ? normalizeThemeMode(rawSettings.theme) : DEFAULT_SETTINGS.theme,
    timeFormat: rawSettings.timeFormat === '12h' || rawSettings.timeFormat === '24h' ? rawSettings.timeFormat : DEFAULT_SETTINGS.timeFormat,
    weekStart: rawSettings.weekStart === 'monday' || rawSettings.weekStart === 'sunday' ? rawSettings.weekStart : DEFAULT_SETTINGS.weekStart,
    defaultFocusMinutes:
      typeof rawSettings.defaultFocusMinutes === 'number' && rawSettings.defaultFocusMinutes >= 5 && rawSettings.defaultFocusMinutes <= 180
        ? rawSettings.defaultFocusMinutes
        : DEFAULT_SETTINGS.defaultFocusMinutes,
    shortBreakMinutes:
      typeof rawSettings.shortBreakMinutes === 'number' && rawSettings.shortBreakMinutes >= 1 && rawSettings.shortBreakMinutes <= 60
        ? rawSettings.shortBreakMinutes
        : DEFAULT_SETTINGS.shortBreakMinutes,
    longBreakMinutes:
      typeof rawSettings.longBreakMinutes === 'number' && rawSettings.longBreakMinutes >= 5 && rawSettings.longBreakMinutes <= 90
        ? rawSettings.longBreakMinutes
        : DEFAULT_SETTINGS.longBreakMinutes,
    soundAlerts: typeof rawSettings.soundAlerts === 'boolean' ? rawSettings.soundAlerts : DEFAULT_SETTINGS.soundAlerts,
    notificationsEnabled:
      typeof rawSettings.notificationsEnabled === 'boolean' ? rawSettings.notificationsEnabled : DEFAULT_SETTINGS.notificationsEnabled,
    reminderLeadMinutes:
      rawSettings.reminderLeadMinutes === 0 ||
      rawSettings.reminderLeadMinutes === 5 ||
      rawSettings.reminderLeadMinutes === 10 ||
      rawSettings.reminderLeadMinutes === 15
        ? rawSettings.reminderLeadMinutes
        : DEFAULT_SETTINGS.reminderLeadMinutes,
    dailyCapacityHours:
      typeof rawSettings.dailyCapacityHours === 'number' && rawSettings.dailyCapacityHours >= 2 && rawSettings.dailyCapacityHours <= 16
        ? rawSettings.dailyCapacityHours
        : DEFAULT_SETTINGS.dailyCapacityHours,
    preferredMusicUrl:
      typeof rawSettings.preferredMusicUrl === 'string' && rawSettings.preferredMusicUrl.trim()
        ? rawSettings.preferredMusicUrl.trim()
        : null,
    autoSyncPdfSchedule:
      typeof rawSettings.autoSyncPdfSchedule === 'boolean'
        ? rawSettings.autoSyncPdfSchedule
        : DEFAULT_SETTINGS.autoSyncPdfSchedule,
    preferredResourceLanguage:
      typeof rawSettings.preferredResourceLanguage === 'string' &&
      rawSettings.preferredResourceLanguage.trim()
        ? rawSettings.preferredResourceLanguage.trim().slice(0, 40)
        : null,
    ekuMuted:
      typeof rawSettings.ekuMuted === 'boolean'
        ? rawSettings.ekuMuted
        : DEFAULT_SETTINGS.ekuMuted,
  };

  const rawTimer = isObject(raw.activeTimer) ? (raw.activeTimer as Partial<ActiveTimerState>) : {};
  const activeTimer: ActiveTimerState = {
    mode:
      rawTimer.mode === 'focus' || rawTimer.mode === 'short_break' || rawTimer.mode === 'long_break'
        ? rawTimer.mode
        : 'focus',
    status: rawTimer.status === 'running' || rawTimer.status === 'paused' || rawTimer.status === 'idle' ? rawTimer.status : 'idle',
    durationSeconds:
      typeof rawTimer.durationSeconds === 'number' && rawTimer.durationSeconds > 0
        ? rawTimer.durationSeconds
        : settings.defaultFocusMinutes * 60,
    startedAtMs: typeof rawTimer.startedAtMs === 'number' ? rawTimer.startedAtMs : null,
    elapsedBeforePauseMs: typeof rawTimer.elapsedBeforePauseMs === 'number' ? rawTimer.elapsedBeforePauseMs : 0,
    linkedActivityId: typeof rawTimer.linkedActivityId === 'string' ? rawTimer.linkedActivityId : null,
  };

  return {
    version: CURRENT_SCHEMA_VERSION,
    tasks: validTasks,
    activities: validActivities,
    focusSessions: validSessions,
    activeTimer,
    habits: validHabits,
    habitLogs: validHabitLogs,
    notes: validNotes,
    quotations: validQuotations,
    importedFingerprints: validFingerprints,
    importBatches: validImportBatches,
    settings,
  };
}

export const IDB_MIGRATED_FLAG = 'ekagra_idb_migrated_v1';

function buildWorkspaceBundle(state: DayFlowState) {
  const habitLogs: HabitLogRecord[] = Object.entries(state.habitLogs).map(([date, habitIds]) => ({
    date,
    habitIds,
  }));

  const meta: WorkspaceMetaRecord = {
    id: 'singleton',
    version: state.version,
    settings: state.settings,
    activeTimer: state.activeTimer,
    importedFingerprints: state.importedFingerprints,
    importBatches: state.importBatches ?? [],
    updatedAt: new Date().toISOString(),
  };

  return {
    meta,
    activities: state.activities,
    tasks: state.tasks,
    habits: state.habits,
    habitLogs,
    focusSessions: state.focusSessions,
    notes: state.notes,
    quotations: state.quotations,
  };
}

async function readWorkspaceStateFromIdb(): Promise<DayFlowState | null> {
  const meta = await idbGet<WorkspaceMetaRecord>(STORE_NAMES.WORKSPACE_META, 'singleton');
  if (!meta) return null;

  const [activities, tasks, habits, habitLogRows, focusSessions, notes, quotations] =
    await Promise.all([
      idbGetAll<ScheduleActivity>(STORE_NAMES.ACTIVITIES),
      idbGetAll<TaskItem>(STORE_NAMES.TASKS),
      idbGetAll<HabitItem>(STORE_NAMES.HABITS),
      idbGetAll<HabitLogRecord>(STORE_NAMES.HABIT_LOGS),
      idbGetAll<FocusSession>(STORE_NAMES.FOCUS_SESSIONS),
      idbGetAll<QuickNote>(STORE_NAMES.NOTES),
      idbGetAll<StudyQuotation>(STORE_NAMES.QUOTATIONS),
    ]);

  const habitLogs: Record<string, string[]> = {};
  for (const row of habitLogRows) {
    if (row?.date && Array.isArray(row.habitIds)) {
      habitLogs[row.date] = row.habitIds;
    }
  }

  return validateAndSanitizeState({
    version: meta.version,
    settings: meta.settings,
    activeTimer: meta.activeTimer,
    importedFingerprints: meta.importedFingerprints,
    importBatches: meta.importBatches ?? [],
    activities,
    tasks,
    habits,
    habitLogs,
    focusSessions,
    notes,
    quotations,
  });
}

function readLegacyLocalStorageState(): {
  found: boolean;
  state: DayFlowState | null;
  corrupt: boolean;
} {
  if (typeof window === 'undefined') {
    return { found: false, state: null, corrupt: false };
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { found: false, state: null, corrupt: false };
    const parsed = JSON.parse(raw);
    const validated = validateAndSanitizeState(parsed);
    return { found: true, state: validated, corrupt: false };
  } catch {
    return { found: true, state: null, corrupt: true };
  }
}

export class HybridLocalRepository implements IDataRepository {
  private memoryCache: DayFlowState | null = null;
  private saveQueue: Promise<void> = Promise.resolve();

  load(): { state: DayFlowState; recoveredFromCorruption: boolean } {
    if (this.memoryCache) {
      return { state: this.memoryCache, recoveredFromCorruption: false };
    }
    const legacy = readLegacyLocalStorageState();
    if (legacy.state) {
      this.memoryCache = legacy.state;
      preferencesStore.syncFromSettings(legacy.state.settings);
      return { state: legacy.state, recoveredFromCorruption: false };
    }
    const seeded = createSeedState();
    this.memoryCache = seeded;
    preferencesStore.syncFromSettings(seeded.settings);
    return { state: seeded, recoveredFromCorruption: legacy.corrupt };
  }

  async loadAsync(): Promise<{
    state: DayFlowState;
    recoveredFromCorruption: boolean;
    migratedFromLegacy: boolean;
  }> {
    try {
      const existingInIdb = await readWorkspaceStateFromIdb();
      if (existingInIdb) {
        this.memoryCache = existingInIdb;
        preferencesStore.syncFromSettings(existingInIdb.settings);
        if (typeof window !== 'undefined') {
          try {
            if (!window.localStorage.getItem(IDB_MIGRATED_FLAG)) {
              window.localStorage.setItem(IDB_MIGRATED_FLAG, 'true');
            }
          } catch {
            // ignore
          }
        }
        return {
          state: existingInIdb,
          recoveredFromCorruption: false,
          migratedFromLegacy: false,
        };
      }

      // Check for legacy pre-IndexedDB workspace data in localStorage
      const legacy = readLegacyLocalStorageState();
      if (legacy.found && legacy.state) {
        const bundle = buildWorkspaceBundle(legacy.state);
        await idbSaveWorkspaceBundle(bundle);
        this.memoryCache = legacy.state;
        preferencesStore.syncFromSettings(legacy.state.settings);
        if (typeof window !== 'undefined') {
          try {
            window.localStorage.setItem(IDB_MIGRATED_FLAG, 'true');
            window.localStorage.removeItem(STORAGE_KEY);
          } catch {
            // ignore
          }
        }
        return {
          state: legacy.state,
          recoveredFromCorruption: false,
          migratedFromLegacy: true,
        };
      }

      if (legacy.found && legacy.corrupt) {
        const recovered = createSeedState();
        await idbSaveWorkspaceBundle(buildWorkspaceBundle(recovered));
        this.memoryCache = recovered;
        preferencesStore.syncFromSettings(recovered.settings);
        if (typeof window !== 'undefined') {
          try {
            const rawCorrupt = window.localStorage.getItem(STORAGE_KEY);
            if (rawCorrupt) {
              window.localStorage.setItem(`${STORAGE_KEY}_corrupt_backup`, rawCorrupt);
            }
            window.localStorage.removeItem(STORAGE_KEY);
            window.localStorage.setItem(IDB_MIGRATED_FLAG, 'true');
          } catch {
            // ignore
          }
        }
        return {
          state: recovered,
          recoveredFromCorruption: true,
          migratedFromLegacy: false,
        };
      }

      // Fresh install: seed starter demo workspace into IndexedDB
      const seeded = createSeedState();
      await idbSaveWorkspaceBundle(buildWorkspaceBundle(seeded));
      this.memoryCache = seeded;
      preferencesStore.syncFromSettings(seeded.settings);
      if (typeof window !== 'undefined') {
        try {
          window.localStorage.setItem(IDB_MIGRATED_FLAG, 'true');
        } catch {
          // ignore
        }
      }
      return {
        state: seeded,
        recoveredFromCorruption: false,
        migratedFromLegacy: false,
      };
    } catch {
      const fallback = this.load();
      return {
        state: fallback.state,
        recoveredFromCorruption: fallback.recoveredFromCorruption,
        migratedFromLegacy: false,
      };
    }
  }

  save(state: DayFlowState): void {
    this.memoryCache = state;
    preferencesStore.syncFromSettings(state.settings);
    this.saveQueue = this.saveQueue
      .then(async () => {
        await idbSaveWorkspaceBundle(buildWorkspaceBundle(state));
        publishSyncEvent('workspace');
      })
      .catch(() => {
        // Handled cleanly in saveAsync callers when explicit await is needed
      });
  }

  async saveAsync(state: DayFlowState): Promise<void> {
    this.memoryCache = state;
    preferencesStore.syncFromSettings(state.settings);
    const pending = this.saveQueue.then(async () => {
      await idbSaveWorkspaceBundle(buildWorkspaceBundle(state));
      publishSyncEvent('workspace');
    });
    this.saveQueue = pending.catch(() => undefined);
    await pending;
  }

  exportJSON(state: DayFlowState): string {
    return JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        app: 'Ekagra',
        backupVersion: 1,
        data: state,
      },
      null,
      2
    );
  }

  async exportFullBackupJson(state: DayFlowState): Promise<string> {
    const [libraryResources, aiConversations, researchResults, reminders] = await Promise.all([
      idbGetAll<LibraryResource>(STORE_NAMES.LIBRARY_RESOURCES).catch(() => []),
      idbGetAll<EkuConversationRecord>(STORE_NAMES.AI_CONVERSATIONS).catch(() => []),
      idbGetAll<SavedResearchRecord>(STORE_NAMES.RESEARCH_RESULTS).catch(() => []),
      idbGetAll<ReminderStoreRecord>(STORE_NAMES.REMINDERS).catch(() => []),
    ]);

    const bundle: BackupBundleV2 = {
      backupVersion: 2,
      exportedAt: new Date().toISOString(),
      app: 'Ekagra',
      data: state,
      libraryResources,
      aiConversations,
      researchResults,
      reminders,
    };

    return JSON.stringify(bundle, null, 2);
  }

  parseAndValidateImport(rawJson: string): DayFlowState {
    const parsed = JSON.parse(rawJson);
    if (!isObject(parsed)) {
      throw new Error('Backup file must contain a valid JSON object.');
    }
    const payload = isObject(parsed.data) ? parsed.data : parsed;
    if (
      !Array.isArray(payload.activities) &&
      !Array.isArray(payload.tasks) &&
      !isObject(payload.settings)
    ) {
      throw new Error('This JSON file does not match an Ekagra backup snapshot.');
    }
    return validateAndSanitizeState(payload);
  }

  async importFullBackupAsync(rawJson: string): Promise<DayFlowState> {
    // 1. Parse & validate strictly BEFORE modifying any stored data
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(rawJson);
    } catch {
      throw new Error('Invalid JSON file. Could not parse backup contents.');
    }

    if (!isObject(parsedRaw)) {
      throw new Error('Backup file is malformed.');
    }

    const validatedWorkspace = this.parseAndValidateImport(rawJson);

    const libraryResources: LibraryResource[] = Array.isArray(parsedRaw.libraryResources)
      ? (parsedRaw.libraryResources as LibraryResource[]).filter(
          (r) => isObject(r) && typeof r.id === 'string' && typeof r.title === 'string'
        )
      : [];

    const aiConversations: EkuConversationRecord[] = Array.isArray(parsedRaw.aiConversations)
      ? (parsedRaw.aiConversations as EkuConversationRecord[]).filter(
          (c) => isObject(c) && typeof c.id === 'string' && Array.isArray(c.messages)
        )
      : [];

    const researchResults: SavedResearchRecord[] = Array.isArray(parsedRaw.researchResults)
      ? (parsedRaw.researchResults as SavedResearchRecord[]).filter(
          (r) => isObject(r) && typeof r.id === 'string' && isObject(r.resource)
        )
      : [];

    const reminders: ReminderStoreRecord[] = Array.isArray(parsedRaw.reminders)
      ? (parsedRaw.reminders as ReminderStoreRecord[]).filter(
          (r) => isObject(r) && typeof r.scopeKey === 'string' && isObject(r.state)
        )
      : [];

    // 2. Commit validated workspace & companion stores transactionally
    await this.saveAsync(validatedWorkspace);

    if (Array.isArray(parsedRaw.libraryResources)) {
      // Preserve existing PDF binary references if matching resources already exist locally
      const existingLib = await idbGetAll<LibraryResource>(STORE_NAMES.LIBRARY_RESOURCES);
      const existingById = new Map(existingLib.map((r) => [r.id, r]));
      const mergedLib = libraryResources.map((incoming) => {
        const local = existingById.get(incoming.id);
        return local ? { ...incoming, originalFileReference: local.originalFileReference } : incoming;
      });
      await idbReplaceStore(STORE_NAMES.LIBRARY_RESOURCES, mergedLib);
      publishSyncEvent('library');
    }

    if (Array.isArray(parsedRaw.aiConversations)) {
      for (const conv of aiConversations) {
        await idbPut(STORE_NAMES.AI_CONVERSATIONS, conv);
      }
      publishSyncEvent('eku_chat');
    }

    if (Array.isArray(parsedRaw.researchResults)) {
      await idbReplaceStore(STORE_NAMES.RESEARCH_RESULTS, researchResults);
      publishSyncEvent('research');
    }

    if (Array.isArray(parsedRaw.reminders)) {
      for (const rem of reminders) {
        await idbPut(STORE_NAMES.REMINDERS, rem);
      }
      publishSyncEvent('reminders');
    }

    return validatedWorkspace;
  }

  clear(): DayFlowState {
    const empty = createEmptyState();
    this.save(empty);
    return empty;
  }

  async clearAsync(): Promise<DayFlowState> {
    const empty = createEmptyState();
    await this.saveAsync(empty);
    return empty;
  }
}

export const hybridLocalRepository = new HybridLocalRepository();
export const dayFlowRepository: IDataRepository = hybridLocalRepository;

