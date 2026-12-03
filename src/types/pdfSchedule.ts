import type {
  ActivityCategory,
  MonthlyPhaseOverride,
  PdfExtractedQuotation,
  PriorityLevel,
  RecurrenceRule,
} from './dayflow';

export type PdfDocumentType =
  | 'daily'
  | 'weekly'
  | 'monthly'
  | 'roadmap'
  | 'deadlines'
  | 'mixed';

export type PdfProvenance = 'explicit' | 'inferred' | 'suggested';

export type PdfScheduleStatusCode =
  | 'valid_schedule'
  | 'recurring_timetable'
  | 'roadmap_detected'
  | 'start_date_required'
  | 'clarification_required'
  | 'conflicts_detected'
  | 'study_resource'
  | 'rejected_unusable';

export type PdfSundayPolicy = 'rest' | 'optional_review' | 'active' | 'unspecified';

/**
 * Canonical Capture Classification Categories (Types A-G)
 */
export type CanonicalDocumentClassification =
  | 'explicit_dated' // Type A
  | 'relative_weekly' // Type B
  | 'recurring_timetable' // Type C
  | 'structured_roadmap' // Type D
  | 'subject_column_timetable' // Type E
  | 'scanned_or_handwritten' // Type F
  | 'unsupported_document'; // Type G

export type CanonicalValidationState = 'valid' | 'needs_review' | 'invalid';

export type CanonicalRecoveryPolicy =
  | 'fixed_weekday'
  | 'every_7th_calendar_day'
  | 'none'
  | 'unspecified';

export type CapturePipelineStage =
  | 'idle'
  | 'uploading'
  | 'extracting_layout'
  | 'classifying'
  | 'interpreting'
  | 'validating'
  | 'summary_config'
  | 'preview_edit'
  | 'confirming'
  | 'imported';

export interface CanonicalValidationIssue {
  id: string;
  severity: 'error' | 'warning' | 'info';
  code: string;
  message: string;
  weekIndex?: number;
  dayIndex?: number;
  sessionId?: string;
  sourcePage?: number;
  field?: string;
}

export interface CanonicalTimeBlockTemplate {
  id: string;
  label: string;
  subject?: string;
  startTime: string; // HH:mm
  endTime: string; // HH:mm
  endDayOffset: 0 | 1;
  durationMinutes: number;
  optional?: boolean;
  isBreak?: boolean;
  sourcePage: number;
  sourceText: string;
}

export interface CanonicalWeeklyRule {
  weekStart: number; // inclusive weekIndex
  weekEnd: number; // inclusive weekIndex
  dailyStudyHours: number | null;
  timeBlocks: CanonicalTimeBlockTemplate[];
  sourcePage: number;
  sourceText: string;
}

export interface CanonicalBreakRule {
  id: string;
  title: string;
  startTime: string; // HH:mm
  endTime: string; // HH:mm
  endDayOffset: 0 | 1;
  durationMinutes: number;
  flexible: boolean;
  weekdays: number[]; // empty = all study days
  weekStart?: number;
  weekEnd?: number;
  sourcePage: number;
  sourceText: string;
  included: boolean;
}

export interface CanonicalGlobalRules {
  totalWeeks: number | null;
  studyDaysPerWeek: number | null;
  recoveryDaysPerWeek: number | null;
  recoveryPolicy: CanonicalRecoveryPolicy;
  recoveryWeekday: number | null; // 0 = Sun .. 6 = Sat
  statedTotalStudyDays: number | null;
  statedTotalRecoveryDays: number | null;
  statedTotalHours: number | null;
  statedTotalSessions: number | null;
  studyWeekdays: number[];
  sundayPolicy: PdfSundayPolicy;
  subjectColumns: string[];
  weeklyRules: CanonicalWeeklyRule[];
  breaks: CanonicalBreakRule[];
  customDaysOff: string[]; // YYYY-MM-DD
  sourcePages: number[];
  notes: string[];
}

export interface CanonicalScheduleSession {
  sessionId: string;
  weekIndex: number | null; // 1..N for relative weekly
  relativeDayIndex: number | null; // 1..7 inside week
  studyDayIndex: number | null; // 1..N across whole course
  calendarDayIndex: number | null; // 1..N including recovery days
  calendarDate: string | null; // YYYY-MM-DD once resolved or explicit
  weekday: number | null; // 0..6
  dateMismatchWarning?: string | null;
  subject: string;
  title: string;
  topic: string;
  fullDescription: string;
  subtasks: string[];
  startTime: string | null; // HH:mm
  endTime: string | null; // HH:mm
  endDayOffset: 0 | 1;
  durationMinutes: number;
  category: ActivityCategory;
  priority: PriorityLevel;
  optional: boolean;
  included: boolean;
  timeAmbiguous?: boolean;
  sourcePage: number;
  sourceText: string;
  confidence: number; // 0..1
  userEdited: boolean;
  provenance: PdfProvenance;
}

export interface CanonicalScheduleDay {
  dayKey: string;
  weekIndex: number | null;
  relativeDayIndex: number | null;
  studyDayIndex: number | null;
  calendarDayIndex: number | null;
  calendarDate: string | null;
  weekday: number | null;
  dayType: 'study' | 'recovery' | 'off';
  label: string;
  sessions: CanonicalScheduleSession[];
  breaks: CanonicalBreakRule[];
  totalStudyMinutes: number;
  expectedDailyMinutes: number | null;
  sourcePage: number;
}

export interface CanonicalScheduleWeek {
  weekIndex: number;
  label: string;
  days: CanonicalScheduleDay[];
  studyDaysCount: number;
  recoveryDaysCount: number;
  sessionsCount: number;
  totalStudyMinutes: number;
  expectedWeeklyMinutes: number | null;
}

export interface CanonicalExpectedMetrics {
  expectedWeeks: number | null;
  expectedStudyDays: number | null;
  expectedRecoveryDays: number | null;
  expectedSessions: number | null;
  expectedTotalHours: number | null;
  processedPages: number;
  totalPages: number;
  failedPages: number[];
}

export interface CanonicalScheduleDocument {
  documentId: string;
  fileName: string;
  fileSize: number;
  documentHash: string;
  classification: CanonicalDocumentClassification;
  classificationLabel: string;
  classificationReasons: string[];
  analysisSource: 'local' | 'gemini' | 'gemini-multimodal';
  startDate: string | null; // YYYY-MM-DD
  endDate: string | null; // YYYY-MM-DD
  dateRangeProvenance: PdfProvenance | null;
  dateConfirmedByUser: boolean;
  globalRules: CanonicalGlobalRules;
  weeks: CanonicalScheduleWeek[];
  unassignedSessions: CanonicalScheduleSession[];
  validationState: CanonicalValidationState;
  issues: CanonicalValidationIssue[];
  expectedMetrics: CanonicalExpectedMetrics;
  totalStudyDays: number;
  totalRecoveryDays: number;
  totalSessions: number;
  totalHours: number;
  canConfirmImport: boolean;
}

export interface PdfWeeklyPlanItem {
  id: string;
  title: string;
  weekday: number; // 0 = Sun, 1 = Mon .. 6 = Sat
  startTime: string; // HH:mm 24h
  endTime: string; // HH:mm 24h
  endDayOffset?: 0 | 1;
  recurrenceRule: RecurrenceRule;
  startDate: string | null; // optional YYYY-MM-DD
  endDate: string | null; // optional YYYY-MM-DD
  category: ActivityCategory;
  priority: PriorityLevel;
  sourcePage: number;
  provenance: PdfProvenance;
  notes: string;
  included: boolean;
  optional?: boolean;
  monthlyOverrides?: MonthlyPhaseOverride[];
}

export interface PdfDailyPlanItem {
  id: string;
  title: string;
  date: string | null; // YYYY-MM-DD when explicitly stated or assigned
  dateProvenance: PdfProvenance;
  startTime: string; // HH:mm 24h
  endTime: string; // HH:mm 24h
  endDayOffset?: 0 | 1;
  timeProvenance: PdfProvenance;
  category: ActivityCategory;
  priority: PriorityLevel;
  sourcePage: number;
  notes: string;
  included: boolean;
  optional?: boolean;
}

export interface PdfMonthlyGoalItem {
  id: string;
  month: number; // 1..12
  monthLabel: string; // e.g., "December"
  year: number | null;
  goals: string[];
  category: ActivityCategory;
  sourcePage: number;
  provenance: PdfProvenance;
  included: boolean;
}

export interface PdfRoadmapMilestoneItem {
  id: string;
  phaseLabel: string; // e.g., "Week 1", "Phase 2", "Milestone 3"
  title: string;
  targetMonth: number | null;
  targetYear: number | null;
  targetDate: string | null;
  category: ActivityCategory;
  sourcePage: number;
  provenance: PdfProvenance;
  included: boolean;
}

export interface PdfDeadlineItem {
  id: string;
  title: string;
  dueDate: string | null; // YYYY-MM-DD or null when omitted in PDF
  dueTime: string | null; // HH:mm or null
  estimatedMinutes: number;
  category: ActivityCategory;
  priority: PriorityLevel;
  kind: 'deadline' | 'exam' | 'assignment';
  sourcePage: number;
  provenance: PdfProvenance;
  notes: string;
  included: boolean;
}

export interface PdfBreakPeriodItem {
  id: string;
  title: string;
  weekdays: number[]; // empty if date-specific
  date: string | null;
  startTime: string; // HH:mm 24h
  endTime: string; // HH:mm 24h
  endDayOffset?: 0 | 1;
  isOptionalUnavailable: true;
  sourcePage: number;
  provenance: PdfProvenance;
  included: boolean;
}

export interface PdfValidationWarning {
  id: string;
  severity: 'warning' | 'info' | 'error';
  section: 'weekly' | 'daily' | 'monthly' | 'roadmap' | 'deadlines' | 'breaks' | 'general';
  message: string;
  sourcePage?: number;
}

export interface PdfPlanMetadata {
  suggestedStartDate: string | null;
  suggestedEndDate: string | null;
  dateRangeProvenance: PdfProvenance | null;
  dateRangeLabel: string | null;
  studyWeekdays: number[];
  sundayPolicy: PdfSundayPolicy;
  declaredStudyWindow: { startTime: string; endTime: string } | null;
  missingInformation: string[];
  clarificationReasons: string[];
  validationStatus: PdfScheduleStatusCode;
  validationMessage: string;
  isStudyResourceOnly?: boolean;
}

export interface ExtractedPdfToken {
  text: string;
  x: number;
  endX: number;
  y: number;
  height: number;
}

export interface ExtractedPdfTable {
  pageNumber: number;
  tableType?: 'weekday' | 'subject' | 'dated';
  headers: string[];
  weekdayColumns: Array<{ colIndex: number; weekday: number; label: string }>;
  subjectColumns?: Array<{ colIndex: number; subject: string; label: string }>;
  rows: string[][];
}

export interface ExtractedPdfPage {
  pageNumber: number;
  text: string;
  layoutText: string;
  tables: ExtractedPdfTable[];
  width?: number;
  height?: number;
  rotation?: number;
  orientation?: 'portrait' | 'landscape';
  rows?: string[][];
  failed?: boolean;
  error?: string;
}

export interface PdfPageImagePayload {
  pageNumber: number;
  mimeType: 'image/jpeg' | 'image/png';
  base64Data: string;
}

export interface StructuredPdfPlan {
  fileName: string;
  documentHash: string;
  documentType: PdfDocumentType;
  analysisSource: 'local' | 'gemini' | 'gemini-multimodal';
  dailyPlans: PdfDailyPlanItem[];
  weeklyPlans: PdfWeeklyPlanItem[];
  monthlyGoals: PdfMonthlyGoalItem[];
  roadmapMilestones?: PdfRoadmapMilestoneItem[];
  deadlines: PdfDeadlineItem[];
  breakPeriods: PdfBreakPeriodItem[];
  quotations: PdfExtractedQuotation[];
  warnings: PdfValidationWarning[];
  metadata?: PdfPlanMetadata;
  canonical?: CanonicalScheduleDocument;
  cached?: boolean;
}

export interface PdfAutoSyncReviewItem {
  id: string;
  section: 'weekly' | 'daily' | 'deadlines' | 'dates';
  title: string;
  reason: string;
  sourcePage?: number;
}

export interface PdfTimetableDiff {
  hasPreviousImportFromFile: boolean;
  addedTitles: string[];
  changedTitles: string[];
  removedTitles: string[];
}

export interface PdfAutoSyncCommitResult {
  status: 'synced' | 'duplicates_only' | 'needs_review' | 'empty' | 'error';
  persisted: boolean;
  error?: string;
  activitiesAdded: number;
  recurringRulesAdded: number;
  tasksAdded: number;
  notesAdded: number;
  duplicatesSkipped: number;
  conflictsCount: number;
  reviewItems: PdfAutoSyncReviewItem[];
  timetableDiff: PdfTimetableDiff;
}
