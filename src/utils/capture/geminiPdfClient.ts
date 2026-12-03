import { buildAuthHeaders } from '../../services/aiBrainService';
import type {
  CanonicalGlobalRules,
  ExtractedPdfPage,
  PdfPageImagePayload,
  StructuredPdfPlan,
} from '../../types/pdfSchedule';
import { validateAndAuditStructuredPlan } from '../pdfSchemaValidator';
import { renderPdfPagesAsSnapshots } from './layoutExtractor';

export type GeminiPdfErrorKind =
  | 'not_configured'
  | 'model_not_found'
  | 'forbidden'
  | 'rate_limited'
  | 'timeout'
  | 'cancelled'
  | 'invalid_response'
  | 'unknown';

export interface GeminiPdfBatchResponse {
  plan: StructuredPdfPlan;
  completedBatches: number;
  totalBatches: number;
  failedBatches: number[];
  partialCoverageWarning: string | null;
}

export function classifyClientGeminiError(status: number, rawMessage: string): {
  kind: GeminiPdfErrorKind;
  message: string;
  retryable: boolean;
} {
  const lower = rawMessage.toLowerCase();
  if (status === 404 || lower.includes('404') || lower.includes('not found')) {
    return {
      kind: 'model_not_found',
      message:
        rawMessage || 'Gemini model returned 404 (not available on this API project). Local parser remains active.',
      retryable: false,
    };
  }
  if (status === 403 || status === 401 || lower.includes('api key') || lower.includes('permission')) {
    return {
      kind: 'forbidden',
      message:
        rawMessage || 'Gemini access denied (403). Check server GEMINI_API_KEY permissions.',
      retryable: false,
    };
  }
  if (status === 429 || lower.includes('quota') || lower.includes('rate limit')) {
    return {
      kind: 'rate_limited',
      message:
        rawMessage || 'Gemini free-tier rate limit reached (429). Wait briefly or continue with local results.',
      retryable: false,
    };
  }
  if (status === 503 && lower.includes('not configured')) {
    return {
      kind: 'not_configured',
      message: rawMessage,
      retryable: false,
    };
  }
  if (status === 504 || lower.includes('timeout')) {
    return {
      kind: 'timeout',
      message: rawMessage || 'Gemini request timed out.',
      retryable: true,
    };
  }
  if (status === 502 || status === 503) {
    return {
      kind: 'unknown',
      message: rawMessage || `Gemini temporary service issue (HTTP ${status}).`,
      retryable: true,
    };
  }
  return {
    kind: 'unknown',
    message: rawMessage || `Gemini request failed (HTTP ${status}).`,
    retryable: false,
  };
}

export function serializeGlobalRulesContext(rules: CanonicalGlobalRules): string {
  const parts: string[] = [];
  if (rules.totalWeeks) parts.push(`Total Weeks: ${rules.totalWeeks}`);
  if (rules.studyDaysPerWeek) parts.push(`Study Days/Week: ${rules.studyDaysPerWeek}`);
  if (rules.recoveryDaysPerWeek) {
    parts.push(
      `Recovery Policy: ${rules.recoveryPolicy}${
        rules.recoveryWeekday !== null ? ` (weekday=${rules.recoveryWeekday})` : ''
      }`
    );
  }
  if (rules.subjectColumns.length > 0) {
    parts.push(`Subjects: ${rules.subjectColumns.join(', ')}`);
  }
  for (const wr of rules.weeklyRules) {
    const blocksDesc = wr.timeBlocks
      .map((b) => `${b.label} ${b.startTime}-${b.endTime}${b.endDayOffset ? '(+1d)' : ''}`)
      .join('; ');
    parts.push(
      `Weeks ${wr.weekStart}-${wr.weekEnd}${wr.dailyStudyHours ? ` (${wr.dailyStudyHours}h/day)` : ''}: ${blocksDesc}`
    );
  }
  for (const brk of rules.breaks) {
    parts.push(
      `${brk.flexible ? 'Flexible Break' : 'Break'}: ${brk.title} ${brk.startTime}-${brk.endTime}`
    );
  }
  return parts.join('\n').slice(0, 2800);
}

export function mergeStructuredPdfPlans(
  plans: StructuredPdfPlan[],
  meta: {
    fileName: string;
    documentHash: string;
    analysisSource: StructuredPdfPlan['analysisSource'];
  }
): StructuredPdfPlan {
  const mergedRaw: Record<string, unknown> = {
    dailyPlans: plans.flatMap((p) => p.dailyPlans),
    weeklyPlans: plans.flatMap((p) => p.weeklyPlans),
    monthlyGoals: plans.flatMap((p) => p.monthlyGoals),
    roadmapMilestones: plans.flatMap((p) => p.roadmapMilestones ?? []),
    deadlines: plans.flatMap((p) => p.deadlines),
    breakPeriods: plans.flatMap((p) => p.breakPeriods),
    quotations: plans.flatMap((p) => p.quotations),
    warnings: plans.flatMap((p) => p.warnings),
    metadata: plans.find((p) => p.metadata)?.metadata ?? {},
  };

  return validateAndAuditStructuredPlan(mergedRaw, {
    fileName: meta.fileName,
    documentHash: meta.documentHash,
    analysisSource: meta.analysisSource,
    cached: plans.every((p) => Boolean(p.cached)),
  });
}

export async function analyzePdfInBatchesWithGemini(params: {
  fileName: string;
  documentHash: string;
  pages: ExtractedPdfPage[];
  globalRules: CanonicalGlobalRules;
  referenceDate: string;
  sourceFile: File | null;
  useMultimodal: boolean;
  authCreds: { accessToken: string | null; isGuest: boolean };
  batchSize?: number;
  signal?: AbortSignal;
  onProgress?: (completed: number, total: number) => void;
  fetchImpl?: typeof fetch;
}): Promise<GeminiPdfBatchResponse> {
  const fetchFn = params.fetchImpl ?? fetch;
  const batchSize = Math.max(1, Math.min(8, params.batchSize ?? 5));
  const globalRulesContext = serializeGlobalRulesContext(params.globalRules);

  let renderedSnapshots: PdfPageImagePayload[] = [];
  if (params.useMultimodal && params.sourceFile) {
    renderedSnapshots = await renderPdfPagesAsSnapshots(params.sourceFile, 6);
  }

  const pageBatches: ExtractedPdfPage[][] = [];
  if (params.pages.length > 0) {
    for (let i = 0; i < params.pages.length; i += batchSize) {
      pageBatches.push(params.pages.slice(i, i + batchSize));
    }
  } else {
    pageBatches.push([]);
  }

  const totalBatches = pageBatches.length;
  const succeededPlans: StructuredPdfPlan[] = [];
  const failedBatches: number[] = [];
  let fatalError: Error | null = null;

  for (let bIdx = 0; bIdx < totalBatches; bIdx++) {
    if (params.signal?.aborted) {
      const abortErr = new Error('Gemini analysis cancelled by user.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const batchPages = pageBatches[bIdx];
    const batchPageNums = new Set(batchPages.map((p) => p.pageNumber));
    const batchImages =
      bIdx === 0 && batchPages.length === 0
        ? renderedSnapshots
        : renderedSnapshots.filter((img) => batchPageNums.has(img.pageNumber));

    let attempt = 0;
    let batchSuccess = false;

    while (attempt < 2 && !batchSuccess) {
      attempt += 1;
      try {
        const res = await fetchFn('/api/pdf/analyze', {
          method: 'POST',
          headers: buildAuthHeaders(params.authCreds),
          signal: params.signal,
          body: JSON.stringify({
            fileName: params.fileName,
            documentHash: params.documentHash,
            referenceDate: params.referenceDate,
            pages: batchPages,
            pageImages: batchImages,
            globalRulesContext,
            batchIndex: bIdx,
            totalBatches,
          }),
        });

        const contentType = res.headers.get('content-type') ?? '';
        const rawText = await res.text().catch(() => '');
        const trimmed = rawText.trim();
        const isHtml =
          contentType.includes('text/html') ||
          /^<!doctype\s+html/i.test(trimmed) ||
          /^<html[\s>]/i.test(trimmed);

        let parsed: (StructuredPdfPlan & { error?: string }) | null = null;
        if (trimmed && !isHtml) {
          try {
            parsed = JSON.parse(trimmed) as StructuredPdfPlan & { error?: string };
          } catch {
            parsed = null;
          }
        }

        if (!res.ok) {
          const classified = classifyClientGeminiError(res.status, parsed?.error ?? trimmed);
          const err = new Error(classified.message) as Error & {
            kind?: GeminiPdfErrorKind;
            retryable?: boolean;
          };
          err.kind = classified.kind;
          err.retryable = classified.retryable;
          if (!classified.retryable || attempt >= 2) {
            throw err;
          }
          continue;
        }

        if (!parsed || isHtml) {
          const invalidErr = new Error('Gemini analysis returned an unexpected non-JSON response.');
          if (attempt >= 2) throw invalidErr;
          continue;
        }

        succeededPlans.push(parsed);
        batchSuccess = true;
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          throw err;
        }
        const retryable = Boolean((err as { retryable?: boolean })?.retryable);
        if (!retryable || attempt >= 2) {
          failedBatches.push(bIdx + 1);
          fatalError = err instanceof Error ? err : new Error(String(err));
          break;
        }
      }
    }

    params.onProgress?.(bIdx + 1, totalBatches);

    // If first batch failed with a fatal non-retryable error (403, 404, 429, missing key), abort remaining batches immediately
    if (!batchSuccess && fatalError) {
      const msgLower = fatalError.message.toLowerCase();
      if (
        msgLower.includes('not configured') ||
        msgLower.includes('403') ||
        msgLower.includes('404') ||
        msgLower.includes('429')
      ) {
        if (succeededPlans.length === 0) throw fatalError;
        break;
      }
    }
  }

  if (succeededPlans.length === 0) {
    throw fatalError ?? new Error('Gemini analysis did not succeed for any batch.');
  }

  const merged = mergeStructuredPdfPlans(succeededPlans, {
    fileName: params.fileName,
    documentHash: params.documentHash,
    analysisSource: params.useMultimodal ? 'gemini-multimodal' : 'gemini',
  });

  const partialCoverageWarning =
    failedBatches.length > 0
      ? `Partial AI coverage: ${succeededPlans.length}/${totalBatches} batches completed; batch(es) ${failedBatches.join(
          ', '
        )} failed and retained local extraction.`
      : null;

  return {
    plan: merged,
    completedBatches: succeededPlans.length,
    totalBatches,
    failedBatches,
    partialCoverageWarning,
  };
}
