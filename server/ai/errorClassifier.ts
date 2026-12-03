import type { AiErrorCategory } from './config';

export interface ClassifiedAiError {
  status: number;
  category: AiErrorCategory;
  message: string;
  retryable: boolean;
  modelNotFound?: boolean;
}

export function classifyGeminiHttpError(err: unknown): ClassifiedAiError {
  const errObj =
    err && typeof err === 'object' ? (err as { status?: unknown; code?: unknown }) : null;
  const numericStatus =
    typeof errObj?.status === 'number'
      ? errObj.status
      : typeof errObj?.code === 'number'
      ? errObj.code
      : null;
  const rawMessage = err instanceof Error ? err.message : String(err ?? 'Unknown Gemini error');
  const lower = rawMessage.toLowerCase();

  if (
    numericStatus === 401 ||
    numericStatus === 403 ||
    lower.includes('"code":401') ||
    lower.includes('"code":403') ||
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('api key expired') ||
    lower.includes('permission_denied') ||
    lower.includes('unauthenticated') ||
    lower.includes('invalid api key')
  ) {
    return {
      status: 403,
      category: 'invalid_key',
      message:
        'Configured GEMINI_API_KEY was rejected as invalid or unauthorized by Google Gemini. Verify GEMINI_API_KEY in Settings > Secrets.',
      retryable: false,
    };
  }
  if (
    numericStatus === 400 ||
    lower.includes('"code":400') ||
    lower.includes('invalid_argument') ||
    lower.includes('bad request')
  ) {
    return {
      status: 400,
      category: 'upstream_error',
      message: 'AI request format was rejected. Please review your input and retry.',
      retryable: false,
    };
  }
  if (
    numericStatus === 404 ||
    lower.includes('"code":404') ||
    lower.includes('not_found') ||
    lower.includes('is not found')
  ) {
    return {
      status: 404,
      category: 'model_unavailable',
      message: 'Configured Gemini model is unavailable on this API project.',
      retryable: true,
      modelNotFound: true,
    };
  }
  if (
    numericStatus === 429 ||
    lower.includes('"code":429') ||
    lower.includes('resource_exhausted') ||
    lower.includes('rate limit') ||
    lower.includes('quota')
  ) {
    return {
      status: 429,
      category: 'quota_exhausted',
      message: 'Gemini API quota or rate limit was exceeded. Please wait a moment or check quota.',
      retryable: true,
    };
  }
  if (
    numericStatus === 500 ||
    numericStatus === 502 ||
    numericStatus === 503 ||
    numericStatus === 504 ||
    lower.includes('"code":500') ||
    lower.includes('"code":502') ||
    lower.includes('"code":503') ||
    lower.includes('"code":504') ||
    lower.includes('unavailable') ||
    lower.includes('high demand') ||
    lower.includes('overloaded') ||
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('econnreset') ||
    lower.includes('econnrefused') ||
    lower.includes('enotfound') ||
    lower.includes('etimedout') ||
    lower.includes('network') ||
    lower.includes('socket hang up') ||
    lower.includes('fetch failed')
  ) {
    return {
      status: 503,
      category: 'network_error',
      message:
        'Could not reach the Gemini API due to a network, timeout, or temporary service outage.',
      retryable: true,
    };
  }

  return {
    status: 502,
    category: 'upstream_error',
    message: 'Gemini AI encountered an upstream error. Please retry.',
    retryable: true,
  };
}

export function classifyTavilyHttpError(status: number, bodyText = ''): ClassifiedAiError {
  const lower = bodyText.toLowerCase();
  if (status === 401 || status === 403 || lower.includes('unauthorized') || lower.includes('invalid api key')) {
    return {
      status: 403,
      category: 'invalid_key',
      message:
        'Configured TAVILY_API_KEY was rejected by Tavily. Verify TAVILY_API_KEY in server secrets.',
      retryable: false,
    };
  }
  if (status === 429 || status === 432 || status === 433 || lower.includes('credit') || lower.includes('limit') || lower.includes('quota')) {
    return {
      status: 429,
      category: 'quota_exhausted',
      message: 'Tavily API credits or rate limit reached for this billing period.',
      retryable: false,
    };
  }
  if (status >= 500) {
    return {
      status: 503,
      category: 'network_error',
      message: `Tavily service temporarily unavailable (HTTP ${status}).`,
      retryable: true,
    };
  }
  return {
    status: status >= 400 && status < 500 ? status : 502,
    category: 'upstream_error',
    message: `Tavily request failed (HTTP ${status}).`,
    retryable: false,
  };
}
