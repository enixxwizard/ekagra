import type { Model } from '@google/genai';
import {
  type AiErrorCategory,
  getConfiguredGeminiModels,
  getGeminiClient,
  getGeminiSecretDiagnostics,
  isFreeTierModelAllowed,
  recordGeminiTestResult,
} from './config';
import { classifyGeminiHttpError } from './errorClassifier';

export interface DiscoveredGeminiModel {
  name: string;
  displayName: string;
  supportsGenerateContent: boolean;
  freeTierAllowed: boolean;
  inputTokenLimit: number | null;
  outputTokenLimit: number | null;
}

export interface GeminiVerificationResult {
  ok: boolean;
  configured: boolean;
  model: string;
  liteModel: string;
  discoveredModels: DiscoveredGeminiModel[];
  resolvedPrimaryModel: string;
  resolvedLiteModel: string;
  checkedAt: string;
  category?: AiErrorCategory;
  error?: string;
}

const DISCOVERY_CACHE_TTL_MS = 30 * 60 * 1000;
let discoveryCache: {
  expiresAt: number;
  models: DiscoveredGeminiModel[];
  resolvedPrimary: string;
  resolvedLite: string;
} | null = null;

function normalizeModelId(rawName: string | undefined): string {
  if (!rawName) return '';
  return rawName.replace(/^models\//i, '').trim();
}

function toDiscoveredModel(m: Model): DiscoveredGeminiModel | null {
  const name = normalizeModelId(m.name);
  if (!name) return null;
  const actions = Array.isArray(m.supportedActions) ? m.supportedActions : [];
  const supportsGenerateContent =
    actions.length === 0 || actions.some((a) => a.toLowerCase().includes('generatecontent'));
  return {
    name,
    displayName: (m.displayName || name).trim(),
    supportsGenerateContent,
    freeTierAllowed: isFreeTierModelAllowed(name) && supportsGenerateContent,
    inputTokenLimit: typeof m.inputTokenLimit === 'number' ? m.inputTokenLimit : null,
    outputTokenLimit: typeof m.outputTokenLimit === 'number' ? m.outputTokenLimit : null,
  };
}

function chooseBestFreeTierFallbacks(
  discovered: DiscoveredGeminiModel[],
  configuredPrimary: string,
  configuredLite: string
): { resolvedPrimary: string; resolvedLite: string } {
  const eligible = discovered.filter((m) => m.freeTierAllowed);
  if (eligible.length === 0) {
    return {
      resolvedPrimary: configuredPrimary,
      resolvedLite: configuredLite,
    };
  }

  const eligibleNames = new Set(eligible.map((m) => m.name));
  const preferredPrimaryOrder = [
    configuredPrimary,
    'gemini-4-hydrogen',
    'gemini-3-flash-preview',
  ];
  const preferredLiteOrder = [
    configuredLite,
    'gemini-3.1-flash-lite',
  ];

  const resolvedPrimary =
    preferredPrimaryOrder.find((n) => eligibleNames.has(n)) ??
    eligible.find((m) => !m.name.includes('lite'))?.name ??
    eligible[0].name;

  const resolvedLite =
    preferredLiteOrder.find((n) => eligibleNames.has(n)) ??
    eligible.find((m) => m.name.includes('lite'))?.name ??
    resolvedPrimary;

  return { resolvedPrimary, resolvedLite };
}

export async function discoverAvailableFreeTierModels(
  forceRefresh = false
): Promise<{
  models: DiscoveredGeminiModel[];
  resolvedPrimary: string;
  resolvedLite: string;
} | null> {
  const { primaryModel, liteModel } = getConfiguredGeminiModels();
  if (!forceRefresh && discoveryCache && Date.now() < discoveryCache.expiresAt) {
    return {
      models: discoveryCache.models,
      resolvedPrimary: discoveryCache.resolvedPrimary,
      resolvedLite: discoveryCache.resolvedLite,
    };
  }

  const ai = getGeminiClient();
  if (!ai) return null;

  try {
    const pager = await Promise.race([
      ai.models.list({ config: { pageSize: 50 } }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Gemini models.list timed out after 8000ms')), 8000)
      ),
    ]);

    const discovered: DiscoveredGeminiModel[] = [];
    for (const raw of pager.page ?? []) {
      const converted = toDiscoveredModel(raw);
      if (converted && converted.supportsGenerateContent) {
        discovered.push(converted);
      }
    }

    const { resolvedPrimary, resolvedLite } = chooseBestFreeTierFallbacks(
      discovered,
      primaryModel,
      liteModel
    );

    const eligibleList = discovered.filter((m) => m.freeTierAllowed).slice(0, 12);
    discoveryCache = {
      expiresAt: Date.now() + DISCOVERY_CACHE_TTL_MS,
      models: eligibleList,
      resolvedPrimary,
      resolvedLite,
    };

    return {
      models: eligibleList,
      resolvedPrimary,
      resolvedLite,
    };
  } catch {
    return null;
  }
}

export function getCachedDiscoveredModels(): {
  models: DiscoveredGeminiModel[];
  resolvedPrimary: string;
  resolvedLite: string;
} {
  const { primaryModel, liteModel } = getConfiguredGeminiModels();
  if (discoveryCache && Date.now() < discoveryCache.expiresAt) {
    return {
      models: discoveryCache.models,
      resolvedPrimary: discoveryCache.resolvedPrimary,
      resolvedLite: discoveryCache.resolvedLite,
    };
  }
  return {
    models: [],
    resolvedPrimary: primaryModel,
    resolvedLite: liteModel,
  };
}

export async function verifyGeminiModelConnection(
  forceRefresh = false
): Promise<GeminiVerificationResult> {
  const { primaryModel, liteModel } = getConfiguredGeminiModels();
  const { configured, misnamedViteKey } = getGeminiSecretDiagnostics();
  const ai = getGeminiClient();
  const checkedAt = new Date().toISOString();

  if (!configured || !ai) {
    const errMsg = misnamedViteKey
      ? 'VITE_GEMINI_API_KEY is set instead of server-side GEMINI_API_KEY.'
      : 'GEMINI_API_KEY is not configured on the server (Settings > Secrets).';
    recordGeminiTestResult(false, 'missing_key', errMsg);
    return {
      ok: false,
      configured: false,
      model: primaryModel,
      liteModel,
      discoveredModels: [],
      resolvedPrimaryModel: primaryModel,
      resolvedLiteModel: liteModel,
      checkedAt,
      category: 'missing_key',
      error: errMsg,
    };
  }

  try {
    // Prefer models.list() discovery first; fallback to models.get() if list returns empty
    const discovered = await discoverAvailableFreeTierModels(forceRefresh);
    const targetModel = discovered?.resolvedPrimary || primaryModel;

    await Promise.race([
      ai.models.get({ model: targetModel }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`Gemini models.get (${targetModel}) timed out`)), 10_000)
      ),
    ]);

    recordGeminiTestResult(true);
    return {
      ok: true,
      configured: true,
      model: primaryModel,
      liteModel,
      discoveredModels: discovered?.models ?? [],
      resolvedPrimaryModel: targetModel,
      resolvedLiteModel: discovered?.resolvedLite || liteModel,
      checkedAt,
    };
  } catch (err) {
    const classified = classifyGeminiHttpError(err);
    recordGeminiTestResult(false, classified.category, classified.message);
    return {
      ok: false,
      configured: true,
      model: primaryModel,
      liteModel,
      discoveredModels: [],
      resolvedPrimaryModel: primaryModel,
      resolvedLiteModel: liteModel,
      checkedAt,
      category: classified.category,
      error: classified.message,
    };
  }
}
