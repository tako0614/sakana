import { estimateCostUsd } from '../host/physics/ai-providers.ts';

// Tighter per-request bound for replay traffic, independent of the provider's advertised maximum.
const DEFAULT_CONTEXT_LIMIT = 256_000;
const MAX_ALLOWED_USD = 1;
const reasoningPadding = effort => effort === 'high' ? 6000 : effort === 'medium' ? 3000 : effort === 'low' ? 1500 : 0;

function finitePositive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** Shared conservative USD guard for one complete OpenAI mandate replay. */
export function createOpenAISpendGuard({ maxUsd, maxContextTokens = DEFAULT_CONTEXT_LIMIT } = {}) {
  if (!finitePositive(maxUsd) || maxUsd > MAX_ALLOWED_USD) throw new Error('OpenAI replay requires a positive --max-usd no greater than 1');
  if (!Number.isSafeInteger(maxContextTokens) || maxContextTokens < 1024 || maxContextTokens > DEFAULT_CONTEXT_LIMIT) {
    throw new Error('Invalid OpenAI replay context limit');
  }

  let committedUsd = 0;
  let reservedUsd = 0;
  let requestCount = 0;
  let uncertainCalls = 0;
  let blocked = false;
  const reservations = new WeakMap();
  const round = value => Math.round(value * 1e8) / 1e8;
  const snapshot = () => Object.freeze({
    maxUsd, committedUsd: round(committedUsd), reservedUsd: round(reservedUsd),
    remainingUsd: round(Math.max(0, maxUsd - committedUsd - reservedUsd)),
    requestCount, uncertainCalls, blocked,
  });

  function beforeRequest({ model, request, spec } = {}) {
    if (blocked) throw new Error('OpenAI replay spend guard is blocked');
    if (model !== 'gpt-6-luna' || spec?.provider !== 'openai' || spec?.model !== model || spec?.serviceTier !== 'flex' ||
        !request || typeof request !== 'object') {
      blocked = true;
      throw new Error('OpenAI replay spend guard received an unsupported request');
    }
    let encoded;
    try {
      encoded = JSON.stringify({ model, messages: request.messages ?? [], tools: request.tools ?? [],
        jsonOnly: request.jsonOnly === true, parallelToolCalls: request.parallelToolCalls, requiredTool: request.requiredTool,
        cachePrefixChars: (request.messages ?? []).map(message => message?.cachePrefixChars ?? null) });
    } catch {
      blocked = true;
      throw new Error('OpenAI replay request could not be bounded');
    }
    // UTF-8 bytes bound tokens; 2x and 4 KiB cover wire wrappers and escaping.
    const promptUpperBound = Buffer.byteLength(encoded, 'utf8') * 2 + 4096;
    const outputRequested = Number.isSafeInteger(request.maxOutputTokens) && request.maxOutputTokens >= 0
      ? request.maxOutputTokens : 4096;
    const outputUpperBound = Math.min(32_768, outputRequested + reasoningPadding(spec.reasoningEffort));
    if (promptUpperBound + outputUpperBound > maxContextTokens) {
      blocked = true;
      throw new Error('OpenAI replay request exceeds the validated context bound');
    }
    // Reserve all input as a Standard cache write: this is costlier than uncached
    // input here, and avoids depending on Flex or cache-hit accounting.
    const reserveUsd = estimateCostUsd('openai', model, promptUpperBound, outputUpperBound, 0, promptUpperBound);
    if (!Number.isFinite(reserveUsd) || reserveUsd <= 0 || committedUsd + reservedUsd + reserveUsd > maxUsd + 1e-12) {
      blocked = true;
      throw new Error('OpenAI replay spend cap would be exceeded');
    }
    const reservation = Object.freeze({});
    reservations.set(reservation, { reserveUsd, promptUpperBound, outputUpperBound, contextLimit: maxContextTokens, settled: false });
    reservedUsd += reserveUsd;
    requestCount++;
    return reservation;
  }

  function recordSuccess(reservation, usage) {
    const state = reservations.get(reservation);
    if (!state || state.settled) throw new Error('OpenAI replay spend reservation is invalid');
    const reliable = Number.isSafeInteger(usage?.promptTokens) && usage.promptTokens > 0 &&
      usage.promptTokens <= state.promptUpperBound &&
      Number.isSafeInteger(usage?.completionTokens) && usage.completionTokens > 0 && usage.completionTokens <= state.outputUpperBound &&
      usage.promptTokens + usage.completionTokens <= state.contextLimit && finitePositive(usage?.estimatedUsd);
    if (!reliable || usage.estimatedUsd > state.reserveUsd + 1e-9) {
      state.settled = true;
      blocked = true;
      uncertainCalls++;
      throw new Error('OpenAI replay usage was missing, unreliable, or above its reservation');
    }
    state.settled = true;
    reservedUsd = Math.max(0, reservedUsd - state.reserveUsd);
    committedUsd += usage.estimatedUsd;
    if (committedUsd + reservedUsd > maxUsd + 1e-12) {
      blocked = true;
      throw new Error('OpenAI replay reported usage exceeded the spend cap');
    }
    return snapshot();
  }

  function recordUncertainFailure(reservation) {
    const state = reservations.get(reservation);
    if (!state || state.settled) return snapshot();
    state.settled = true;
    blocked = true;
    uncertainCalls++;
    // Keep the full reservation: a failed transport may still have been billed.
    return snapshot();
  }

  return Object.freeze({ beforeRequest, recordSuccess, recordUncertainFailure, snapshot });
}
