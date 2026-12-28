import { archiveReplayFixture, longReplayFixture } from './fixtures/mandate-replay-long.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { compareScores, validateMandateBundle, makeResidentReading } from '../scripts/mandate-replay-core.mjs';
import { replayBundle } from '../scripts/compare-mandates.mjs';
import { createOpenAISpendGuard } from '../scripts/mandate-spend.mjs';

const path = new URL('./fixtures/mandate-replay.json', import.meta.url);
const bundle = JSON.parse(await readFile(path, 'utf8'));
assert.throws(() => createOpenAISpendGuard({ maxUsd: 0 }), /positive/);
assert.throws(() => createOpenAISpendGuard({ maxUsd: 1.01 }), /no greater than 1/);
const budgetProbe = createOpenAISpendGuard({ maxUsd: 0.1 });
const probeReservation = budgetProbe.beforeRequest({ model: 'gpt-6-luna', spec: { provider: 'openai', model: 'gpt-6-luna', reasoningEffort: 'low', serviceTier: 'flex' },
  request: { messages: [{ role: 'user', content: 'short fixture' }], maxOutputTokens: 600 } });
assert.ok(budgetProbe.snapshot().reservedUsd > 0, 'reserve is made before request');
budgetProbe.recordSuccess(probeReservation, { promptTokens: 80, completionTokens: 30, estimatedUsd: 0.00001 });
assert.equal(budgetProbe.snapshot().committedUsd, 0.00001);
const failedBudget = createOpenAISpendGuard({ maxUsd: 0.1 });
const failedReservation = failedBudget.beforeRequest({ model: 'gpt-6-luna', spec: { provider: 'openai', model: 'gpt-6-luna', reasoningEffort: 'low', serviceTier: 'flex' },
  request: { messages: [{ role: 'user', content: 'short fixture' }], maxOutputTokens: 600 } });
failedBudget.recordUncertainFailure(failedReservation);
assert.ok(failedBudget.snapshot().reservedUsd > 0, 'uncertain call keeps its reservation');
assert.equal(failedBudget.snapshot().blocked, true);
assert.throws(() => failedBudget.beforeRequest({ model: 'gpt-6-luna', spec: { provider: 'openai', model: 'gpt-6-luna' }, request: {} }), /blocked/);
const frozen = validateMandateBundle(bundle);
assert.equal(frozen.cohortIds.length, 3);
const read = makeResidentReading(bundle, bundle.residents[0], 'A');
assert.match(read.effectiveText, /夜の通知/);
assert.equal(JSON.parse(read.originalBlocks[0])[1], '本人');
const quoted = structuredClone(bundle);
quoted.residents[0].sources[0].content = '> 他人の言葉';
assert.throws(() => validateMandateBundle(quoted), /personal text/);
quoted.residents[0].sources[0].content += '\n自分の発言';
const cleanedReading = makeResidentReading(quoted, quoted.residents[0], 'A');
assert.doesNotMatch(cleanedReading.effectiveText, /他人の言葉/);
assert.match(cleanedReading.effectiveText, /自分の発言/);
assert.doesNotMatch(read.effectiveText, /2026-02/);
const { buildCitizenDecisionInput, buildCitizenEvaluationPrompt } = await import('../laws/democracy/ballot.ts');
const promptA = buildCitizenEvaluationPrompt('A', read.impactBrief, read);
const promptB = buildCitizenEvaluationPrompt('B', read.impactBrief, read);
assert.notEqual(promptA.system, promptB.system, 'A and B must be genuinely distinct readings');
assert.match(promptA.user, /夜の通知/);
assert.doesNotMatch(promptA.user, /r02|s02/, 'one-person prompt must not include another resident or source id');
assert.doesNotMatch(promptA.user, /other-public-message/, 'reply metadata is never treated as a resident statement');
const decisionA = buildCitizenDecisionInput('A', read.impactBrief, read.change, read);
const decisionB = buildCitizenDecisionInput('B', read.impactBrief, read.change, read);
assert.match(decisionA.state.proposal.diff, /現状/);
assert.match(decisionA.state.proposal.diff, /提案する具体的変更/);
assert.equal(decisionA.state.proposal.impactBrief, read.impactBrief);
assert.notEqual(decisionA.questions.u0.instructions, decisionB.questions.u0.instructions);
assert.doesNotMatch(JSON.stringify(decisionA), /r02|s02/);

const scores = new Map();
const seenReadings = [];
const scorer = async reading => {
  const id = reading.memory.selectedIds[0];
  seenReadings.push(structuredClone(reading));
  const n = scores.get(`${reading.mode}:${id}`) ?? 0;
  scores.set(`${reading.mode}:${id}`, n + 1);
  const fixture = bundle.fixtureScores;
  const key = reading.mode === 'A' && n === 1 ? `repeatA:${id}` : `${reading.mode}:${id}`;
  return { scoreTenths: Math.round(fixture[key] * 10), provider: 'fixed-test', model: 'offline' };
};
const report = await replayBundle(bundle, scorer);
assert.deepEqual(report.cohort, { count: 3, denominator: 3 });
assert.equal(seenReadings.length, 9);
assert.deepEqual(seenReadings[0], seenReadings[1], 'A repeat must receive identical frozen input');
assert.equal(report.scores.aAveragePct, 60);
assert.ok(Math.abs(report.scores.bAveragePct - (140 / 3)) < 1e-12);
assert.equal(report.diagnostics.interpretation.proposalDecisionFlipCount, 1);
assert.ok(Math.abs(report.scores.minInterpretationAveragePct - (140 / 3)) < 1e-12);
assert.ok(Math.abs(report.scores.leaveLargestPositiveContributionPct - (130 / 3)) < 1e-12);
assert.equal(report.diagnostics.repeatDrift.compared, 3);
assert.equal(report.diagnostics.repeatDrift.denominator, 3);
assert.equal(report.diagnostics.repeatDrift.changed, 1);
assert.equal(report.diagnostics.repeatDrift.maxAbsolutePoints, 5);
assert.equal(report.diagnostics.repeatDrift.proposalDecisionFlipCount, 0);
assert.equal(report.diagnostics.repeatDrift.proposalDenominator, 1);
assert.equal(report.diagnostics.interpretation.reversedAcross50, 1);
assert.equal(report.diagnostics.interpretation.reverseDenominator, 3);
assert.deepEqual(report.diagnostics.personScoresAtOrBelow50, { aCount: 1, aDenominator: 3, conservativeCount: 2, conservativeDenominator: 3 });
assert.deepEqual(report.proposalHolds, { pairedHoldCount: 1, pairedDenominator: 1, pairedSingleHoldCount: 1, pairedSingleDenominator: 1 });
assert.deepEqual(report.diagnostics.laterDirectStatements, { explicit: 2, denominator: 3, compared: 2, oppositeToA: 1, oppositeDenominator: 2 });
const serialized = JSON.stringify(report);
for (const resident of bundle.residents) {
  assert.equal(serialized.includes(resident.id), false, 'public report must not expose resident aliases');
  for (const source of resident.sources) assert.equal(serialized.includes(source.content ?? source.text), false, 'public report must not expose source text');
}
for (const statement of bundle.directLaterStatements) assert.equal(serialized.includes(statement.text), false, 'report must not expose direct-position text');
assert.equal(serialized.includes('supports.'), false);
assert.equal(serialized.includes(bundle.communityId), false);

for (const mutate of [
  x => { x.residents[0].optedOut = true; },
  x => { x.residents[0].optedOut = undefined; },
  x => { x.residents[0].sources[0].currentlyVisible = false; },
  x => { x.residents[0].sources[0].guildId = 'different-community'; },
  x => { x.residents[0].sources[0].visibility = 'private'; },
  x => { x.residents[0].sources[0].editedAfterCutoff = true; },
  x => { x.residents[0].sources[0].currentRevisionId = 'new-revision'; },
  x => { x.residents[0].sources[0].createdAt = '2026-02-01T00:00:00Z'; },
  x => { x.residents[1].sources[0].anonymous = false; },
  x => { x.directLaterStatements[0].createdAt = '2026-01-30T00:00:00Z'; },
  x => { x.directLaterStatements[0].editedAfterStatement = true; },
]) {
  const altered = structuredClone(bundle); mutate(altered);
  assert.throws(() => validateMandateBundle(altered));
}

const duplicateSource = structuredClone(bundle);
duplicateSource.residents[1].sources[0].id = duplicateSource.residents[0].sources[0].id;
assert.throws(() => validateMandateBundle(duplicateSource), /globally unique/);
const duplicateDirectSource = structuredClone(bundle);
duplicateDirectSource.directLaterStatements[1].sourceId = duplicateDirectSource.directLaterStatements[0].sourceId;
assert.throws(() => validateMandateBundle(duplicateDirectSource), /globally unique/);
const validRows = [
  { id: 'r01', mode: 'A', scoreTenths: 800 }, { id: 'r01', mode: 'B', scoreTenths: 400 },
  { id: 'r02', mode: 'A', scoreTenths: 600 }, { id: 'r02', mode: 'B', scoreTenths: 600 },
  { id: 'r03', mode: 'A', scoreTenths: 400 }, { id: 'r03', mode: 'B', scoreTenths: 400 },
];
assert.throws(() => compareScores({ residents: bundle.residents, readings: validRows.slice(1), repeats: [], directLaterStatements: [] }), /count mismatch/);
assert.throws(() => compareScores({ residents: bundle.residents, readings: [...validRows, validRows[0]], repeats: [], directLaterStatements: [] }), /count mismatch/);
assert.throws(() => compareScores({ residents: bundle.residents, readings: [...validRows.slice(0, 5), validRows[0]], repeats: [], directLaterStatements: [] }), /duplicate/);

const flippedBundle = structuredClone(bundle);
const flippedScores = new Map();
flippedBundle.fixtureScores['repeatFlip:s01'] = 40;
flippedBundle.fixtureScores['repeatFlip:s02'] = 40;
flippedBundle.fixtureScores['repeatFlip:s03'] = 40;
const flippedReport = await replayBundle(flippedBundle, async reading => {
  const id = reading.memory.selectedIds[0];
  const n = flippedScores.get(`${reading.mode}:${id}`) ?? 0;
  flippedScores.set(`${reading.mode}:${id}`, n + 1);
  const key = reading.mode === 'A' && n === 1 ? `repeatFlip:${id}` : `${reading.mode}:${id}`;
  const value = flippedBundle.fixtureScores[key] ?? flippedBundle.fixtureScores[`${reading.mode}:${id}`];
  return { scoreTenths: Math.round(value * 10), provider: 'test', model: 'fixed' };
});
assert.equal(flippedReport.diagnostics.repeatDrift.proposalDecisionFlipCount, 1);

const mutatedBundle = structuredClone(bundle);
let mutationAttempted = false;
await assert.rejects(replayBundle(mutatedBundle, async () => {
  if (!mutationAttempted) { mutatedBundle.residents[0].sources[0].text += 'changed'; mutationAttempted = true; }
  return { scoreTenths: 500, provider: 'same', model: 'same' };
}), /input mutated/);
const withdrawn = structuredClone(bundle);
let callsBeforeWithdrawal = 0;
await assert.rejects(replayBundle(withdrawn, async reading => {
  callsBeforeWithdrawal++;
  assert.deepEqual(reading.memory.selectedIds, ['s01']);
  if (callsBeforeWithdrawal === 3) withdrawn.residents[1].sources[0].withdrawn = true;
  return { scoreTenths: 500 };
}), /input mutated/);
assert.equal(callsBeforeWithdrawal, 3, 'never evaluate later evidence that changed after the initial freeze');
let identityCalls = 0;
await assert.rejects(replayBundle(bundle, async () => ({ scoreTenths: 500, provider: identityCalls++ ? 'other' : 'one', model: 'm' })), /Provider or model changed/);

// Provider adapters are exercised only behind a local fetch stub; no network request is possible here.
const { createLiveMandateScorer } = await import('../scripts/mandate-live-adapter.mjs');
const previousFetch = globalThis.fetch;
const priorDeepseekKey = process.env.DEEPSEEK_API_KEY;
const priorOpenaiKey = process.env.OPENAI_API_KEY;
const priorCredentials = process.env.CREDENTIALS_DIRECTORY;
const priorOpenrouterKey = process.env.OPENROUTER_API_KEY;
const requests = [];
try {
  delete process.env.CREDENTIALS_DIRECTORY;
  process.env.OPENAI_API_KEY = 'offline-test-key';
  process.env.DEEPSEEK_API_KEY = 'offline-test-key';
  process.env.OPENROUTER_API_KEY = 'offline-test-key';
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), body: JSON.parse(options.body) });
    if (String(url).endsWith('/responses')) {
      const wire = requests.at(-1).body;
      assert.equal(wire.model, 'gpt-6-luna');
      assert.equal(wire.service_tier, 'flex');
      assert.equal(wire.store, false);
      assert.equal(wire.parallel_tool_calls, false);
      assert.equal(wire.reasoning.effort, 'low');
      assert.ok(wire.tools.some(tool => tool.name === 'read_personal_history'));
      const read = wire.input.some(part => part.type === 'function_call_output') || wire.tool_choice?.name === 'submit_assessment';
      if (wire.tool_choice !== 'auto') assert.deepEqual(wire.tool_choice, { type: 'function', name: 'submit_assessment' });
      const tool = read ? 'submit_assessment' : 'read_personal_history';
      return new Response(JSON.stringify({ status: 'completed',
        output: [{ type: 'function_call', call_id: 'step-' + requests.length, name: tool,
          arguments: JSON.stringify(read ? { approvalPct: 61.5, reason: '固定回答' } : { query: '夜間通知' }) }],
        usage: { input_tokens: 1000, output_tokens: 100 },
      }));
    }
    if (String(url).endsWith('/decisions')) {
      return new Response(JSON.stringify({ answers: { u0: { noul: 0.72 } }, usage: { input_tokens: 120, output_tokens: 20, cost: 0.001 } }), { status: 200 });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"approvalPct":73,"reason":"fixture"}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10 } }), { status: 200 });
  };
  const decisionScorer = await createLiveMandateScorer({ provider: 'openrouter-decisions', model: 'fixture-decision-model' });
  assert.deepEqual(decisionScorer.profile, { provider: 'openrouter-decisions', model: 'fixture-decision-model' });
  const liveA = await decisionScorer({ ...read, mode: 'A' });
  const liveB = await decisionScorer({ ...read, mode: 'B' });
  assert.equal(liveA.scoreTenths, 720);
  assert.equal(liveB.provider, 'openrouter-decisions');
  assert.match(requests[0].body.state.proposal.diff, /現状/);
  assert.match(requests[0].body.state.proposal.diff, /提案する具体的変更/);
  assert.equal(requests[0].body.state.proposal.impactBrief, read.impactBrief);
  assert.doesNotMatch(JSON.stringify(requests[0].body), /r01|s01|r02|s02/);
  assert.notEqual(requests[0].body.questions.u0.instructions, requests[1].body.questions.u0.instructions);
  const chatScorer = await createLiveMandateScorer({ provider: 'deepseek', model: 'fixture-chat-model' });
  const chatResult = await chatScorer(read);
  assert.equal(chatResult.scoreTenths, 730);
  assert.match(requests[2].body.messages[1].content, /現状/);
  assert.match(requests[2].body.messages[1].content, /提案する具体的変更/);
  assert.match(requests[2].body.messages[1].content, /変更差分: 深夜通知/);
  assert.doesNotMatch(JSON.stringify(requests[2].body), /r01|s01|r02|s02/);
  assert.equal(requests.length, 3, 'each fixed evaluation is one HTTP attempt');
  await assert.rejects(createLiveMandateScorer({ provider: 'openai', model: 'different' }), /declared/);
  await assert.rejects(createLiveMandateScorer({ provider: 'openai', model: 'gpt-6-luna' }), /max-usd/);
  const agent = await createLiveMandateScorer({ provider: 'openai', model: 'gpt-6-luna', maxUsd: 0.1 });
  const agentReport = await replayBundle(bundle, agent);
  assert.equal(agentReport.scores.aAveragePct, 61.5);
  assert.equal(agentReport.execution.openai.calls, 9, 'short readings submit immediately without duplicate lookups');
  assert.equal(agentReport.execution.openai.readings, 9);
  assert.equal(agentReport.execution.openai.presentedAcrossReadings, 9);
  assert.equal(agentReport.execution.openai.selectedAcrossReadings, 9);
  assert.equal(agentReport.execution.openai.promptTokens, 9000);
  assert.equal(agentReport.execution.openai.completionTokens, 900);
  assert.equal(agentReport.execution.openai.estimatedUsd, 0.00135);
  assert.ok(agent.spendGuard.snapshot().committedUsd <= 0.1);
  assert.equal(agent.spendGuard.snapshot().requestCount, 9);
  assert.equal(requests.length, 12);
  for (const {body} of requests.slice(3)) {
    assert.doesNotMatch(JSON.stringify(body), /later01|later02|2026-02|fixtureScores|community-fixture/);
  }

  const long = longReplayFixture();
  const beforeLong = requests.length;
  const longReport = await replayBundle(long, agent);
  const firstInputs = requests.slice(beforeLong).filter(({body}) => !body.input.some(part => part.type === 'function_call_output'));
  assert.equal(firstInputs.length, 6);
  assert.equal(longReport.execution.openai.calls, 12, 'include all paid tool follow-ups on long histories');
  assert.equal(agent.spendGuard.snapshot().requestCount, 21);
  assert.equal(longReport.execution.openai.selectedAcrossReadings, 540);
  assert.equal(longReport.execution.openai.presentedAcrossReadings, 540);
  for (const [i, {body}] of firstInputs.entries()) {
    const person = Math.floor(i / 3);
    const text = JSON.stringify(body.input);
    assert.ok(text.includes(long.residents[person].sources[17].content), 'show the correction before the first tool choice');
    assert.ok(!text.includes(long.residents[1 - person].sources[17].content), 'other residents stay isolated');
    assert.doesNotMatch(text, /この案に賛成する。|この案に反対する。/);
  }
  const beforeOverBudget = requests.length;
  const tooSmall = await createLiveMandateScorer({ provider: 'openai', model: 'gpt-6-luna', maxUsd: 0.000001 });
  await assert.rejects(tooSmall(read), /spend cap/);
  assert.equal(requests.length, beforeOverBudget, 'cap refusal happens before provider fetch');
  assert.equal(tooSmall.spendGuard.snapshot().requestCount, 0);

  const missingUsage = await createLiveMandateScorer({ provider: 'openai', model: 'gpt-6-luna', maxUsd: 0.1 });
  globalThis.fetch = async () => new Response(JSON.stringify({ status: 'completed', output: [{ type: 'function_call', call_id: 'x',
    name: 'submit_assessment', arguments: JSON.stringify({ approvalPct: 51, reason: 'fixture' }) }] }));
  await assert.rejects(missingUsage(read), /usage/);
  assert.equal(missingUsage.spendGuard.snapshot().uncertainCalls, 1);
  assert.ok(missingUsage.spendGuard.snapshot().reservedUsd > 0);
  assert.equal(missingUsage.spendGuard.snapshot().blocked, true);
} finally {
  globalThis.fetch = previousFetch;
  if (priorCredentials === undefined) delete process.env.CREDENTIALS_DIRECTORY; else process.env.CREDENTIALS_DIRECTORY = priorCredentials;
  if (priorOpenaiKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = priorOpenaiKey;
  if (priorDeepseekKey === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = priorDeepseekKey;
  if (priorOpenrouterKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = priorOpenrouterKey;
}

const env = { ...process.env, ARCHIVE_DB_PATH: ':memory:', DATABASE_PATH: ':memory:', POLITY_DB_PATH: ':memory:' };
const output = execFileSync(process.execPath, ['--import', 'tsx', 'scripts/compare-mandates.mjs', path.pathname], { cwd: process.cwd(), env, encoding: 'utf8' });
const topic = archiveReplayFixture();
assert.equal(validateMandateBundle(topic).cohortIds.length, 4);
assert.doesNotMatch(JSON.stringify(topic.case), /夜間通知/);
assert.ok(topic.residents.every(r => r.sources.some(s => s.content.includes('一覧'))));
for (const resident of topic.residents.slice(0, 2)) {
  const material = makeResidentReading(topic, resident, 'A');
  assert.match(material.originalBlocks[17], /夜間通知/, 'prior conversations on other topics remain ordinary history');
  assert.match(material.originalBlocks[43], /一覧/, 'the later correction concerns this proposal');
  assert.doesNotMatch(material.effectiveText, /この案に賛成する。|この案に反対する。/);
}
const split = JSON.parse(await readFile(new URL('./fixtures/mandate-replay-split.json', import.meta.url), 'utf8'));
assert.equal(validateMandateBundle(split).cohortIds.length, 6);
const splitOutput = execFileSync(process.execPath, ['--import', 'tsx', 'scripts/compare-mandates.mjs',
  'tests/fixtures/mandate-replay-split.json'], { cwd: process.cwd(), env, encoding: 'utf8' });
const splitReport = JSON.parse(splitOutput);
assert.equal(splitReport.scores.aAveragePct, 50);
assert.equal(splitReport.diagnostics.laterDirectStatements.compared, 4);
assert.equal(splitReport.execution.fixture.calls, 18);
const cliReport = JSON.parse(output);
assert.equal(cliReport.scores.aAveragePct, 60);
assert.equal(cliReport.execution.fixture.calls, 9);
for (const args of [
  ['--live', '--allow-external-processing', '--provider', 'openai', '--model', 'gpt-6-luna'],
  ['--live', '--allow-external-processing', '--provider', 'openai', '--model', 'gpt-6-luna', '--max-usd', '1.01'],
]) {
  const bad = await import('node:child_process').then(({ spawnSync }) => spawnSync(process.execPath,
    ['--import', 'tsx', 'scripts/compare-mandates.mjs', path.pathname, ...args], { cwd: process.cwd(), encoding: 'utf8', env }));
  assert.notEqual(bad.status, 0);
  assert.equal(bad.stdout, '', 'invalid budget fails before any replay/provider work');
}
console.log('[PASS] frozen mandate replay, privacy gates, later-statement separation, offline determinism, and aggregate-only CLI');
