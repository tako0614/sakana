import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PolityStorage } from './storage.js';
import type {
  AiMessage,
  AiModelSpec,
  AiProviderKind,
  AiRequest,
  AiResponse,
  AiToolCall,
  AiUsage,
} from './types.js';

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

export type TestAiRequester = (request: AiRequest) => Promise<AiResponse>;
let testRequester: TestAiRequester | null = null;

export function setPhysicsAiRequesterForTests(fn: TestAiRequester | null): void {
  testRequester = fn;
}

function readCredential(envName: string, credentialFile: string): string {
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function retryAfterMsFrom(response: Response): number {
  const ms = response.headers.get('retry-after-ms');
  if (ms && Number.isFinite(Number(ms))) return Math.max(0, Number(ms));
  const after = response.headers.get('retry-after');
  if (!after) return 0;
  const num = Number(after);
  if (Number.isFinite(num)) return Math.max(0, num * 1000);
  const parsed = Date.parse(after);
  return Number.isFinite(parsed) ? Math.max(0, parsed - Date.now()) : 0;
}

function estimateCostUsd(provider: AiProviderKind, model: string, promptTokens: number, completionTokens: number, cachedTokens: number): number {
  const uncached = Math.max(0, promptTokens - cachedTokens);
  if (provider === 'local-mimic') return 0;
  if (provider === 'deepseek') {
    const isReasoner = model.includes('reasoner');
    const inRate = isReasoner ? 0.55 : 0.27;
    const cacheRate = isReasoner ? 0.14 : 0.07;
    const outRate = isReasoner ? 2.19 : 1.10;
    return (uncached * inRate + cachedTokens * cacheRate + completionTokens * outRate) / 1e6;
  }
  if (provider === 'openai') {
    const isLong = promptTokens > 272_000;
    const inRate = isLong ? 0.25 : 0.125;
    const cacheRate = isLong ? 0.02 : 0.01;
    const outRate = isLong ? 0.75 : 0.50;
    return (uncached * inRate + cachedTokens * cacheRate + completionTokens * outRate) / 1e6;
  }
  // OpenRouter conservative fallback when usage.cost is absent.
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
        if (msg.content) {
          cleaned.push({ role: 'assistant', content: msg.content });
        }
        continue;
      }
      cleaned.push({
        role: 'assistant',
        content: msg.content,
        tool_calls: matchedCalls,
        // Drop carried raw output if tool calls were trimmed so replay stays 1-to-1.
        ...(matchedCalls.length === msg.tool_calls.length && msg.reasoning_details
          ? { reasoning_details: msg.reasoning_details }
          : {}),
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

async function callOpenAIResponses(req: AiRequest, spec: AiModelSpec, signal: AbortSignal): Promise<AiResponse> {
  const apiKey = readCredential('OPENAI_API_KEY', 'openai-api-key');
  if (!apiKey) {
    throw new PhysicsAiError('OPENAI_API_KEY is not configured', { provider: 'openai', model: spec.model, retryable: false });
  }
  const url = `${(spec.baseUrl ?? 'https://api.openai.com/v1').replace(/\/$/, '')}/responses`;
  const cleanMessages = sanitizeToolConversation(req.messages);
  const input: Array<Record<string, unknown>> = [];

  for (const msg of cleanMessages) {
    if (msg.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: msg.tool_call_id,
        output: msg.content ?? '',
      });
      continue;
    }
    if (msg.role === 'assistant' && msg.reasoning_details?.length) {
      const wrapper = msg.reasoning_details.find(
        (item) => isRecord(item) && item.type === 'openai.responses.output' && Array.isArray(item.items),
      );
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
    if (msg.content !== null && msg.content !== '') {
      input.push({ role, content: msg.content });
    }
    if (msg.role === 'assistant' && msg.tool_calls?.length) {
      for (const call of msg.tool_calls) {
        input.push({
          type: 'function_call',
          call_id: call.id,
          name: call.function.name,
          arguments: call.function.arguments,
        });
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

  const body: Record<string, unknown> = {
    model: spec.model,
    input,
    store: false,
    include: ['reasoning.encrypted_content'],
    max_output_tokens: req.maxOutputTokens ?? 4096,
    ...(tools.length ? { tools, tool_choice: 'auto' } : {}),
    ...(req.jsonOnly ? { text: { format: { type: 'json_object' } } } : {}),
    ...(spec.reasoningEffort ? { reasoning: { effort: spec.reasoningEffort } } : {}),
  };

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
    });
  } catch (cause) {
    throw new PhysicsAiError('OpenAI transport failed', { provider: 'openai', model: spec.model, retryable: true, cause });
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

  const raw: unknown = await res.json();
  if (!isRecord(raw) || !Array.isArray(raw.output)) {
    throw new PhysicsAiError('OpenAI response payload invalid', { provider: 'openai', model: spec.model, retryable: false });
  }

  const textParts: string[] = [];
  const toolCalls: AiToolCall[] = [];
  for (const item of raw.output) {
    if (!isRecord(item)) continue;
    if (item.type === 'message' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (isRecord(part) && part.type === 'output_text' && typeof part.text === 'string') {
          textParts.push(part.text);
        }
      }
    } else if (
      item.type === 'function_call' &&
      typeof item.call_id === 'string' &&
      typeof item.name === 'string' &&
      typeof item.arguments === 'string'
    ) {
      toolCalls.push({
        id: item.call_id,
        type: 'function',
        function: { name: item.name, arguments: item.arguments },
      });
    }
  }

  const rawUsage = isRecord(raw.usage) ? raw.usage : {};
  const promptTokens = typeof rawUsage.input_tokens === 'number' ? rawUsage.input_tokens : 0;
  const completionTokens = typeof rawUsage.output_tokens === 'number' ? rawUsage.output_tokens : 0;
  const details = isRecord(rawUsage.input_tokens_details) ? rawUsage.input_tokens_details : {};
  const cachedTokens = typeof details.cached_tokens === 'number' ? details.cached_tokens : 0;
  const usage: AiUsage = {
    promptTokens,
    completionTokens,
    cachedTokens,
    estimatedUsd: estimateCostUsd('openai', spec.model, promptTokens, completionTokens, cachedTokens),
  };

  return {
    id: typeof raw.id === 'string' ? raw.id : undefined,
    provider: 'openai',
    model: spec.model,
    text: textParts.join(''),
    toolCalls,
    finishReason: toolCalls.length > 0 ? 'tool_calls' : raw.status === 'incomplete' ? 'length' : 'stop',
    usage,
    reasoningDetails: [{ type: 'openai.responses.output', items: raw.output }],
  };
}

async function callChatCompletions(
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
    throw new PhysicsAiError(`${provider.toUpperCase()} API key is not configured`, {
      provider,
      model: spec.model,
      retryable: false,
    });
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

  const body: Record<string, unknown> = {
    model: spec.model,
    messages: cleanMessages,
    stream: false,
    max_tokens: req.maxOutputTokens ?? 4096,
    ...(req.tools?.length ? { tools: req.tools, tool_choice: 'auto' } : {}),
    ...(req.jsonOnly ? { response_format: { type: 'json_object' } } : {}),
    ...(req.temperature !== undefined && !spec.model.includes('reasoner') ? { temperature: req.temperature } : {}),
  };

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      signal,
      headers: {
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify(body),
    });
  } catch (cause) {
    throw new PhysicsAiError(`${provider} transport failed`, { provider, model: spec.model, retryable: true, cause });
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

  const raw: unknown = await res.json();
  if (!isRecord(raw) || !Array.isArray(raw.choices) || !isRecord(raw.choices[0])) {
    throw new PhysicsAiError(`${provider} response missing choices`, { provider, model: spec.model, retryable: false });
  }
  const choice = raw.choices[0];
  const message = isRecord(choice.message) ? choice.message : {};
  const text = typeof message.content === 'string' ? message.content : '';
  const toolCalls: AiToolCall[] = [];
  if (Array.isArray(message.tool_calls)) {
    for (const tc of message.tool_calls) {
      if (
        isRecord(tc) &&
        typeof tc.id === 'string' &&
        isRecord(tc.function) &&
        typeof tc.function.name === 'string' &&
        typeof tc.function.arguments === 'string'
      ) {
        toolCalls.push({
          id: tc.id,
          type: 'function',
          function: { name: tc.function.name, arguments: tc.function.arguments },
        });
      }
    }
  }

  const rawUsage = isRecord(raw.usage) ? raw.usage : {};
  const promptTokens = typeof rawUsage.prompt_tokens === 'number' ? rawUsage.prompt_tokens : 0;
  const completionTokens = typeof rawUsage.completion_tokens === 'number' ? rawUsage.completion_tokens : 0;
  const details = isRecord(rawUsage.prompt_tokens_details) ? rawUsage.prompt_tokens_details : {};
  const cachedTokens =
    typeof details.cached_tokens === 'number'
      ? details.cached_tokens
      : typeof rawUsage.prompt_cache_hit_tokens === 'number'
        ? rawUsage.prompt_cache_hit_tokens
        : 0;
  const reportedCost = typeof rawUsage.cost === 'number' && Number.isFinite(rawUsage.cost) ? rawUsage.cost : null;
  const usage: AiUsage = {
    promptTokens,
    completionTokens,
    cachedTokens,
    estimatedUsd: reportedCost ?? estimateCostUsd(provider, spec.model, promptTokens, completionTokens, cachedTokens),
  };

  const finish =
    toolCalls.length > 0
      ? 'tool_calls'
      : choice.finish_reason === 'length'
        ? 'length'
        : choice.finish_reason === 'stop'
          ? 'stop'
          : 'unknown';

  return {
    id: typeof raw.id === 'string' ? raw.id : undefined,
    provider,
    model: spec.model,
    text,
    toolCalls,
    finishReason: finish,
    usage,
  };
}

export class PhysicsAiClient {
  private readonly storage: PolityStorage | null;
  private readonly dailyBudgetUsd: number;

  constructor(options: { storage?: PolityStorage | null; dailyBudgetUsd?: number } = {}) {
    this.storage = options.storage ?? null;
    this.dailyBudgetUsd = options.dailyBudgetUsd ?? Number(process.env.POLITY_DAILY_AI_BUDGET_USD ?? 5.0);
  }

  async complete(req: AiRequest): Promise<AiResponse> {
    if (this.storage && this.dailyBudgetUsd > 0) {
      const spent = this.storage.getDailyAiSpendUsd();
      if (spent >= this.dailyBudgetUsd) {
        throw new PhysicsAiError(
          `Daily AI budget exceeded ($${spent.toFixed(4)} / $${this.dailyBudgetUsd.toFixed(2)})`,
          { provider: req.spec.provider, model: req.spec.model, retryable: false },
        );
      }
    }

    if (testRequester) {
      const res = await testRequester(req);
      this.storage?.recordAiSpend({
        guildId: req.guildId ?? null,
        domain: req.domain,
        role: req.role,
        provider: res.provider,
        model: res.model,
        promptTokens: res.usage.promptTokens,
        completionTokens: res.usage.completionTokens,
        cachedTokens: res.usage.cachedTokens,
        estimatedUsd: res.usage.estimatedUsd,
        status: 'ok',
      });
      return res;
    }

    const strictCanonical = req.strictCanonical ?? true;
    const routes: readonly AiModelSpec[] = strictCanonical
      ? [req.spec]
      : [req.spec, ...(req.fallbackSpecs ?? [])];
    const maxRetries = Math.max(0, req.retries ?? 1);
    const timeoutMs = Math.max(1000, req.timeoutMs ?? 90_000);

    let lastError: unknown;
    for (const spec of routes) {
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const timeoutSignal = AbortSignal.timeout(timeoutMs);
        const signal = req.signal ? AbortSignal.any([req.signal, timeoutSignal]) : timeoutSignal;
        try {
          const response =
            spec.provider === 'openai'
              ? await callOpenAIResponses(req, spec, signal)
              : await callChatCompletions(spec.provider, req, spec, signal);

          this.storage?.recordAiSpend({
            guildId: req.guildId ?? null,
            domain: req.domain,
            role: req.role,
            provider: response.provider,
            model: response.model,
            promptTokens: response.usage.promptTokens,
            completionTokens: response.usage.completionTokens,
            cachedTokens: response.usage.cachedTokens,
            estimatedUsd: response.usage.estimatedUsd,
            status: 'ok',
          });
          return response;
        } catch (error) {
          lastError = error;
          const retryable = error instanceof PhysicsAiError && error.retryable;
          if (retryable && attempt < maxRetries) {
            const waitMs = Math.min(10_000, Math.max(error.retryAfterMs, 500 * 2 ** attempt));
            await new Promise((resolve) => setTimeout(resolve, waitMs));
            continue;
          }
          this.storage?.recordAiSpend({
            guildId: req.guildId ?? null,
            domain: req.domain,
            role: req.role,
            provider: spec.provider,
            model: spec.model,
            promptTokens: 0,
            completionTokens: 0,
            cachedTokens: 0,
            estimatedUsd: 0,
            status: 'error',
          });
          break;
        }
      }
      if (strictCanonical) break;
    }

    throw lastError ?? new PhysicsAiError('No AI route succeeded', { provider: req.spec.provider, model: req.spec.model, retryable: false });
  }
}
