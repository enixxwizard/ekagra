import {
  getConfiguredGeminiModels,
  recordGeminiFailure,
  recordGeminiSuccess,
} from './config';
import { classifyGeminiHttpError } from './errorClassifier';
import { getCachedDiscoveredModels } from './modelDiscovery';

export type AiTaskTier = 'lightweight' | 'standard' | 'complex';

export interface AiRateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
  remaining: number;
}

const rateLimitBuckets = new Map<string, number[]>();

export function checkAiRateLimit(
  scopeId: string,
  ip: string | undefined,
  bucket: 'pdf' | 'enhance' | 'eku' | 'research' | 'library' | 'diagnostics',
  maxRequests = 24,
  windowMs = 60_000
): AiRateLimitResult {
  const safeKey = `${bucket}:${scopeId}:${(ip || 'unknown').slice(0, 64)}`;
  const now = Date.now();
  const windowStart = now - windowMs;
  const existing = (rateLimitBuckets.get(safeKey) ?? []).filter((ts) => ts > windowStart);

  if (rateLimitBuckets.size > 500) {
    const oldestKey = rateLimitBuckets.keys().next().value;
    if (oldestKey) rateLimitBuckets.delete(oldestKey);
  }

  if (existing.length >= maxRequests) {
    const oldestInWindow = existing[0] ?? now;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldestInWindow + windowMs - now) / 1000));
    rateLimitBuckets.set(safeKey, existing);
    return {
      allowed: false,
      retryAfterSeconds,
      remaining: 0,
    };
  }

  existing.push(now);
  rateLimitBuckets.set(safeKey, existing);
  return {
    allowed: true,
    retryAfterSeconds: 0,
    remaining: Math.max(0, maxRequests - existing.length),
  };
}

export async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function selectModelsForTask(tier: AiTaskTier): {
  firstChoice: string;
  fallbackChoice: string;
  secondaryFallback: string | null;
} {
  const configured = getConfiguredGeminiModels();
  const discovered = getCachedDiscoveredModels();
  const primary = discovered.resolvedPrimary || configured.primaryModel;
  const lite = discovered.resolvedLite || configured.liteModel;

  const extraFlash = discovered.models.find(
    (m) =>
      m.freeTierAllowed &&
      m.name !== primary &&
      m.name !== lite &&
      /^gemini-3\.[5-9]-flash/i.test(m.name)
  )?.name ?? null;

  if (tier === 'lightweight') {
    return {
      firstChoice: lite,
      fallbackChoice: primary,
      secondaryFallback: extraFlash,
    };
  }
  return {
    firstChoice: primary,
    fallbackChoice: lite,
    secondaryFallback: extraFlash,
  };
}

export async function runWithFreeTierFallback<T>(
  fn: (modelName: string) => Promise<T>,
  timeoutMs = 15_000,
  tier: AiTaskTier = 'standard'
): Promise<{ result: T; modelUsed: string }> {
  const { firstChoice, fallbackChoice, secondaryFallback } = selectModelsForTask(tier);
  const attempts: Array<{ model: string; waitBeforeMs: number }> = [
    { model: firstChoice, waitBeforeMs: 0 },
  ];
  if (fallbackChoice !== firstChoice) {
    attempts.push({ model: fallbackChoice, waitBeforeMs: 150 });
  } else {
    attempts.push({ model: firstChoice, waitBeforeMs: 300 });
  }
  if (secondaryFallback && secondaryFallback !== firstChoice && secondaryFallback !== fallbackChoice) {
    attempts.push({ model: secondaryFallback, waitBeforeMs: 150 });
  }

  const perAttemptTimeoutMs =
    attempts.length > 1 ? Math.min(timeoutMs, 12_000) : timeoutMs;

  let lastError: unknown;
  for (let i = 0; i < attempts.length; i++) {
    const { model, waitBeforeMs } = attempts[i];
    if (waitBeforeMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitBeforeMs));
    }
    try {
      const attemptLimit = i === attempts.length - 1 ? timeoutMs : perAttemptTimeoutMs;
      const result = await withTimeout(fn(model), attemptLimit, `Gemini (${model})`);
      recordGeminiSuccess(model);
      return { result, modelUsed: model };
    } catch (err) {
      lastError = err;
      const classified = classifyGeminiHttpError(err);
      const shortErr =
        err instanceof Error ? err.message.replace(/\s+/g, ' ').slice(0, 140) : 'Unknown error';
      console.warn(
        `[Ekagra AI Brain] attempt ${i + 1}/${attempts.length} (${model}) failed [HTTP ${classified.status}]: ${shortErr}`
      );
      if (!classified.retryable || i === attempts.length - 1) {
        recordGeminiFailure(classified.category, classified.message);
        throw err;
      }
    }
  }

  throw lastError;
}

export function parseGeminiJsonObject(rawText: string): Record<string, unknown> {
  const trimmed = rawText.trim();
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenceMatch ? fenceMatch[1] : trimmed).trim();

  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const sliced = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
      if (sliced && typeof sliced === 'object' && !Array.isArray(sliced)) {
        return sliced as Record<string, unknown>;
      }
    }
  }

  throw new Error('Malformed JSON object in Gemini response');
}
