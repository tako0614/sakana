import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PolityStorage } from '../host/physics/storage.ts';
import { adjudicateInitialReport } from '../laws/police/cases.ts';
import { INITIAL_CONSTITUTION } from '../constitution/charter.ts';
import { UNTRUSTED_DATA_SYSTEM_RULE } from '../host/physics/prompt-guard.ts';
import { charterText } from '../laws/shared/charter-text.ts';
import { INITIAL_SERVER_STATUTES, resolveStatuteForRuleId } from '../laws/conduct/index.ts';
import { PATROL_RULE_IDS, PATROL_TOOLS } from '../laws/police/patrol.ts';
import { readRuleFile, reviewPrompt } from '../laws/police/procedure.ts';

const statutes = INITIAL_SERVER_STATUTES;
const policing = ['report', 'channel', 'patrol'].map((role) => reviewPrompt(role));
const judging = ['trial', 'appeal'].map((role) => reviewPrompt(role));
for (const article of INITIAL_CONSTITUTION.articles) assert.ok(charterText().includes(article.text));
for (const prompt of [...policing, ...judging]) {
  assert.equal(prompt.split(UNTRUSTED_DATA_SYSTEM_RULE).length, 2);
  assert.doesNotMatch(prompt, /誤検知ゼロを最優先|有罪時参考目安/);
}
for (const statute of statutes) {
  const triage = reviewPrompt('triage', statute);
  for (const other of statutes) {
    if (other !== statute) assert.ok(!triage.includes(`（police/${other.id}）`));
  }
  for (const prompt of [...policing, ...judging, triage]) {
    assert.equal(prompt.split(`（police/${statute.id}）`).length, 2);
    for (const clause of [...statute.elements, ...statute.explicitExemptions]) assert.ok(prompt.includes(clause));
  }
  for (const prompt of [...policing, triage]) {
    assert.ok(!prompt.includes(statute.sanctionGuideline.firstOffense));
    if (statute.enforcementPosture === 'punitive') {
      for (const clause of statute.arrestCriteria.forbidArrestWhen) assert.ok(prompt.includes(clause));
    }
  }
  for (const prompt of judging) {
    assert.ok(prompt.includes(statute.sanctionGuideline.firstOffense));
    assert.ok(prompt.includes(statute.sanctionGuideline.severeOrRepeat));
    assert.ok(!prompt.includes('仮拘束の条件'));
  }
  for (const id of statute.detectorRuleIds) {
    assert.equal(resolveStatuteForRuleId(id), statute, `Conflicting detector owner: ${id}`);
  }
  assert.equal(PATROL_RULE_IDS.includes('police/' + statute.id), statute.enforcementPosture === 'punitive');
}
const patrolTool = PATROL_TOOLS.find((tool) => tool.function.name === 'file_patrol_violation');
assert.deepEqual(patrolTool.function.parameters.properties.ruleId.enum, PATROL_RULE_IDS);
assert.equal(resolveStatuteForRuleId('police/invite-spam').id, 'anti-spam-harassment');

// Simulate an amendment only in this isolated process. No prompt template needs editing.
const statute = statutes[0];
const before = statute.explicitExemptions;
try {
  statute.explicitExemptions = ['テスト改正で追加された対象外の事例'];
  for (const role of ['report', 'channel', 'patrol', 'trial', 'appeal', 'triage']) {
    const prompt = reviewPrompt(role, role === 'triage' ? statute : undefined);
    assert.ok(prompt.includes(statute.explicitExemptions[0]));
    assert.ok(!prompt.includes(before[0]));
  }
} finally {
  statute.explicitExemptions = before;
}

const source = readFileSync(new URL('../laws/conduct/index.ts', import.meta.url), 'utf8');
const startLine = source.split('\n').findIndex((line) => line.includes("id: 'sharing-and-promotion'")) + 1;
assert.ok(startLine > 0);
const page = readRuleFile(process.cwd(), { file: 'index.ts', startLine });
assert.equal(page.path, 'laws/conduct/index.ts');
assert.ok(page.content.startsWith(startLine + ':'));
assert.match(page.content, /sharing-and-promotion/);
assert.notEqual(readRuleFile(process.cwd(), { file: '../../config.ts' }).path, 'config.ts');

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
try {
  let captured;
  const ctx = {
    now: () => 1800000000000, log() {},
    host: { canonicalAi: async (request) => {
      captured = request;
      return {
        provider: 'openai', model: 'fixture', finishReason: 'stop', toolCalls: [],
        text: JSON.stringify({ guilty: true, statuteId: 'no-od-drugs', reason: '対象行為を確認', severity: 'low', arrestNeeded: true,
          durationMinutes: 99999, indefiniteBanRole: true, recommendBanOrKick: true }),
        usage: { promptTokens: 1, completionTokens: 1, estimatedUsd: 0 },
      };
    } },
  };
  const decision = await adjudicateInitialReport(ctx, storage, {
    guildId: 'g', targetUserId: 'u', evidenceSummary: 'fixture-only-evidence',
  });
  assert.equal(captured.messages[0].content, reviewPrompt('report'));
  assert.ok(!captured.messages[0].content.includes('fixture-only-evidence'));
  assert.match(captured.messages[1].content, /UNTRUSTED_REPORT_EVIDENCE_/);
  assert.deepEqual(decision, { guilty: true, statuteId: 'no-od-drugs', severity: 'low', reason: '対象行為を確認', arrestNeeded: false, arrestReason: '' });
} finally {
  storage.close();
}
console.log('[PASS] Charter, amendment propagation, stage-specific law, registry ownership and source lookup');
