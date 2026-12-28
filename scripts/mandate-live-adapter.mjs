/** One full isolated reading. Live processing requires the CLI's explicit opt-in. */
export async function createLiveMandateScorer({ provider, model, maxUsd, spendGuard }) {
  const supported = ['openai', 'openrouter', 'deepseek', 'openrouter-decisions'];
  if (!supported.includes(provider) || !model) throw new Error('Live scorer requires an explicit supported provider and model');
  const [ai, ballot, math, parser] = await Promise.all([
    import('../host/physics/ai-providers.ts'),
    import('../laws/democracy/ballot.ts'),
    import('../laws/democracy/ballot-math.ts'),
    import('../laws/shared/polity-utils.ts'),
  ]);
  if (provider === 'openai') {
    const { createOpenAISpendGuard } = await import('./mandate-spend.mjs');
    const { INITIAL_CONSTITUTION } = await import('../constitution/charter.ts');
    const { evaluateCitizen, prepareBallotProposal } = await import('../laws/democracy/ballot-agent.ts');
    const locked = INITIAL_CONSTITUTION.canonicalBallotModel;
    if (provider !== locked.provider || model !== locked.model) throw new Error('Use the declared agentic ballot model');
    if (spendGuard && maxUsd !== undefined) throw new Error('Supply either a shared OpenAI spend guard or maxUsd');
    const guard = spendGuard ?? createOpenAISpendGuard({ maxUsd });
    if (!guard || typeof guard.beforeRequest !== 'function' || typeof guard.recordSuccess !== 'function' ||
        typeof guard.recordUncertainFailure !== 'function' || typeof guard.snapshot !== 'function') {
      throw new Error('Invalid shared OpenAI spend guard');
    }
    const initialGuard = guard.snapshot();
    if (!Number.isFinite(initialGuard?.maxUsd) || initialGuard.maxUsd <= 0 || initialGuard.maxUsd > 1 || initialGuard.blocked) {
      throw new Error('Shared OpenAI spend guard must enforce a positive cap no greater than 1');
    }
    let shared;
    const evaluate = async reading => {
      const totals = { requests: 0, promptTokens: 0, completionTokens: 0, estimatedUsd: 0 };
      const ctx = { host: { canonicalAi: async req => {
        // Every wire attempt gets one reservation; disable the provider's internal retry path.
        const request = { ...req, retries: 0 };
        const reservation = guard.beforeRequest({ model, request, spec: locked });
        let result;
        try {
          result = await ai.callOpenAIResponses(request, locked, AbortSignal.timeout(locked.serviceTier === 'flex' ? 300_000 : 60_000));
          guard.recordSuccess(reservation, result.usage);
        } catch (error) {
          guard.recordUncertainFailure(reservation);
          throw error;
        }
        totals.requests++;
        totals.promptTokens += result.usage.promptTokens;
        totals.completionTokens += result.usage.completionTokens;
        totals.estimatedUsd += result.usage.estimatedUsd;
        return result;
      } } };
      if (shared?.brief !== reading.impactBrief || shared?.change !== reading.change) {
        shared = { brief: reading.impactBrief, change: reading.change,
          proposal: prepareBallotProposal(reading.impactBrief, reading.change) };
      }
      const vote = await evaluateCitizen(ctx, 'replay', reading.mode, shared.proposal, reading);
      return { provider, model, ...totals, scoreTenths: Math.round(vote.approvalPct * 10),
        presented: reading.originalBlocks.length, selected: reading.originalBlocks.length };
    };
    Object.defineProperty(evaluate, 'profile', { value: { provider, model } });
    Object.defineProperty(evaluate, 'spendGuard', { value: guard });
    return evaluate;
  }
  const spec = { provider, model };
  const evaluate = provider === 'openrouter-decisions'
    ? async reading => {
      const apiKey = ai.readCredential('OPENROUTER_API_KEY', 'openrouter-api-key');
      if (!apiKey) throw new Error('Live decisions provider credential unavailable');
      const input = ballot.buildCitizenDecisionInput(reading.mode, reading.impactBrief, reading.change, {
        effectiveText: reading.effectiveText, memory: reading.memory,
      });
      const started = performance.now();
      let response;
      try {
        response = await fetch('https://openrouter.ai/api/v1/decisions', {
          method: 'POST',
          signal: AbortSignal.timeout(60_000),
          headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model, state: input.state, questions: input.questions }),
        });
      } catch {
        throw new Error('Live decisions request failed');
      }
      if (!response.ok) throw new Error(`Live decisions request returned HTTP ${response.status}`);
      let payload;
      try { payload = await response.json(); } catch { throw new Error('Live decisions response invalid'); }
      const noul = payload?.answers?.u0?.noul;
      if (typeof noul !== 'number' || !Number.isFinite(noul) || noul < 0 || noul > 1) throw new Error('Live decisions response missing score');
      const promptTokens = Number.isFinite(payload?.usage?.input_tokens) ? payload.usage.input_tokens : Math.ceil(JSON.stringify(input).length / 3);
      const completionTokens = Number.isFinite(payload?.usage?.output_tokens) ? payload.usage.output_tokens : 0;
      const estimatedUsd = Number.isFinite(payload?.usage?.cost)
        ? payload.usage.cost : ai.estimateCostUsd(provider, model, promptTokens, completionTokens, 0);
      return { scoreTenths: Math.round(math.clampApprovalPct(noul * 100) * 10), provider, model,
        promptTokens, completionTokens, estimatedUsd, latencyMs: performance.now() - started };
    }
    : async reading => {
      const completeChange = `${reading.impactBrief}\n【実際の差分・現状と提案変更】\n${reading.change}`;
      const prompt = ballot.buildCitizenEvaluationPrompt(reading.mode, completeChange, {
        effectiveText: reading.effectiveText,
        memory: reading.memory,
      });
      const started = performance.now();
      const response = await ai.callChatCompletions(provider, {
        spec, messages: [{ role: 'system', content: prompt.system }, { role: 'user', content: prompt.user }],
        jsonOnly: true, maxOutputTokens: 1200, timeoutMs: 60_000, domain: 'mandate-replay', role: `reading-${reading.mode}`,
        strictCanonical: true,
      }, spec, AbortSignal.timeout(60_000));
      const parsed = parser.parseJsonFromLlm(response.text);
      const pct = parsed?.approvalPct;
      if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0 || pct > 100) throw new Error('Live scorer returned invalid score');
      return { scoreTenths: Math.round(math.clampApprovalPct(pct) * 10), provider: response.provider, model: response.model,
        promptTokens: response.usage.promptTokens, completionTokens: response.usage.completionTokens,
        estimatedUsd: response.usage.estimatedUsd, latencyMs: performance.now() - started };
    };
  Object.defineProperty(evaluate, 'profile', { value: { provider, model } });
  return evaluate;
}
