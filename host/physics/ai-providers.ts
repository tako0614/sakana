import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AiMessage,
  AiModelSpec,
  AiProviderKind,
  AiRequest,
  AiResponse,
  AiToolCall,
  AiUsage,
  DecisionAnswer,
  DecisionRequest,
  DecisionResponse,
} from './types.js';
import { toWellFormedUtf16 } from './prompt-guard.js';

/**
 * Pure AI Provider Wire Adapters (`host/physics/ai-providers.ts`).
 * Isolated HTTP adapters for OpenAI Responses, DeepSeek/OpenRouter/Local Chat Completions,
 * OpenAI Embeddings, and OpenRouter Decisions (Jev).
 */

export class PhysicsAiError extends Error {
  readonly status: number;
  readonly provider: AiProviderKind;
  readonly model: string;
  readonly retryable: boolean;
  readonly retryAfterMs: number;

  constructor(
    message: string,
    opts: { status?: number; provider: AiProviderKind; model: string; retryable?: boolean; retryAfterMs?: number; cause?: unknown },
  ) {
    super(message, { cause: opts.cause });
    this.status = opts.status ?? 0;
    this.provider = opts.provider;
    this.model = opts.model;
    this.retryable = opts.retryable ?? (this.status === 0 || this.status === 408 || this.status === 429 || this.status >= 500);
    this.retryAfterMs = opts.retryAfterMs ?? 0;
  }
}

export function deterministicLocalEmbed(text: string, dim = 64): number[] {
  const vec = new Float64Array(dim);
  const norm = text.toLowerCase().replace(/[\s\u3000]+/g, ' ').trim();
  if (!norm) return Array.from(vec);
  const addFeature = (feat: string, weight: number): void => {
    let h = 2166136261;
    for (let i = 0; i < feat.length; i++) {
      h ^= feat.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const idx = (h >>> 0) % dim;
    vec[idx] = (vec[idx] ?? 0) + ((h & 1) === 0 ? 1 : -1) * weight;
  };
  const compact = norm.replace(/\s+/g, '');
  for (let i = 0; i < compact.length; i++) {
    if (i + 2 <= compact.length) addFeature(`2:${compact.slice(i, i + 2)}`, 1.0);
    if (i + 3 <= compact.length) addFeature(`3:${compact.slice(i, i + 3)}`, 1.4);
  }
  for (const tok of norm.split(/[^a-z0-9ぁ-んァ-ヶ一-龠]+/).filter((t) => t.length >= 2)) {
    addFeature(`w:${tok}`, 2.0);
  }
  let magSq = 0;
  for (let i = 0; i < dim; i++) magSq += (vec[i] ?? 0) ** 2;
  const mag = Math.sqrt(magSq) || 1;
  return Array.from(vec, (v) => Math.round((v / mag) * 1e6) / 1e6);
}

export function readCredential(envName: string, credentialFile: string): string {
  const dir = process.env.CREDENTIALS_DIRECTORY;
  if (dir) {
    try {
      return readFileSync(join(dir, credentialFile), 'utf8').trim();
    } catch {
      // Fallback to env variable below.
    }
  }
  return (process.env[envName] ?? '').trim();
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function retryAfterMsFrom(response: Response): number {
  const ms = response.headers.get('retry-after-ms');
  if (ms && Number.isFinite(Number(ms))) return Math.max(0, Number(ms));
  const after = response.headers.get('retry-after');
  if (!after) return 0;
  const num = Number(after);
  if (Number.isFinite(num)) return Math.max(0, num * 1000);
  const parsed = Date.parse(after);
  return Number.isFinite(parsed) ? Math.max(0, parsed - Date.now()) : 0;
}

// USD per million standard short-context tokens. The cache fields are input subsets.
// https://developers.openai.com/api/docs/models/gpt-6-luna
export const LUNA_USD_PER_MILLION = { input: 0.10, read: 0.01, write: 0.125, output: 0.50 } as const;

export function estimateCostUsd(
  provider: AiProviderKind,
  model: string,
  promptTokens: number,
  completionTokens: number,
  cachedTokens: number,
  cacheWriteTokens = 0,
  serviceTier?: AiModelSpec['serviceTier'],
): number {
  const uncached = Math.max(0, promptTokens - cachedTokens);
  if (provider === 'local-mimic') return 0;
  if (provider === 'openrouter-decisions') return (uncached * 0.042 + cachedTokens * 0.01) / 1e6;
  if (provider === 'deepseek') {
    const isReasoner = model.includes('reasoner');
    return (uncached * (isReasoner ? 0.55 : 0.27) + cachedTokens * (isReasoner ? 0.14 : 0.07) + completionTokens * (isReasoner ? 2.19 : 1.10)) / 1e6;
  }
  if (provider === 'openai') {
    const isLong = promptTokens > 272_000;
    if (model === 'gpt-6-luna') {
      const rates = LUNA_USD_PER_MILLION;
      const written = Math.max(0, Math.min(uncached, cacheWriteTokens));
      const input = (uncached - written) * rates.input + written * rates.write + cachedTokens * rates.read;
      const standard = (input * (isLong ? 2 : 1) + completionTokens * rates.output * (isLong ? 1.5 : 1)) / 1e6;
      return serviceTier === 'flex' ? standard / 2 : standard;
    }
    return (uncached * (isLong ? 0.25 : 0.125) + cachedTokens * (isLong ? 0.02 : 0.01) + completionTokens * (isLong ? 0.75 : 0.50)) / 1e6;
  }
  return (uncached * 0.50 + cachedTokens * 0.10 + completionTokens * 1.50) / 1e6;
}

/**
 * Ensures tool calls and tool outputs match 1-to-1 so OpenAI Responses API
 * never throws HTTP 400 "No tool output found for function call".
 */
export function sanitizeToolConversation(messages: readonly AiMessage[]): AiMessage[] {
  const answeredIds = new Set<string>();
  for (const msg of messages) {
    if (msg.role === 'tool' && typeof msg.tool_call_id === 'string' && msg.tool_call_id) {
      answeredIds.add(msg.tool_call_id);
    }
  }
  const declaredIds = new Set<string>();
  const cleaned: AiMessage[] = [];
  for (const msg of messages) {
    if (msg.role === 'assistant' && msg.tool_calls?.length) {
      const matchedCalls = msg.tool_calls.filter((call) => answeredIds.has(call.id));
      for (const call of matchedCalls) declaredIds.add(call.id);
      if (matchedCalls.length === 0) {
        if (msg.content) cleaned.push({ role: 'assistant', content: msg.content });
        continue;
      }
      cleaned.push({
        role: 'assistant',
        content: msg.content,
        tool_calls: matchedCalls,
        ...(matchedCalls.length === msg.tool_calls.length && msg.reasoning_details ? { reasoning_details: msg.reasoning_details } : {}),
      });
      continue;
    }
    if (msg.role === 'tool') {
      if (!msg.tool_call_id || !declaredIds.has(msg.tool_call_id)) continue;
      cleaned.push(msg);
      continue;
    }
    cleaned.push(msg);
  }
  return cleaned;
}

/** Serializes JSON safely by replacing any lone UTF-16 surrogates (e.g. sliced emoji) so strict UTF-8 APIs never return HTTP 400. */
function safeJsonStringify(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === 'string' ? toWellFormedUtf16(v) : v));
}

export async function callOpenAIResponses(req: AiRequest, spec: AiModelSpec, signal: AbortSignal): Promise<AiResponse> {
  const apiKey = readCredential('OPENAI_API_KEY', 'openai-api-key');
  if (!apiKey) {
    throw new PhysicsAiError('OPENAI_API_KEY is not configured', { provider: 'openai', model: spec.model, retryable: false });
  }
  const url = `${(spec.baseUrl ?? 'https://api.openai.com/v1').replace(/\/$/, '')}/responses`;
  const cleanMessages = sanitizeToolConversation(req.messages);
  const input: Array<Record<string, unknown>> = [];
  let explicitCache = false;

  for (const msg of cleanMessages) {
    if (msg.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: msg.tool_call_id, output: msg.content ?? '' });
      continue;
    }
    if (msg.role === 'assistant' && msg.reasoning_details?.length) {
      const wrapper = msg.reasoning_details.find((item) => isRecord(item) && item.type === 'openai.responses.output' && Array.isArray(item.items));
      if (isRecord(wrapper) && Array.isArray(wrapper.items)) {
        for (const item of wrapper.items) {
          if (!isRecord(item)) continue;
          const { created_by: _ignored, ...replay } = item;
          input.push(replay);
        }
        continue;
      }
    }
    const role = msg.role === 'system' ? 'developer' : msg.role;
    if (msg.cachePrefixChars !== undefined) {
      const end = msg.cachePrefixChars;
      if (explicitCache || msg.role !== 'user' || !msg.content || msg.reportImages?.length ||
          !Number.isSafeInteger(end) || end <= 0 || end >= msg.content.length ||
          input.some(item => item.role !== 'developer')) throw new Error('Invalid shared input boundary');
      // No implicit writes after the shared part, including on subsequent tool turns.
      explicitCache = true;
      input.push({ role, content: [
        { type: 'input_text', text: msg.content.slice(0, end), prompt_cache_breakpoint: { mode: 'explicit' } },
        { type: 'input_text', text: msg.content.slice(end) },
      ] });
      continue;
    }
    if (msg.role === 'user' && msg.reportImages?.length) {
      if (req.domain !== 'police' || !['report_initial_adjudication', 'case_adjudication'].includes(req.role) ||
          msg.reportImages.length > 3 || msg.reportImages.some(image =>
            image.length > 3_000_000 || !/^data:image\/(png|jpeg|webp);base64,/.test(image))) {
        throw new Error('Invalid report image input');
      }
      input.push({ role, content: [
        { type: 'input_text', text: msg.content ?? '' },
        ...msg.reportImages.map(image_url => ({ type: 'input_image', image_url })),
      ] });
    } else if (msg.content !== null && msg.content !== '') input.push({ role, content: msg.content });
    if (msg.role === 'assistant' && msg.tool_calls?.length) {
      for (const call of msg.tool_calls) {
        input.push({ type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments });
      }
    }
  }
  if (req.jsonOnly && !/json/i.test(JSON.stringify(input))) {
    input.unshift({ role: 'developer', content: 'Return a valid JSON object.' });
  }

  const tools = (req.tools ?? []).map((t) => ({
    type: 'function',
    name: t.function.name,
    strict: false,
    ...(t.function.description ? { description: t.function.description } : {}),
    parameters: t.function.parameters,
  }));

  if (req.requiredTool !== undefined && !tools.some(tool => tool.name === req.requiredTool)) {
    throw new PhysicsAiError('Required function missing from the request', {
      provider: 'openai', model: spec.model, retryable: false,
    });
  }

  // OpenAI Responses API shares `max_output_tokens` across hidden reasoning tokens AND visible output.
  // Pad automatically when `reasoningEffort` is set so JSON/tool calls never starve into empty output.
  const requestedMax = req.maxOutputTokens ?? 4096;
  const reasoningPad =
    spec.reasoningEffort === 'high'
      ? 6000
      : spec.reasoningEffort === 'medium'
        ? 3000
        : spec.reasoningEffort === 'low'
          ? 1500
          : 0;
  const initialMaxOutputTokens = Math.min(32_768, requestedMax + reasoningPad);

  const executeOnce = async (maxOutputTokens: number): Promise<{ raw: Record<string, unknown>; text: string; toolCalls: AiToolCall[] }> => {
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: safeJsonStringify({
          model: spec.model,
          input,
          store: false,
          ...(spec.serviceTier === 'flex' ? { service_tier: 'flex' } : {}),
          ...(explicitCache ? { prompt_cache_options: { mode: 'explicit' } } : {}),
          include: ['reasoning.encrypted_content'],
          max_output_tokens: maxOutputTokens,
          ...(tools.length ? { tools, tool_choice: req.requiredTool ? { type: 'function', name: req.requiredTool } : 'auto',
            ...(req.parallelToolCalls === false ? { parallel_tool_calls: false } : {}) } : {}),
          ...(req.jsonOnly ? { text: { format: { type: 'json_object' } } } : {}),
          ...(spec.reasoningEffort ? { reasoning: { effort: spec.reasoningEffort } } : {}),
        }),
      });
    } catch (cause) {
      const isAborted = signal.aborted || (cause instanceof Error && (cause.name === 'AbortError' || cause.name === 'TimeoutError'));
      throw new PhysicsAiError('OpenAI transport failed', { provider: 'openai', model: spec.model, retryable: !isAborted, cause });
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const quota = /insufficient_quota|billing_hard_limit/i.test(errText);
      throw new PhysicsAiError(`OpenAI HTTP ${res.status}: ${errText.slice(0, 240)}`, {
        status: res.status,
        provider: 'openai',
        model: spec.model,
        retryable: !quota && (res.status === 408 || res.status === 429 || res.status >= 500),
        retryAfterMs: retryAfterMsFrom(res),
      });
    }

    let raw: unknown;
    try {
      raw = await res.json();
    } catch (cause) {
      throw new PhysicsAiError('OpenAI returned invalid JSON body', { provider: 'openai', model: spec.model, retryable: false, cause });
    }
    if (!isRecord(raw) || !Array.isArray(raw.output)) {
      throw new PhysicsAiError('OpenAI response payload invalid', { provider: 'openai', model: spec.model, retryable: false });
    }

    const textParts: string[] = [];
    const toolCalls: AiToolCall[] = [];
    for (const item of raw.output) {
      if (!isRecord(item)) continue;
      if (item.type === 'message' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (isRecord(part) && part.type === 'output_text' && typeof part.text === 'string') textParts.push(part.text);
        }
      } else if (item.type === 'function_call' && typeof item.call_id === 'string' && typeof item.name === 'string' && typeof item.arguments === 'string') {
        toolCalls.push({ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } });
      }
    }
    return { raw, text: textParts.join(''), toolCalls };
  };

  let attempt = await executeOnce(initialMaxOutputTokens);
  // If a reasoning model hit `status: "incomplete"` and starved JSON or emitted empty text, retry once with 2x budget.
  const needsIncompleteRetry = (): boolean => {
    if (attempt.raw.status !== 'incomplete') return false;
    if (attempt.toolCalls.length > 0) return false;
    const trimmed = attempt.text.trim();
    if (!trimmed) return true;
    if (req.jsonOnly) {
      try {
        JSON.parse(trimmed);
        return false;
      } catch {
        return true;
      }
    }
    return false;
  };
  if (req.retries !== 0 && needsIncompleteRetry() && initialMaxOutputTokens < 32_768 && !signal.aborted) {
    attempt = await executeOnce(Math.min(32_768, initialMaxOutputTokens * 2));
  }

  const { raw, text, toolCalls } = attempt;
  const rawUsage = isRecord(raw.usage) ? raw.usage : {};
  const promptTokens = typeof rawUsage.input_tokens === 'number' ? rawUsage.input_tokens : 0;
  const completionTokens = typeof rawUsage.output_tokens === 'number' ? rawUsage.output_tokens : 0;
  const details = isRecord(rawUsage.input_tokens_details) ? rawUsage.input_tokens_details : {};
  const cachedTokens = typeof details.cached_tokens === 'number' ? details.cached_tokens : 0;
  const writes = typeof details.cache_write_tokens === 'number' ? details.cache_write_tokens : 0;
  // Only book a discount if the provider confirms the actual processing tier.
  const tier = raw.service_tier === 'flex' ? 'flex' : undefined;
  return {
    id: typeof raw.id === 'string' ? raw.id : undefined,
    provider: 'openai',
    model: spec.model,
    text,
    toolCalls: raw.status === 'incomplete' ? [] : toolCalls,
    finishReason: raw.status === 'incomplete' ? 'length' : toolCalls.length > 0 ? 'tool_calls' : 'stop',
    usage: { promptTokens, completionTokens, cachedTokens, estimatedUsd: estimateCostUsd('openai', spec.model, promptTokens, completionTokens, cachedTokens, writes, tier) },
    reasoningDetails: [{ type: 'openai.responses.output', items: raw.output }],
  };
}

export async function callChatCompletions(
  provider: 'deepseek' | 'openrouter' | 'local-mimic',
  req: AiRequest,
  spec: AiModelSpec,
  signal: AbortSignal,
): Promise<AiResponse> {
  const apiKey =
    provider === 'deepseek'
      ? readCredential('DEEPSEEK_API_KEY', 'deepseek-api-key')
      : provider === 'openrouter'
        ? readCredential('OPENROUTER_API_KEY', 'openrouter-api-key')
        : '';
  if (provider !== 'local-mimic' && !apiKey) {
    throw new PhysicsAiError(`${provider.toUpperCase()} API key is not configured`, { provider, model: spec.model, retryable: false });
  }

  const defaultBase =
    provider === 'deepseek'
      ? 'https://api.deepseek.com/v1'
      : provider === 'openrouter'
        ? 'https://openrouter.ai/api/v1'
        : process.env.MIMIC_V35_URL ?? 'http://127.0.0.1:8771/v1';

  const url = `${(spec.baseUrl ?? defaultBase).replace(/\/$/, '')}/chat/completions`;
  const cleanMessages = sanitizeToolConversation(req.messages).map((m) => ({
    role: m.role,
    content: m.content ?? '',
    ...(m.tool_calls?.length ? { tool_calls: m.tool_calls } : {}),
    ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
  }));

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      body: safeJsonStringify({
        model: spec.model,
        messages: cleanMessages,
        stream: false,
        max_tokens: req.maxOutputTokens ?? 4096,
        ...(req.tools?.length ? { tools: req.tools, tool_choice: 'auto' } : {}),
        ...(req.jsonOnly ? { response_format: { type: 'json_object' } } : {}),
        ...(req.temperature !== undefined && !spec.model.includes('reasoner') ? { temperature: req.temperature } : {}),
      }),
    });
  } catch (cause) {
    const isAborted = signal.aborted || (cause instanceof Error && (cause.name === 'AbortError' || cause.name === 'TimeoutError'));
    throw new PhysicsAiError(`${provider} transport failed`, { provider, model: spec.model, retryable: !isAborted, cause });
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new PhysicsAiError(`${provider} HTTP ${res.status}: ${errText.slice(0, 240)}`, {
      status: res.status,
      provider,
      model: spec.model,
      retryable: res.status === 408 || res.status === 429 || res.status >= 500,
      retryAfterMs: retryAfterMsFrom(res),
    });
  }

  let raw: unknown;
  try {
    raw = await res.json();
  } catch (cause) {
    throw new PhysicsAiError(`${provider} returned invalid JSON body`, { provider, model: spec.model, retryable: false, cause });
  }
  if (!isRecord(raw) || !Array.isArray(raw.choices) || !isRecord(raw.choices[0])) {
    throw new PhysicsAiError(`${provider} response missing choices`, { provider, model: spec.model, retryable: false });
  }
  const choice = raw.choices[0];
  const message = isRecord(choice.message) ? choice.message : {};
  const text = typeof message.content === 'string' ? message.content : '';
  const toolCalls: AiToolCall[] = [];
  if (Array.isArray(message.tool_calls)) {
    for (const tc of message.tool_calls) {
      if (isRecord(tc) && typeof tc.id === 'string' && isRecord(tc.function) && typeof tc.function.name === 'string' && typeof tc.function.arguments === 'string') {
        toolCalls.push({ id: tc.id, type: 'function', function: { name: tc.function.name, arguments: tc.function.arguments } });
      }
    }
  }

  const rawUsage = isRecord(raw.usage) ? raw.usage : {};
  const promptTokens = typeof rawUsage.prompt_tokens === 'number' ? rawUsage.prompt_tokens : 0;
  const completionTokens = typeof rawUsage.completion_tokens === 'number' ? rawUsage.completion_tokens : 0;
  const details = isRecord(rawUsage.prompt_tokens_details) ? rawUsage.prompt_tokens_details : {};
  const cachedTokens = typeof details.cached_tokens === 'number' ? details.cached_tokens : typeof rawUsage.prompt_cache_hit_tokens === 'number' ? rawUsage.prompt_cache_hit_tokens : 0;
  const reportedCost = typeof rawUsage.cost === 'number' && Number.isFinite(rawUsage.cost) ? rawUsage.cost : null;
  const usage: AiUsage = {
    promptTokens,
    completionTokens,
    cachedTokens,
    estimatedUsd: reportedCost ?? estimateCostUsd(provider, spec.model, promptTokens, completionTokens, cachedTokens),
  };
  return {
    id: typeof raw.id === 'string' ? raw.id : undefined,
    provider,
    model: spec.model,
    text,
    toolCalls,
    finishReason: toolCalls.length > 0 ? 'tool_calls' : choice.finish_reason === 'length' ? 'length' : choice.finish_reason === 'stop' ? 'stop' : 'unknown',
    usage,
  };
}

export async function callOpenRouterDecisions(req: DecisionRequest): Promise<DecisionResponse> {
  const apiKey = readCredential('OPENROUTER_API_KEY', 'openrouter-api-key');
  if (!apiKey) {
    throw new PhysicsAiError('OPENROUTER_API_KEY is not configured for openrouter-decisions', {
      provider: 'openrouter-decisions',
      model: req.spec.model,
      retryable: false,
    });
  }
  const endpoint = req.spec.baseUrl?.trim() || 'https://openrouter.ai/api/v1/decisions';
  const bodyStr = safeJsonStringify({ model: req.spec.model, state: req.state, questions: req.questions });
  let res: Response | null = null;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= 2; attempt++) {
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: bodyStr,
        signal: AbortSignal.timeout(Math.max(2000, req.timeoutMs ?? 20_000)),
      });
      if (res.ok) break;
      const errBody = await res.text().catch(() => '');
      const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
      const retryMs = retryAfterMsFrom(res);
      lastErr = new PhysicsAiError(`OpenRouter Decisions HTTP ${res.status}: ${errBody.slice(0, 240)}`, {
        status: res.status,
        provider: 'openrouter-decisions',
        model: req.spec.model,
        retryable,
        retryAfterMs: retryMs,
      });
      if (!retryable || attempt === 2) throw lastErr;
      await new Promise((r) => setTimeout(r, Math.min(8_000, Math.max(retryMs, 400 * 2 ** attempt))));
    } catch (err) {
      if (err instanceof PhysicsAiError && !err.retryable) throw err;
      const isTimeout = err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
      if (isTimeout) throw err;
      lastErr = err;
      if (attempt === 2) throw err;
      await new Promise((r) => setTimeout(r, 400 * 2 ** attempt));
    }
  }
  if (!res || !res.ok) {
    throw lastErr ?? new PhysicsAiError('OpenRouter Decisions request failed', { provider: 'openrouter-decisions', model: req.spec.model });
  }

  let raw: {
    answers?: Record<string, Record<string, unknown>>;
    usage?: { input_tokens?: unknown; output_tokens?: unknown; cost?: unknown };
  };
  try {
    raw = (await res.json()) as typeof raw;
  } catch (cause) {
    throw new PhysicsAiError('OpenRouter Decisions returned invalid JSON', { provider: 'openrouter-decisions', model: req.spec.model, retryable: false, cause });
  }
  const answers: Record<string, DecisionAnswer> = {};
  for (const [qId, qSpec] of Object.entries(req.questions)) {
    const ans = raw.answers?.[qId];
    if ((req.role === 'citizen_ballot_jev' || req.role === 'citizen_ballot_jev_b') && qSpec.type === 'noul' &&
        (typeof ans?.noul !== 'number' || !Number.isFinite(ans.noul) || ans.noul < 0 || ans.noul > 1)) {
      throw new PhysicsAiError('Invalid citizen percentage', { provider: req.spec.provider, model: req.spec.model, retryable: false });
    }
    if (!ans) {
      if (qSpec.type === 'noul') {
        answers[qId] = { type: 'noul', noul: 0.5 };
      } else {
        const keys = Object.keys(qSpec.criteria);
        const neutralFallback = ['s_0', 'neutral', 'irrelevant', 'other', '0'].find((k) => Object.hasOwn(qSpec.criteria, k));
        if (neutralFallback) {
          const probs: Record<string, number> = {};
          for (const k of keys) probs[k] = k === neutralFallback ? 1 : 0;
          answers[qId] = { type: 'choice', choice: neutralFallback, probabilities: probs };
        } else {
          const u = keys.length > 0 ? 1 / keys.length : 0;
          const probs: Record<string, number> = {};
          for (const k of keys) probs[k] = u;
          answers[qId] = { type: 'choice', probabilities: probs };
        }
      }
      continue;
    }
    if (qSpec.type === 'noul' && typeof ans.noul === 'number' && Number.isFinite(ans.noul)) {
      answers[qId] = { type: 'noul', noul: Math.max(0, Math.min(1, ans.noul)) };
    } else if (qSpec.type === 'choice' && typeof ans.choice === 'string') {
      const probs: Record<string, number> = {};
      if (isRecord(ans.probabilities)) {
        for (const [k, v] of Object.entries(ans.probabilities)) {
          if (typeof v === 'number' && Number.isFinite(v)) probs[k] = Math.max(0, Math.min(1, v));
        }
      }
      answers[qId] = { type: 'choice', choice: ans.choice, probabilities: probs };
    }
  }
  const approxTokens = Math.ceil(Buffer.byteLength(bodyStr, 'utf8') / 3);
  const promptTokens =
    typeof raw.usage?.input_tokens === 'number' && Number.isFinite(raw.usage.input_tokens)
      ? raw.usage.input_tokens
      : approxTokens;
  const completionTokens =
    typeof raw.usage?.output_tokens === 'number' && Number.isFinite(raw.usage.output_tokens)
      ? raw.usage.output_tokens
      : 0;
  const reportedCost =
    typeof raw.usage?.cost === 'number' && Number.isFinite(raw.usage.cost) ? raw.usage.cost : null;
  return {
    provider: 'openrouter-decisions',
    model: req.spec.model,
    answers,
    usage: {
      promptTokens,
      completionTokens,
      cachedTokens: 0,
      estimatedUsd:
        reportedCost ?? estimateCostUsd('openrouter-decisions', req.spec.model, promptTokens, completionTokens, 0),
    },
  };
}
