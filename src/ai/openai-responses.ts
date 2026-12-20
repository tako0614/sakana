import { finishModelCall, reserveModelCall, saveModelRates, type ModelReservation } from './cost.js';
import { arrayOf, isRecord, type ChatMessage, type JsonRecord, type ModelResponse, type ModelUsage,
  type ReasoningOptions, type ToolDefinition } from './types.js';

const MODEL = 'gpt-6-luna';
const ACCOUNTING_MODEL = `openai-api:${MODEL}`;
const URL = 'https://api.openai.com/v1/responses';
const LONG_CONTEXT_THRESHOLD = 272_000;
const MIN_COMPACT_THRESHOLD = 1_000;

// Standard tier ceiling, including the higher long-context rates and cache writes.
// https://developers.openai.com/api/docs/models/gpt-6-luna
const SHORT = { input: 0.10, cached: 0.01, cacheWrite: 0.125, output: 0.50 };
const LONG = { input: 0.20, cached: 0.02, cacheWrite: 0.25, output: 0.75 };
export type OpenAIServiceTier = 'default' | 'flex';

export interface OpenAIResponsesOptions {
  apiKey: string;
  signal?: AbortSignal;
  model?: typeof MODEL;
  serviceTier?: OpenAIServiceTier;
  maxPrice?: { prompt?: number; completion?: number } | null;
  messages: readonly ChatMessage[];
  tools?: readonly ToolDefinition[] | null;
  parallelToolCalls?: boolean;
  jsonOnly?: boolean;
  /** Rendered token count that triggers server-side context compaction. */
  compactThreshold?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
  deadlineAt?: number;
  reasoning?: ReasoningOptions;
  /** Accepted for compatibility with the V3 editor; reasoning models do not accept temperature. */
  temperature?: number;
  guildId?: string | null;
  role?: string;
  runId?: string | null;
  budgetId?: string | null;
  pauseOnBudgetLimit?: boolean;
  beforeSend?: () => unknown;
  consumeRequest?: (request: { model: string }) => unknown;
}

export class OpenAIResponsesError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  constructor(message: string, status = 0, options?: ErrorOptions & { retryAfterMs?: number; quotaExhausted?: boolean }) {
    super(message, options);
    this.status = status;
    this.retryable = !options?.quotaExhausted && (status === 0 || status === 408 || status === 429 || status >= 500);
    this.retryAfterMs = options?.retryAfterMs ?? 0;
  }
  readonly retryAfterMs: number;
}

function retryDelay(response: Response): number {
  const millis = response.headers?.get('retry-after-ms');
  if (millis && Number.isFinite(Number(millis))) return Math.max(0, Number(millis));
  const after = response.headers?.get('retry-after');
  if (!after) return 0;
  return Math.max(0, Number.isFinite(Number(after)) ? Number(after) * 1000 : Date.parse(after) - Date.now()) || 0;
}

function requestSignal(timeoutMs: number, deadlineAt: number): AbortSignal {
  if (Date.now() >= deadlineAt) throw new Error('AI request deadline exceeded');
  return AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, deadlineAt - Date.now())));
}

/** Only this adapter's wrapper can replay opaque OpenAI output items. */
function carriedOutput(message: ChatMessage): JsonRecord[] | null {
  const wrapper = arrayOf(message.reasoning_details).find(item => isRecord(item) &&
    item.type === 'openai.responses.output' && Array.isArray(item.items));
  return isRecord(wrapper) ? arrayOf(wrapper.items).filter(isRecord) : null;
}

function responseInput(messages: readonly ChatMessage[]): JsonRecord[] {
  const input: JsonRecord[] = [];
  for (const message of messages) {
    if (message.role === 'tool') {
      if (typeof message.tool_call_id !== 'string' || !message.tool_call_id)
        throw new Error('OpenAI tool output is missing a call id');
      input.push({ type: 'function_call_output', call_id: message.tool_call_id,
        output: typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? null) });
      continue;
    }
    if (message.role === 'assistant') {
      const prior = carriedOutput(message);
      if (prior) { input.push(...prior); continue; }
    }
    const role = message.role === 'system' ? 'developer' : message.role;
    if (!['developer', 'user', 'assistant'].includes(role)) throw new Error('Unsupported OpenAI input role');
    if (message.content !== undefined && message.content !== null)
      input.push({ role, content: Array.isArray(message.content) ? message.content.map((part: unknown) => {
        if (isRecord(part) && part.type === 'text' && typeof part.text === 'string')
          return { type: 'input_text', text: part.text };
        if (isRecord(part) && part.type === 'image_url' && isRecord(part.image_url) && typeof part.image_url.url === 'string')
          return { type: 'input_image', image_url: part.image_url.url, detail: part.image_url.detail ?? 'auto' };
        throw new Error('Unsupported OpenAI content part');
      }) : message.content });
    if (message.role === 'assistant') for (const call of arrayOf(message.tool_calls)) {
      if (!isRecord(call) || !isRecord(call.function) || typeof call.id !== 'string' ||
        typeof call.function.name !== 'string' || typeof call.function.arguments !== 'string')
        throw new Error('OpenAI input tool call is invalid');
      input.push({ type: 'function_call', call_id: call.id, name: call.function.name,
        arguments: call.function.arguments });
    }
  }
  return input;
}

function compactResponseInput(input: JsonRecord[]): JsonRecord[] {
  const boundary = input.findLastIndex(item => item.type === 'compaction' &&
    typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0);
  if (boundary < 0) return input;

  // A function result still needs its call in the explicit input even if the
  // compaction item carries the earlier reasoning. Keep the full history if a
  // compaction boundary falls between a call and its result.
  const suffix = input.slice(boundary);
  const calls = new Set<unknown>();
  for (const item of suffix) {
    if (item.type === 'function_call') calls.add(item.call_id);
    if (item.type === 'function_call_output' && !calls.has(item.call_id)) return input;
  }

  // Explicit developer instructions continue to govern each request.
  return [...input.slice(0, boundary).filter(item => item.role === 'developer'), ...suffix];
}

function replayableItem(item: JsonRecord): JsonRecord {
  if (!('created_by' in item)) return item;
  // The SDK's toResponseInputItems removes this output-only field before replay.
  const { created_by: _createdBy, ...input } = item;
  return input;
}

function normalizedUsage(value: unknown, serviceTier: unknown): { usage: ModelUsage; estimatedUsd?: number } {
  const raw = isRecord(value) ? value : {};
  const input = raw.input_tokens;
  const output = raw.output_tokens;
  const details = isRecord(raw.input_tokens_details) ? raw.input_tokens_details : {};
  const cached = details.cached_tokens;
  const valid = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0;
  const usage: ModelUsage = { prompt_tokens: valid(input) ? input : 0,
    completion_tokens: valid(output) ? output : 0, prompt_cache_hit_tokens: valid(cached) ? cached : 0 };
  if (isRecord(raw.output_tokens_details)) usage.completion_tokens_details = raw.output_tokens_details;
  if (!valid(input) || !valid(output) || (cached !== undefined && !valid(cached))) return { usage };
  const hits = Math.min(input, valid(cached) ? cached : 0);
  const rate = input > LONG_CONTEXT_THRESHOLD ? LONG : SHORT;
  // OpenAI returns token counts, not a bill or cache-write token count. Treat all
  // uncached tokens as writes for an intentionally conservative estimate.
  const estimatedUsd = ((input - hits) * rate.cacheWrite + hits * rate.cached + output * rate.output) *
    (serviceTier === 'flex' ? 0.5 : 1) / 1e6;
  usage.cost = estimatedUsd; // Runtime usage display; the ledger records this as estimated, never reported.
  return { usage, estimatedUsd };
}

function modelResponse(body: JsonRecord, usage: ModelUsage): ModelResponse {
  const output = arrayOf(body.output);
  if (!Array.isArray(body.output)) throw new OpenAIResponsesError('OpenAI response was invalid');
  const text: string[] = [];
  const toolCalls: JsonRecord[] = [];
  for (const item of output) {
    if (!isRecord(item)) throw new OpenAIResponsesError('OpenAI response was invalid');
    if (item.type === 'message') for (const part of arrayOf(item.content)) {
      if (isRecord(part) && part.type === 'output_text' && typeof part.text === 'string') text.push(part.text);
    }
    if (item.type === 'function_call') {
      if (typeof item.call_id !== 'string' || !item.call_id || typeof item.name !== 'string' ||
        typeof item.arguments !== 'string') throw new OpenAIResponsesError('OpenAI function call was invalid');
      toolCalls.push({ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } });
    }
  }
  const message: JsonRecord = { content: text.join(''), reasoning_details: [{ type: 'openai.responses.output', items: output }] };
  if (toolCalls.length) message.tool_calls = toolCalls;
  return { id: typeof body.id === 'string' ? body.id : undefined, model: MODEL, provider: 'openai-api',
    usage, choices: [{ message, finish_reason: toolCalls.length ? 'tool_calls' : 'stop' }] };
}

/** Stateless Responses transport. The runtime owns tool effects and durable checkpoints. */
export async function requestOpenAIResponses({ apiKey, model = MODEL, serviceTier = 'default', messages, tools = null, parallelToolCalls, jsonOnly = false,
  compactThreshold, signal: externalSignal, maxPrice, maxOutputTokens = 8000, timeoutMs = 120_000, deadlineAt = Infinity, reasoning,
  guildId = null, role = 'chat', runId = null, budgetId = null, pauseOnBudgetLimit, beforeSend, consumeRequest
}: OpenAIResponsesOptions): Promise<ModelResponse> {
  if (!apiKey?.trim()) throw new Error('OpenAI API key is not configured');
  if (model !== MODEL) throw new Error('Unsupported OpenAI model');
  if (serviceTier !== 'default' && serviceTier !== 'flex') throw new Error('Unsupported OpenAI service tier');
  if (!Number.isInteger(maxOutputTokens) || maxOutputTokens <= 0) throw new Error('Invalid OpenAI output token limit');
  if (compactThreshold !== undefined && (!Number.isSafeInteger(compactThreshold) || compactThreshold < MIN_COMPACT_THRESHOLD))
    throw new Error('Invalid OpenAI compaction threshold');
  const history = responseInput(messages);
  const input = (compactThreshold === undefined ? history : compactResponseInput(history)).map(replayableItem);
  if (jsonOnly && !/json/i.test(JSON.stringify(input))) input.unshift({ role: 'developer', content: 'Return a JSON object.' });
  const functions = tools?.map(tool => ({ type: 'function', name: tool.function.name, strict: false,
    ...(tool.function.description ? { description: tool.function.description } : {}),
    parameters: tool.function.parameters ?? { type: 'object', properties: {} } })) ?? [];
  if (maxPrice) {
    const rates = Buffer.byteLength(JSON.stringify({input, functions})) + 4096 > LONG_CONTEXT_THRESHOLD ? LONG : SHORT;
    const factor = serviceTier === 'flex' ? 0.5 : 1;
    if (rates.cacheWrite * factor > (maxPrice.prompt ?? Infinity) || rates.output * factor > (maxPrice.completion ?? Infinity))
      throw new Error('OpenAI model price exceeds configured limit');
  }
  // Reserve the Standard price. The returned service tier determines the estimate.
  const accountingModel = serviceTier === 'flex' ? ACCOUNTING_MODEL + ':flex' : ACCOUNTING_MODEL;
  saveModelRates(accountingModel, { ...LONG, reasoning: LONG.output, verifiedRoute: 'paid' });
  let reservation: ModelReservation | undefined;
  let ledgerData: unknown;
  let estimatedUsd: number | undefined;
  let sent = false;
  let noCharge = false;
  let status: string | undefined;
  try {
    reservation = reserveModelCall({ model: accountingModel, messages: input, tools: functions,
      outputTokens: maxOutputTokens, guildId, role, runId, budgetId, pauseOnLimit: pauseOnBudgetLimit });
    const timeout = requestSignal(timeoutMs, deadlineAt);
    const signal = externalSignal ? AbortSignal.any([externalSignal, timeout]) : timeout;
    signal.throwIfAborted();
    await beforeSend?.();
    await consumeRequest?.({ model: accountingModel });
    sent = true;
    let response: Response;
    try {
      response = await fetch(URL, { method: 'POST', redirect: 'error', signal, headers: {
        'content-type': 'application/json', authorization: `Bearer ${apiKey}`
      }, body: JSON.stringify({ model: MODEL, input, store: false, service_tier: serviceTier,
        include: ['reasoning.encrypted_content'],
        max_output_tokens: maxOutputTokens,
        ...(compactThreshold === undefined ? {} : { context_management: [{ type: 'compaction', compact_threshold: compactThreshold }] }),
        ...(functions.length ? { tools: functions, tool_choice: 'auto' } : {}),
        ...(parallelToolCalls === undefined ? {} : { parallel_tool_calls: parallelToolCalls }),
        ...(jsonOnly ? { text: { format: { type: 'json_object' } } } : {}),
        ...(reasoning ? { reasoning: { effort: reasoning.enabled === false ? 'none' : reasoning.effort ?? 'medium' } } : {})
      }) });
    } catch (cause) { throw new OpenAIResponsesError('OpenAI transport failed', 0, { cause }); }
    if (!response.ok) {
      noCharge = [400, 401, 402, 403, 404, 405, 413, 422, 429].includes(response.status);
      status = noCharge ? 'rejected' : undefined;
      if (response.status === 429) {
        const payload: unknown = await response.json().catch(() => null);
        const code = isRecord(payload) && isRecord(payload.error) ? payload.error.code : undefined;
        if (code === 'insufficient_quota' || code === 'billing_hard_limit_reached') {
          throw new OpenAIResponsesError('OpenAI quota exhausted', 429, { quotaExhausted: true });
        }
        throw new OpenAIResponsesError('OpenAI HTTP 429', 429, { retryAfterMs: retryDelay(response) });
      }
      throw new OpenAIResponsesError(`OpenAI HTTP ${response.status}`, response.status);
    }
    let raw: unknown;
    try { raw = await response.json(); }
    catch { throw new OpenAIResponsesError('OpenAI response was invalid'); }
    if (!isRecord(raw)) throw new OpenAIResponsesError('OpenAI response was invalid');
    const normalized = normalizedUsage(raw.usage, raw.service_tier);
    estimatedUsd = normalized.estimatedUsd;
    ledgerData = { id: raw.id, provider: 'openai-api', usage: normalized.usage &&
      { ...normalized.usage, cost: undefined,
        service_tier: ['default', 'flex', 'priority', 'scale'].includes(String(raw.service_tier)) ? raw.service_tier : undefined } };
    if (raw.status === 'incomplete' && isRecord(raw.incomplete_details) &&
      raw.incomplete_details.reason === 'max_output_tokens') throw new Error('AI output was truncated');
    if (raw.status !== 'completed') throw new OpenAIResponsesError('OpenAI response did not complete');
    return modelResponse(raw, normalized.usage);
  } catch (error) {
    if (!sent) { noCharge = true; status = 'cancelled'; }
    throw error;
  } finally {
    if (reservation) finishModelCall(reservation, ledgerData, { noCharge, status, estimatedUsd, pauseOnLimit: pauseOnBudgetLimit });
  }
}
