#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { compareScores, makePublicReport, makeResidentReading, validateMandateBundle } from './mandate-replay-core.mjs';

function argsOf(argv) {
  const out = { live: false, allowExternal: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--live') out.live = true;
    else if (arg === '--allow-external-processing') out.allowExternal = true;
    else if (['--provider', '--model'].includes(arg)) out[arg.slice(2).replaceAll('-', '')] = argv[++i];
    else if (arg === '--max-usd') out.maxUsd = argv[++i];
    else if (!arg.startsWith('-') && !out.file) out.file = arg;
    else throw new Error('Usage: node --import tsx scripts/compare-mandates.mjs <bundle.json> [--live --allow-external-processing --provider openai|openrouter|deepseek|openrouter-decisions --model MODEL] [--max-usd USD for OpenAI]');
  }
  if (!out.file) throw new Error('Usage: node --import tsx scripts/compare-mandates.mjs <bundle.json>');
  if (out.live && (!out.allowExternal || !out.provider || !out.model)) throw new Error('Live mode requires --allow-external-processing, --provider, and --model');
  if (out.live && !['openai', 'openrouter', 'deepseek', 'openrouter-decisions'].includes(out.provider)) throw new Error('Unsupported provider');
  if (out.live && out.provider === 'openai' && (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(out.maxUsd ?? '') ||
      !Number.isFinite(Number(out.maxUsd)) || Number(out.maxUsd) <= 0 || Number(out.maxUsd) > 1)) {
    throw new Error('OpenAI live mode requires --max-usd with a positive value no greater than 1');
  }
  if (out.maxUsd !== undefined && (!out.live || out.provider !== 'openai')) throw new Error('--max-usd is valid only for live OpenAI replay');
  if (!out.live && (out.allowExternal || out.provider || out.model)) throw new Error('Provider options are valid only with --live');
  return out;
}

export async function replayBundle(input, scorer) {
  // Keep the validated cohort private. The scorer receives only one frozen
  // reading. Recheck that person's evidence before use and the full input at exit.
  const bundle = structuredClone(input);
  const frozen = validateMandateBundle(bundle);
  const readings = [], repeats = [], pairs = [], usageByProvider = new Map();
  let runIdentity = scorer.profile ? { ...scorer.profile } : null;
  const freezeReading = value => {
    Object.freeze(value.originalBlocks);
    Object.freeze(value.memory.selectedIds);
    Object.freeze(value.memory);
    return Object.freeze(value);
  };
  // Fixed per resident order: A, same-input A repeat, then B. Never stop early and retry.
  for (const [index, resident] of bundle.residents.entries()) {
    const pair = { userId: resident.id };
    for (const [mode, target] of [['A', readings], ['A', repeats], ['B', readings]]) {
      if (!isDeepStrictEqual(input.residents?.[index], resident) || !isDeepStrictEqual(input.case, bundle.case) ||
          input.anonymized !== true || input.cohortFrozen !== true || input.communityId !== bundle.communityId ||
          input.cutoffAt !== bundle.cutoffAt) throw new Error('Replay input mutated while evaluating');
      const reading = freezeReading(makeResidentReading(bundle, resident, mode));
      const started = performance.now();
      const result = await scorer(reading);
      const latencyMs = Math.round((performance.now() - started) * 10) / 10;
      if (!Number.isInteger(result?.scoreTenths) || result.scoreTenths < 0 || result.scoreTenths > 1000) throw new Error('Scorer returned invalid score');
      const provider = result.provider ?? 'fixture';
      const model = result.model ?? 'fixed-fixture';
      if (!runIdentity) runIdentity = { provider, model };
      if (provider !== runIdentity.provider || model !== runIdentity.model) throw new Error('Provider or model changed during fixed replay');
      const acc = usageByProvider.get(provider) ?? { calls: 0, latencyMs: 0, estimatedUsd: 0, promptTokens: 0, completionTokens: 0, model };
      if (result.selected !== undefined || result.presented !== undefined) {
        if (result.selected !== reading.originalBlocks.length || !Number.isSafeInteger(result.presented) ||
            result.presented < 1 || result.presented > result.selected) throw new Error('Invalid source coverage');
        acc.selected = (acc.selected ?? 0) + result.selected;
        acc.presented = (acc.presented ?? 0) + result.presented;
      }
      acc.readings = (acc.readings ?? 0) + 1;
      acc.calls += result.requests ?? 1; acc.latencyMs += latencyMs; acc.estimatedUsd += result.estimatedUsd ?? 0;
      acc.promptTokens += result.promptTokens ?? 0; acc.completionTokens += result.completionTokens ?? 0;
      usageByProvider.set(provider, acc);
      target.push({ id: resident.id, mode, scoreTenths: result.scoreTenths });
      if (target === readings) pair[mode === 'A' ? 'a' : 'b'] = result.scoreTenths / 10;
    }
    pairs.push(pair);
  }
  if (validateMandateBundle(input).inputHash !== frozen.inputHash) throw new Error('Replay input mutated during evaluation');
  const compared = compareScores({ residents: bundle.residents, readings, repeats, directLaterStatements: bundle.directLaterStatements ?? [] });
  const { summarizeStability, stabilityDecision } = await import('../constitution/stability.ts');
  const paired = summarizeStability(pairs, frozen.cohortIds);
  const pairedDecision = stabilityDecision(paired, 'paired');
  const pairedSingleDecision = stabilityDecision(paired, 'paired_single');
  compared.stabilityExperiment = {
    totalsTenths: paired,
    paired: pairedDecision,
    pairedSingle: pairedSingleDecision,
  };
  compared.proposalHolds = {
    pairedHoldCount: Number(pairedDecision === 'hold'), pairedDenominator: 1,
    pairedSingleHoldCount: Number(pairedSingleDecision === 'hold'), pairedSingleDenominator: 1,
  };
  compared.scores.leaveLargestPositiveContributionPct = paired.count ? paired.neutralizedTenths / paired.count / 10 : null;
  const execution = Object.fromEntries([...usageByProvider].map(([provider, x]) => [provider, {
    calls: x.calls, readings: x.readings,
    ...(x.selected ? { selectedAcrossReadings: x.selected, presentedAcrossReadings: x.presented } : {}),
    totalLatencyMs: Math.round(x.latencyMs * 10) / 10,
    meanLatencyMs: Math.round(x.latencyMs / x.calls * 10) / 10,
    estimatedUsd: Math.round(x.estimatedUsd * 1e8) / 1e8,
    promptTokens: x.promptTokens, completionTokens: x.completionTokens, model: x.model,
  }]));
  return makePublicReport(bundle, compared, execution);
}

async function main() {
  let options;
  let scorer;
  try { options = argsOf(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 2; return; }
  try {
    const bundle = JSON.parse(await readFile(resolve(options.file), 'utf8'));
    if (options.live) {
      const { createLiveMandateScorer } = await import('./mandate-live-adapter.mjs');
      scorer = await createLiveMandateScorer({ provider: options.provider, model: options.model,
        ...(options.provider === 'openai' ? { maxUsd: Number(options.maxUsd) } : {}) });
    } else {
      if (!bundle.fixtureScores || bundle.fixtureScores.kind !== 'fixed-readings/v1') throw new Error('Offline mode requires fixed fixture scores');
      const calls = new Map();
      scorer = async reading => {
        const key = `${reading.mode}:${reading.memory.selectedIds[0]}`;
        const n = calls.get(key) ?? 0;
        calls.set(key, n + 1);
        const value = reading.mode === 'A' && n === 1
          ? bundle.fixtureScores[`repeatA:${reading.memory.selectedIds[0]}`]
          : bundle.fixtureScores[key];
        if (!Number.isFinite(value)) throw new Error('Fixture score missing');
        return { scoreTenths: Math.round(value * 10) };
      };
    }
    const report = await replayBundle(bundle, scorer);
    if (scorer.spendGuard && report.execution.openai) report.execution.openai.spendGuard = scorer.spendGuard.snapshot();
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } catch {
    // Do not echo file contents, source ids, provider errors, credentials or model responses.
    const spend = scorer?.spendGuard?.snapshot?.();
    process.stderr.write('Mandate replay failed validation or evaluation; no replay data was written.' +
      (spend ? ` Spend guard aggregate: ${JSON.stringify(spend)}.` : '') + '\n');
    process.exitCode = 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
