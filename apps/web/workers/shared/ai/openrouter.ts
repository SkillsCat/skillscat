import type { OpenRouterResponse } from '../types';

const OPENROUTER_FREE_PAUSE_KEY = 'openrouter:free:paused_until';
const DEFAULT_OPENROUTER_FREE_PAUSE_MS = 15 * 60 * 1000;
const MAX_OPENROUTER_ERROR_LOG_CHARS = 1_000;
export const OPENROUTER_FREE_ROUTER_MODEL = 'openrouter/free';
export const DEFAULT_OPENROUTER_PAID_MODEL = 'deepseek/deepseek-v4.1-flash-1214';
export const HY_FLASH_MODEL = 'tencent/hy4.1-flash';

type OpenRouterJsonTask = 'classification' | 'security';

/**
 * Models known to support OpenAI-compatible JSON object mode, matched
 * case-insensitively.
 */
const JSON_OBJECT_MODEL_IDS = new Set([
  'deepseek/deepseek-v4-flash',
  'deepseek/deepseek-v4-flash-0731',
  'deepseek/deepseek-v4.1-flash',
  'deepseek/deepseek-v4.1-flash-1017',
  DEFAULT_OPENROUTER_PAID_MODEL,
  HY_FLASH_MODEL,
]);

/**
 * Preserve routing for explicit legacy Flash versions.
 */
const GMI_CLOUD_ROUTED_MODEL_IDS = new Set([
  'deepseek/deepseek-v4-flash',
  'deepseek/deepseek-v4-flash-0731',
  'deepseek/deepseek-v4.1-flash',
  'deepseek/deepseek-v4.1-flash-1017',
]);

export function getOpenRouterJsonGenerationOptions(
  model: string,
  task: OpenRouterJsonTask
): Record<string, unknown> {
  const options: Record<string, unknown> = {
    temperature: task === 'classification' ? 0.3 : 0.2,
  };

  if (JSON_OBJECT_MODEL_IDS.has(normalizeOpenRouterModelId(model).toLowerCase())) {
    options.response_format = { type: 'json_object' };
  }

  return options;
}

// Reserve short classification and summary budgets for the answer. The free
// router's retry stays compatible with providers that require reasoning.
export function shortOutputOptions(model: string, retry = false) {
  return !retry && [OPENROUTER_FREE_ROUTER_MODEL, DEFAULT_OPENROUTER_PAID_MODEL, HY_FLASH_MODEL].includes(model)
    ? { reasoning: { enabled: false } }
    : {};
}

/**
 * Compare all eligible endpoints by price, even across models. The default
 * partition would exhaust the first model before considering a cheaper one.
 */
export function getOpenRouterProviderRouting(model: string): Record<string, unknown> {
  const normalized = normalizeOpenRouterModelId(model).toLowerCase();
  if (normalized === DEFAULT_OPENROUTER_PAID_MODEL || normalized === HY_FLASH_MODEL) {
    return {
      provider: {
        sort: { by: 'price', partition: 'none' },
        allow_fallbacks: false,
      },
    };
  }
  if (!GMI_CLOUD_ROUTED_MODEL_IDS.has(normalized)) {
    return {};
  }

  return {
    provider: {
      order: ['GMICloud'],
      allow_fallbacks: true,
    },
  };
}

export function getOpenRouterFreePauseStore(
  env: { KV?: KVNamespace } | undefined
): KVNamespace | undefined {
  return env?.KV;
}

export class OpenRouterApiError extends Error {
  status: number;
  model: string;
  retryAfterMs: number | null;

  constructor(params: {
    model: string;
    status: number;
    message: string;
    retryAfterMs?: number | null;
  }) {
    super(params.message);
    this.name = 'OpenRouterApiError';
    this.status = params.status;
    this.model = params.model;
    this.retryAfterMs = params.retryAfterMs ?? null;
  }
}

// A provider error may arrive after the HTTP headers (even with status 200).
// Keep only the numeric code and retry guidance. Error bodies can echo inputs.
export async function readOpenRouterChat(response: Response, model: string) {
  const apiError = (status: number) => new OpenRouterApiError({
    model,
    status,
    retryAfterMs: parseOpenRouterRetryAfterMs(response.headers),
    message: `OpenRouter API error: ${status}`,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw apiError(response.status);
  }

  const payload = await response.json().catch(() => {
    throw new Error('OpenRouter returned invalid JSON');
  }) as (OpenRouterResponse & { error?: { code?: number } }) | null;
  if (payload?.error) {
    const code = payload.error.code;
    if (typeof code === 'number' && Number.isInteger(code) && code >= 400 && code <= 599) throw apiError(code);
    throw new Error('OpenRouter reported a generation error');
  }
  if (!Array.isArray(payload?.choices) || !payload.choices.length) {
    throw new Error('OpenRouter returned no choices');
  }
  if (payload.choices[0]?.finish_reason === 'error') throw new Error('OpenRouter generation failed');
  const content = extractOpenRouterTextContent(payload);
  if (!content && payload.choices[0]?.finish_reason === 'length') {
    throw new Error('OpenRouter returned no content before the output limit');
  }
  if (!content) throw new Error('OpenRouter returned no content');
  return { content, usage: payload.usage, model: payload.model, provider: payload.provider };
}

function extractOpenRouterTextContent(payload: OpenRouterResponse): string | null {
  const rawContent: unknown = payload.choices?.[0]?.message?.content;

  if (typeof rawContent === 'string') {
    const trimmed = rawContent.trim();
    return trimmed || null;
  }

  if (!Array.isArray(rawContent)) {
    return null;
  }

  const text = rawContent
    .map((part) => {
      if (typeof part === 'string') {
        return part;
      }

      if (!part || typeof part !== 'object') {
        return '';
      }

      const textPart = (part as { text?: unknown }).text;
      return typeof textPart === 'string' ? textPart : '';
    })
    .join('')
    .trim();

  return text || null;
}

export function formatOpenRouterErrorForLog(error: unknown): string {
  const rawMessage = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const normalizedMessage = rawMessage.replace(/\s+/g, ' ').trim();
  const message = normalizedMessage.length > MAX_OPENROUTER_ERROR_LOG_CHARS
    ? `${normalizedMessage.slice(0, MAX_OPENROUTER_ERROR_LOG_CHARS)}...`
    : normalizedMessage;

  return JSON.stringify({
    ...(error instanceof OpenRouterApiError
      ? {
          model: error.model,
          status: error.status,
          retryAfterMs: error.retryAfterMs,
        }
      : {}),
    error: message,
  });
}

export function isOpenRouterFreeModel(model: string): boolean {
  const normalized = normalizeOpenRouterModelId(model);
  return normalized === OPENROUTER_FREE_ROUTER_MODEL || normalized.endsWith(':free');
}

export function normalizeOpenRouterModelId(model: string): string {
  const normalized = model.trim();
  if (normalized === 'openrouter:free') return OPENROUTER_FREE_ROUTER_MODEL;
  if (
    normalized === 'deepseek-flash' ||
    normalized === 'deepseek-v4-flash' ||
    normalized === 'deepseek-v4.1-flash' ||
    normalized === 'deepseek-v4.1-flash-1214'
  ) {
    return DEFAULT_OPENROUTER_PAID_MODEL;
  }
  return normalized;
}

export function getDefaultOpenRouterFreeModel(): string {
  return OPENROUTER_FREE_ROUTER_MODEL;
}

export function getDefaultOpenRouterFreeModels(): string[] {
  return [getDefaultOpenRouterFreeModel()];
}

export function resolveOpenRouterFreeModelCandidates(
  primaryModel: string | undefined,
  additionalModels: string | undefined
): string[] {
  // Old Wrangler files put paid IDs in both free settings. Never let those
  // bypass the free route, even when no other model was configured.
  const configured = [primaryModel || '', ...(additionalModels || '').split(',')]
    .map(normalizeOpenRouterModelId)
    .filter(isOpenRouterFreeModel);

  return configured.length > 0
    ? Array.from(new Set(configured))
    : getDefaultOpenRouterFreeModels();
}

export function parseOpenRouterRetryAfterMs(headers: Headers): number | null {
  const value = headers.get('retry-after');
  if (!value) return null;

  const seconds = Number.parseInt(value, 10);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }

  const timestamp = Date.parse(value);
  if (Number.isFinite(timestamp)) {
    return Math.max(15_000, timestamp - Date.now());
  }

  return null;
}

export function isOpenRouterFreePauseError(error: unknown): error is OpenRouterApiError {
  return error instanceof OpenRouterApiError && error.status === 429 && isOpenRouterFreeModel(error.model);
}

export async function getOpenRouterFreePauseUntil(
  kv: KVNamespace | undefined,
  now: number = Date.now()
): Promise<number | null> {
  if (!kv) return null;

  const raw = await kv.get(OPENROUTER_FREE_PAUSE_KEY);
  const until = Number.parseInt(raw || '', 10);
  if (!Number.isFinite(until) || until <= now) {
    return null;
  }

  return until;
}

export async function pauseOpenRouterFreeModels(
  kv: KVNamespace | undefined,
  params: {
    now?: number;
    retryAfterMs?: number | null;
  } = {}
): Promise<number> {
  const now = params.now ?? Date.now();
  const pauseMs = params.retryAfterMs && params.retryAfterMs > 0
    ? params.retryAfterMs
    : DEFAULT_OPENROUTER_FREE_PAUSE_MS;
  const pauseUntil = now + pauseMs;

  if (kv) {
    const currentPauseUntil = await getOpenRouterFreePauseUntil(kv, now);
    if (currentPauseUntil && currentPauseUntil >= pauseUntil) {
      return currentPauseUntil;
    }

    const ttlSeconds = Math.max(60, Math.ceil(pauseMs / 1000));
    await kv.put(OPENROUTER_FREE_PAUSE_KEY, String(pauseUntil), {
      expirationTtl: ttlSeconds,
    });
  }

  return pauseUntil;
}
