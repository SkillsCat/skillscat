import type { ModelInputGuard } from './model-input';

/** Shared typed-question contract used by TypeSafe System One and OpenRouter Decisions. */
export const DEFAULT_TYPESAFE_MODEL = 'jev-1.16.0';
const DECISION_URLS = {
  typesafe: 'https://api.typesafe.ai/v1/systemone',
  openrouter: 'https://openrouter.ai/api/v1/decisions',
};
const DEFAULT_MAX_STATE_BYTES = 30_000;
const DEFAULT_MAX_BODY_BYTES = 60_000;
const LONG_CONTEXT_MAX_STATE_BYTES = 96_000;
const LONG_CONTEXT_MAX_BODY_BYTES = 140_000;
const OPENROUTER_LONG_CONTEXT_DECISION_PATTERNS = [
  /^~?perplexity\/(?:guardian|pplx-decider)/i,
  /^nvidia\/nemotron-3\.5-decision/i,
  /^~?typesafe\/jev-/i,
  /^subquadratic\//i,
  /^nace-ai\//i,
  /^upstage\/solar-decide/i,
  /^scaledown\/classify-/i,
  /^baseten\/(?:groundhog|bison)-/i,
  /^respan\/span-02/i,
  /^celeris\//i,
];

export interface DecisionEndpoint {
  provider: keyof typeof DECISION_URLS;
  model: string;
  apiKey: string;
  beforeRequest?: ModelInputGuard;
  maxStateBytes?: number;
  maxBodyBytes?: number;
}

export function resolveDecisionContextBudget(endpoint: DecisionEndpoint): {
  maxStateBytes: number;
  maxBodyBytes: number;
} {
  if (endpoint.maxStateBytes && endpoint.maxBodyBytes) {
    return {
      maxStateBytes: endpoint.maxStateBytes,
      maxBodyBytes: endpoint.maxBodyBytes,
    };
  }
  if (
    endpoint.provider === 'openrouter'
    && OPENROUTER_LONG_CONTEXT_DECISION_PATTERNS.some((pattern) => pattern.test(endpoint.model))
  ) {
    return {
      maxStateBytes: endpoint.maxStateBytes ?? LONG_CONTEXT_MAX_STATE_BYTES,
      maxBodyBytes: endpoint.maxBodyBytes ?? LONG_CONTEXT_MAX_BODY_BYTES,
    };
  }
  return {
    maxStateBytes: endpoint.maxStateBytes ?? DEFAULT_MAX_STATE_BYTES,
    maxBodyBytes: endpoint.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
  };
}
const TIMEOUT_MS = 15_000;
const DEFAULT_BACKOFF_MS = 60_000;

export class TypeSafeRateLimitError extends Error {
  constructor(readonly retryAfterMs: number) {
    super('Decision model is temporarily rate limited or overloaded');
    this.name = 'TypeSafeRateLimitError';
  }
}

export interface TypeSafeEnv {
  TYPESAFE_API_KEY?: string;
  TYPESAFE_MODEL?: string;
  KV: KVNamespace;
}

export interface NoulQuestion {
  type: 'noul';
  instructions: string;
  criteria?: { true: string; false: string };
}

export interface ScoreQuestion {
  type: 'score';
  instructions: string;
  criteria: string[];
}

type Question = NoulQuestion | ScoreQuestion;
export interface NoulAnswer { type: 'noul'; noul: number }
export interface ScoreAnswer {
  type: 'score';
  score: number;
  confidence: number;
  probabilities: Record<string, number>;
  legend: Record<string, string>;
}
type Answer<Q extends Question> = Q extends NoulQuestion ? NoulAnswer : ScoreAnswer;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isProbability(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function parseAnswer(value: unknown, question: Question): NoulAnswer | ScoreAnswer {
  if (!isRecord(value) || value.type !== question.type) {
    throw new Error('Decision model returned a missing or mismatched answer');
  }
  if (question.type === 'noul') {
    if (!isProbability(value.noul)) throw new Error('Decision model returned an invalid Noul probability');
    return { type: 'noul', noul: value.noul };
  }
  if (typeof value.score !== 'number' || !Number.isFinite(value.score)
    || value.score < 0 || value.score > question.criteria.length - 1
    || !isProbability(value.confidence) || !isRecord(value.probabilities) || !isRecord(value.legend)) {
    throw new Error('Decision model returned an invalid Score answer');
  }
  const probabilities: Record<string, number> = {};
  const legend: Record<string, string> = {};
  for (const [index, description] of question.criteria.entries()) {
    const probability = value.probabilities[index];
    if (!isProbability(probability) || value.legend[index] !== description) {
      throw new Error('Decision model returned an invalid Score distribution');
    }
    probabilities[index] = probability;
    legend[index] = description;
  }
  const sum = Object.values(probabilities).reduce((total, probability) => total + probability, 0);
  const mean = Object.entries(probabilities).reduce((total, [index, probability]) => total + Number(index) * probability, 0);
  // The live API rounds probabilities and the score independently to two
  // decimals. Account for accumulated rounding, including floating-point error,
  // without accepting missing levels or an unrelated score/distribution.
  const levelCount = question.criteria.length;
  const sumTolerance = levelCount * 0.005 + 1e-9;
  const meanTolerance = (1 + levelCount * (levelCount - 1) / 2) * 0.005 + 1e-9;
  if (Object.keys(value.probabilities).length !== question.criteria.length
    || Math.abs(sum - 1) > sumTolerance || Math.abs(mean - value.score) > meanTolerance) {
    throw new Error('Decision model returned an inconsistent Score distribution');
  }
  return { type: 'score', score: value.score, confidence: value.confidence, probabilities, legend };
}

function parseTokens(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('Decision model returned invalid token usage');
  }
  return value;
}

function retryAfterMs(headers: Headers): number {
  const raw = headers.get('retry-after');
  if (!raw) return DEFAULT_BACKOFF_MS;
  const seconds = Number(raw);
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(raw) - Date.now();
  return Number.isFinite(delay) && delay > 0 ? Math.max(DEFAULT_BACKOFF_MS, delay) : DEFAULT_BACKOFF_MS;
}

export function getJevEndpoint(env: TypeSafeEnv, beforeRequest?: ModelInputGuard): DecisionEndpoint | undefined {
  const apiKey = env.TYPESAFE_API_KEY?.trim();
  if (apiKey) return { provider: 'typesafe', apiKey, beforeRequest, model: env.TYPESAFE_MODEL?.trim() || DEFAULT_TYPESAFE_MODEL };
}

export async function evaluateWithJev<Q extends Record<string, Question>>(
  state: Record<string, unknown>, questions: Q, env: TypeSafeEnv, beforeRequest?: ModelInputGuard,
) {
  const endpoint = getJevEndpoint(env, beforeRequest);
  return endpoint ? evaluateDecisionQuestions(state, questions, env.KV, endpoint) : null;
}

export async function evaluateDecisionQuestions<Q extends Record<string, Question>>(
  state: Record<string, unknown>,
  questions: Q,
  kv: KVNamespace,
  endpoint: DecisionEndpoint,
): Promise<{
  model: string;
  answers: { [K in keyof Q]: Answer<Q[K]> };
  usage: { input_tokens: number; output_tokens: number; cost?: number };
} | null> {
  const { apiKey, model, provider } = endpoint;
  const namespace = provider === 'typesafe' ? 'typesafe' : 'openrouter:decisions';
  const pauseKey = `${namespace}:v1:paused_until:${model}`;
  const pausedUntil = Number(await kv.get(pauseKey));
  if (Number.isFinite(pausedUntil) && pausedUntil > Date.now()) {
    throw new TypeSafeRateLimitError(pausedUntil - Date.now());
  }

  const entries = Object.entries(questions);
  if (!entries.length || entries.some(([, question]) => question.type === 'score'
    && (question.criteria.length < 2 || question.criteria.length > 10))) {
    throw new Error('Invalid decision questions');
  }
  const { maxStateBytes, maxBodyBytes } = resolveDecisionContextBudget(endpoint);
  const stateJson = JSON.stringify(state);
  if (stateJson.length > maxStateBytes) return null;

  const questionJsons: string[] = new Array(entries.length);
  const questionPairs: string[] = new Array(entries.length);
  let longestQuestionChars = 0;
  for (let index = 0; index < entries.length; index += 1) {
    const [id, question] = entries[index];
    const qJson = JSON.stringify(question);
    questionJsons[index] = qJson;
    questionPairs[index] = `${JSON.stringify(id)}:${qJson}`;
    if (qJson.length > longestQuestionChars) {
      longestQuestionChars = qJson.length;
    }
  }

  const body = `{"model":${JSON.stringify(model)},"state":${stateJson},"questions":{${questionPairs.join(',')}}}`;
  if (body.length > maxBodyBytes) return null;

  // UTF-8 bytes are a conservative token upper bound (at most 3 UTF-8 bytes per
  // UTF-16 code unit). Never silently truncate evidence: larger inputs use the
  // existing fallback.
  if ((stateJson.length + longestQuestionChars) * 3 > maxStateBytes || body.length * 3 > maxBodyBytes) {
    const stateBytes = Buffer.byteLength(stateJson, 'utf8');
    if (stateBytes > maxStateBytes) return null;
    let longestQuestionBytes = 0;
    for (const qJson of questionJsons) {
      if (qJson.length * 3 <= longestQuestionBytes) continue;
      const qBytes = Buffer.byteLength(qJson, 'utf8');
      if (qBytes > longestQuestionBytes) {
        longestQuestionBytes = qBytes;
      }
    }
    if (stateBytes + longestQuestionBytes > maxStateBytes || Buffer.byteLength(body, 'utf8') > maxBodyBytes) {
      return null;
    }
  }

  await endpoint.beforeRequest?.();
  const response = await fetch(DECISION_URLS[provider], {
    method: 'POST',
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body,
  });
  if (!response.ok) {
    // Error bodies may echo private skill content or credentials. Never log them.
    if (response.status === 429 || response.status === 529) {
      const delay = retryAfterMs(response.headers);
      const until = Math.max(Date.now() + delay, Number(await kv.get(pauseKey)) || 0);
      await kv.put(pauseKey, String(until), { expirationTtl: Math.max(60, Math.ceil((until - Date.now()) / 1000)) });
      await response.body?.cancel();
      throw new TypeSafeRateLimitError(until - Date.now());
    }
    await response.body?.cancel();
    throw new Error(`${provider} decision request failed (HTTP ${response.status})`);
  }
  const payload: unknown = await response.json();
  if (!isRecord(payload) || typeof payload.model !== 'string' || !payload.model.trim()
    || !isRecord(payload.answers) || !isRecord(payload.usage)) {
    throw new Error('Decision model returned an invalid response');
  }
  const rawAnswers = payload.answers;
  const answers = Object.fromEntries(entries.map(([id, question]) => [id, parseAnswer(rawAnswers[id], question)])) as { [K in keyof Q]: Answer<Q[K]> };
  return {
    model: payload.model,
    answers,
    usage: {
      input_tokens: parseTokens(payload.usage.input_tokens),
      output_tokens: parseTokens(payload.usage.output_tokens),
      ...(typeof payload.usage.cost === 'number' && Number.isFinite(payload.usage.cost) && payload.usage.cost >= 0
        ? { cost: payload.usage.cost } : {}),
    },
  };
}
