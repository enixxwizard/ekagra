import { GoogleGenAI } from '@google/genai';

export interface AiBrainStatus {
  geminiConfigured: boolean;
  misnamedViteKey: boolean;
  primaryModel: string;
  liteModel: string;
  paidProvidersRemoved: true;
  budgetMode: 'free_tier_only';
}

export type AiErrorCategory =
  | 'missing_key'
  | 'invalid_key'
  | 'quota_exhausted'
  | 'model_unavailable'
  | 'network_error'
  | 'upstream_error';

export const DEFAULT_PRIMARY_MODEL = 'gemini-4-hydrogen';
export const DEFAULT_LITE_MODEL = 'gemini-3.1-flash-lite';

export const FORBIDDEN_OR_PAID_MODEL_RE =
  /^(gpt-|claude-|o[134]-|gemini-(1\.0|1\.5|2\.0|2\.5)|gemini-4-(carbon|neon|argon)|.*-pro(-|$)|.*-image|.*-live|.*-tts|lyria-|genie-|gemini-omni)/i;

export interface AiRuntimeTelemetry {
  lastSuccessfulGeminiAt: string | null;
  lastSuccessfulGeminiModel: string | null;
  lastGeminiTestAt: string | null;
  lastGeminiTestOk: boolean | null;
  lastGeminiErrorCategory: AiErrorCategory | null;
  lastGeminiErrorMessage: string | null;
  lastSuccessfulTavilyAt: string | null;
  lastTavilyTestAt: string | null;
  lastTavilyTestOk: boolean | null;
  lastTavilyErrorCategory: AiErrorCategory | null;
  lastTavilyErrorMessage: string | null;
}

const telemetry: AiRuntimeTelemetry = {
  lastSuccessfulGeminiAt: null,
  lastSuccessfulGeminiModel: null,
  lastGeminiTestAt: null,
  lastGeminiTestOk: null,
  lastGeminiErrorCategory: null,
  lastGeminiErrorMessage: null,
  lastSuccessfulTavilyAt: null,
  lastTavilyTestAt: null,
  lastTavilyTestOk: null,
  lastTavilyErrorCategory: null,
  lastTavilyErrorMessage: null,
};

export function getAiRuntimeTelemetry(): AiRuntimeTelemetry {
  return { ...telemetry };
}

export function recordGeminiSuccess(modelUsed: string): void {
  telemetry.lastSuccessfulGeminiAt = new Date().toISOString();
  telemetry.lastSuccessfulGeminiModel = modelUsed;
  telemetry.lastGeminiErrorCategory = null;
  telemetry.lastGeminiErrorMessage = null;
}

export function recordGeminiFailure(category: AiErrorCategory, message: string): void {
  telemetry.lastGeminiErrorCategory = category;
  telemetry.lastGeminiErrorMessage = message;
}

export function recordGeminiTestResult(
  ok: boolean,
  category?: AiErrorCategory,
  message?: string
): void {
  telemetry.lastGeminiTestAt = new Date().toISOString();
  telemetry.lastGeminiTestOk = ok;
  if (ok) {
    telemetry.lastGeminiErrorCategory = null;
    telemetry.lastGeminiErrorMessage = null;
  } else if (category && message) {
    telemetry.lastGeminiErrorCategory = category;
    telemetry.lastGeminiErrorMessage = message;
  }
}

export function recordTavilySuccess(): void {
  telemetry.lastSuccessfulTavilyAt = new Date().toISOString();
  telemetry.lastTavilyErrorCategory = null;
  telemetry.lastTavilyErrorMessage = null;
}

export function recordTavilyFailure(category: AiErrorCategory, message: string): void {
  telemetry.lastTavilyErrorCategory = category;
  telemetry.lastTavilyErrorMessage = message;
}

export function recordTavilyTestResult(
  ok: boolean,
  category?: AiErrorCategory,
  message?: string
): void {
  telemetry.lastTavilyTestAt = new Date().toISOString();
  telemetry.lastTavilyTestOk = ok;
  if (ok) {
    telemetry.lastTavilyErrorCategory = null;
    telemetry.lastTavilyErrorMessage = null;
  } else if (category && message) {
    telemetry.lastTavilyErrorCategory = category;
    telemetry.lastTavilyErrorMessage = message;
  }
}

export function isFreeTierModelAllowed(modelName: string): boolean {
  const trimmed = modelName.trim();
  if (!trimmed) return false;
  if (FORBIDDEN_OR_PAID_MODEL_RE.test(trimmed)) return false;
  return /^[a-zA-Z0-9._-]{4,64}$/.test(trimmed);
}

export function sanitizeFreeTierModelName(raw: string | undefined, fallback: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return fallback;
  if (FORBIDDEN_OR_PAID_MODEL_RE.test(trimmed)) {
    console.warn(
      `[Ekagra AI Brain] Model "${trimmed}" is disabled in ₹0 free-tier mode; using "${fallback}".`
    );
    return fallback;
  }
  if (!/^[a-zA-Z0-9._-]{4,64}$/.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

export function getConfiguredGeminiModels(): { primaryModel: string; liteModel: string } {
  return {
    primaryModel: sanitizeFreeTierModelName(process.env.GEMINI_MODEL, DEFAULT_PRIMARY_MODEL),
    liteModel: sanitizeFreeTierModelName(process.env.GEMINI_LITE_MODEL, DEFAULT_LITE_MODEL),
  };
}

export function getGeminiSecretDiagnostics(): {
  configured: boolean;
  misnamedViteKey: boolean;
} {
  const apiKey = process.env.GEMINI_API_KEY?.trim() ?? '';
  const misnamedViteKey = Boolean(
    process.env.VITE_GEMINI_API_KEY?.trim() &&
      process.env.VITE_GEMINI_API_KEY?.trim() !== 'MY_GEMINI_API_KEY'
  );
  const isPlaceholder =
    !apiKey ||
    apiKey === 'MY_GEMINI_API_KEY' ||
    apiKey === 'YOUR_GEMINI_API_KEY' ||
    apiKey === 'your-api-key';
  if (misnamedViteKey && isPlaceholder) {
    console.warn(
      '[Ekagra AI Brain] VITE_GEMINI_API_KEY is set, but server-side Gemini requires GEMINI_API_KEY.'
    );
  }
  return {
    configured: !isPlaceholder,
    misnamedViteKey,
  };
}

export function getTavilySecretDiagnostics(): {
  configured: boolean;
  apiKey: string;
  misnamedViteKey: boolean;
} {
  const raw = process.env.TAVILY_API_KEY?.trim() ?? '';
  const misnamedViteKey = Boolean(
    process.env.VITE_TAVILY_API_KEY?.trim() &&
      process.env.VITE_TAVILY_API_KEY?.trim() !== 'MY_TAVILY_API_KEY'
  );
  const isPlaceholder =
    !raw ||
    raw === 'MY_TAVILY_API_KEY' ||
    raw === 'YOUR_TAVILY_API_KEY' ||
    raw === 'tvly-your-api-key';
  return {
    configured: !isPlaceholder,
    apiKey: isPlaceholder ? '' : raw,
    misnamedViteKey,
  };
}

export function getGeminiClient(): GoogleGenAI | null {
  const { configured } = getGeminiSecretDiagnostics();
  if (!configured) {
    return null;
  }
  const apiKey = process.env.GEMINI_API_KEY!.trim();
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

export function getAiBrainStatus(): AiBrainStatus {
  const { primaryModel, liteModel } = getConfiguredGeminiModels();
  const { configured, misnamedViteKey } = getGeminiSecretDiagnostics();
  return {
    geminiConfigured: configured,
    misnamedViteKey,
    primaryModel,
    liteModel,
    paidProvidersRemoved: true,
    budgetMode: 'free_tier_only',
  };
}
