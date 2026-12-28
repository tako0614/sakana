import { personalText } from '../laws/democracy/memory.ts';
import { createHash } from 'node:crypto';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hasText = value => typeof value === 'string' && value.trim().length > 0;
const evidenceText = source => source?.kind === 'public-history' ? source.content : source?.text;

/** Validate an already-anonymized, frozen replay bundle. Never guesses a cohort. */
export function validateMandateBundle(bundle) {
  if (!bundle || bundle.schema !== 'sakana.mandate-replay/v1' || bundle.cohortFrozen !== true || bundle.anonymized !== true ||
      bundle.experimentPolicy !== 'A-A-repeat-B/v1' || !hasText(bundle.promptPolicyVersion) || !hasText(bundle.scorePolicyVersion)) {
    throw new Error('Invalid replay bundle: expected frozen v1 cohort');
  }
  if (!Number.isFinite(Date.parse(bundle.cutoffAt)) || !hasText(bundle.sourcePolicyVersion)) {
    throw new Error('Invalid replay bundle: cutoff and source policy are required');
  }
  if (!bundle.case || !hasText(bundle.case.id) || !hasText(bundle.case.currentState) ||
      !hasText(bundle.case.proposedChange) || !hasText(bundle.case.impactBrief)) {
    throw new Error('Invalid replay bundle: case needs current state, proposed change, and impact brief');
  }
  if (!Array.isArray(bundle.residents) || !bundle.residents.length) throw new Error('Invalid replay bundle: empty cohort');
  const seen = new Set();
  const sourceIds = new Set();
  const cutoff = Date.parse(bundle.cutoffAt);
  for (const resident of bundle.residents) {
    if (!hasText(resident.id) || seen.has(resident.id)) throw new Error('Invalid replay bundle: resident aliases must be unique');
    seen.add(resident.id);
    if (resident.optedOut !== false || resident.memberActive !== true) throw new Error('Frozen cohort includes an ineligible resident');
    if (!Array.isArray(resident.sources) || !resident.sources.length) throw new Error('Resident has no eligible evidence');
    for (const source of resident.sources) {
      if (!hasText(source.id) || !hasText(evidenceText(source)) || !Number.isFinite(Date.parse(source.createdAt)) || Date.parse(source.createdAt) > cutoff) {
        throw new Error('Evidence is missing or after the replay cutoff');
      }
      if (source.kind === 'public-history' && !personalText(source.content)) throw new Error('Evidence has no personal text');
      if (source.kind === 'public-history' && (!hasText(bundle.communityId) || source.guildId !== bundle.communityId ||
          source.authorId !== resident.id || !hasText(source.channelId))) {
        throw new Error('Public history must belong to the frozen community and resident alias');
      }
      if (sourceIds.has(source.id)) throw new Error('Evidence source ids must be globally unique');
      sourceIds.add(source.id);
      if (source.visibility !== 'public' || source.currentlyVisible !== true || source.withdrawn !== false ||
          source.editedAfterCutoff !== false || !hasText(source.cutoffRevisionId) ||
          source.currentRevisionId !== source.cutoffRevisionId) {
        throw new Error('Evidence is not currently public and unchanged since the cutoff');
      }
      if (source.kind !== 'public-history' && source.kind !== 'opinion-letter') throw new Error('Unknown evidence source kind');
      if (source.kind === 'opinion-letter' && source.anonymous !== true) throw new Error('Opinion letters must be anonymous');
    }
  }
  const direct = bundle.directLaterStatements ?? [];
  if (!Array.isArray(direct)) throw new Error('Invalid direct-later comparison set');
  for (const statement of direct) {
    if (!hasText(statement.sourceId) || sourceIds.has(statement.sourceId)) throw new Error('Direct statement source ids must be globally unique');
    sourceIds.add(statement.sourceId);
    if (!seen.has(statement.residentId) || !hasText(statement.text) || !Number.isFinite(Date.parse(statement.createdAt)) || Date.parse(statement.createdAt) <= cutoff) {
      throw new Error('Direct statements must be later than cutoff and belong to frozen aliases');
    }
    if (statement.currentlyVisible !== true || statement.optedOut !== false || statement.withdrawn !== false ||
        statement.editedAfterStatement !== false || !hasText(statement.statementRevisionId) ||
        statement.currentRevisionId !== statement.statementRevisionId || !['supports', 'opposes'].includes(statement.explicitPosition)) {
      throw new Error('Direct statement must be currently public, eligible, and explicit');
    }
  }
  return { cutoff, cohortIds: bundle.residents.map(r => r.id), inputHash: hash(bundle) };
}

export function makeResidentReading(bundle, resident, mode) {
  if (mode !== 'A' && mode !== 'B') throw new Error('Unknown reading mode');
  const sources = [...resident.sources].sort((a, b) =>
    Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id));
  const originalBlocks = sources.map(s => s.kind === 'public-history'
    ? JSON.stringify([new Date(s.createdAt).toISOString(), '本人', personalText(s.content)])
    : new Date(s.createdAt).toISOString() + ' [匿名意見書] ' + JSON.stringify(s.text));
  return {
    originalBlocks,
    effectiveText: originalBlocks.join('\n'),
    memory: { totalMessages: sources.length, selectedIds: sources.map(s => s.id) },
    impactBrief: bundle.case.impactBrief,
    currentState: bundle.case.currentState,
    proposedChange: bundle.case.proposedChange,
    change: `現状:\n${bundle.case.currentState}\n提案する具体的変更:\n${bundle.case.proposedChange}`,
    mode,
  };
}

export function aggregateTenths(values, denominator = values.length) {
  if (!Number.isInteger(denominator) || denominator < 0 || values.some(v => !Number.isFinite(v) || v < 0 || v > 1000)) {
    throw new Error('Invalid tenths aggregate');
  }
  return denominator ? values.reduce((a, b) => a + Math.round(b), 0) / denominator / 10 : null;
}

function assertExactScoreRows(rows, expectedIds, modes) {
  const expected = new Set(expectedIds.flatMap(id => modes.map(mode => `${id}:${mode}`)));
  if (!Array.isArray(rows) || rows.length !== expected.size) throw new Error('Replay score count mismatch');
  const seen = new Set();
  for (const row of rows) {
    const key = `${row?.id}:${row?.mode}`;
    if (!row || !expected.has(key) || seen.has(key) || !Number.isInteger(row.scoreTenths) || row.scoreTenths < 0 || row.scoreTenths > 1000) {
      throw new Error('Replay scores contain an unexpected, duplicate, or invalid row');
    }
    seen.add(key);
  }
  if (seen.size !== expected.size) throw new Error('Replay score set incomplete');
}

export function compareScores({ residents, readings, repeats, directLaterStatements = [] }) {
  const ordered = residents.map(r => r.id);
  assertExactScoreRows(readings, ordered, ['A', 'B']);
  assertExactScoreRows(repeats, ordered, ['A']);
  const scoreMap = new Map(readings.map(x => [`${x.id}:${x.mode}`, x.scoreTenths]));
  const repeatMap = new Map(repeats.map(x => [x.id, x.scoreTenths]));
  const a = ordered.map(id => scoreMap.get(`${id}:A`));
  const b = ordered.map(id => scoreMap.get(`${id}:B`));
  const repeatA = ordered.map(id => repeatMap.get(id));
  if (a.some(x => !Number.isInteger(x)) || b.some(x => !Number.isInteger(x)) || ordered.some(id => !Number.isInteger(repeatMap.get(id)))) {
    throw new Error('Incomplete replay score set');
  }
  const min = a.map((x, i) => Math.min(x, b[i]));
  const direct = new Map();
  for (const row of directLaterStatements) {
    const prior = direct.get(row.residentId);
    if (prior && prior !== row.explicitPosition) direct.set(row.residentId, 'mixed');
    else if (!prior) direct.set(row.residentId, row.explicitPosition);
  }
  const directRows = ordered.filter(id => direct.has(id) && direct.get(id) !== 'mixed').map(id => ({ id, position: direct.get(id), a: scoreMap.get(`${id}:A`) }));
  const directOpposite = directRows.filter(r => r.position === 'supports' ? r.a < 500 : r.a > 500).length;
  const reverseCount = a.filter((x, i) => (x > 500 && b[i] <= 500) || (x <= 500 && b[i] > 500)).length;
  const maxRepeatDrift = a.reduce((max, value, i) => Math.max(max, Math.abs(value - repeatA[i])), 0);
  const aAverageTenths = a.reduce((sum, value) => sum + value, 0) / ordered.length;
  const repeatAverageTenths = repeatA.reduce((sum, value) => sum + value, 0) / ordered.length;
  return {
    cohort: { count: ordered.length, denominator: ordered.length },
    scores: {
      aAveragePct: aggregateTenths(a),
      bAveragePct: aggregateTenths(b),
      minInterpretationAveragePct: aggregateTenths(min),
      leaveLargestPositiveContributionPct: null,
    },
    diagnostics: {
      repeatDrift: {
        compared: ordered.length, denominator: ordered.length,
        changed: ordered.filter(id => scoreMap.get(`${id}:A`) !== repeatMap.get(id)).length,
        maxAbsolutePoints: maxRepeatDrift / 10,
        aAveragePct: aAverageTenths / 10,
        repeatAveragePct: repeatAverageTenths / 10,
        proposalDecisionFlipCount: Number((aAverageTenths > 500) !== (repeatAverageTenths > 500)),
        proposalDenominator: 1,
      },
      interpretation: {
        proposalDecisionFlipCount: Number((aAverageTenths > 500) !== (aggregateTenths(b) > 50)),
        proposalDenominator: 1, changed: ordered.filter((_, i) => a[i] !== b[i]).length, denominator: ordered.length, reversedAcross50: reverseCount, reverseDenominator: ordered.length },
      personScoresAtOrBelow50: { aCount: a.filter(x => x <= 500).length, aDenominator: ordered.length, conservativeCount: min.filter(x => x <= 500).length, conservativeDenominator: ordered.length },
      laterDirectStatements: { explicit: directRows.length, denominator: ordered.length, compared: directRows.length, oppositeToA: directOpposite, oppositeDenominator: directRows.length },
    },
  };
}

export function makePublicReport(bundle, result, usage) {
  return {
    schema: 'sakana.mandate-replay-report/v1',
    caseId: bundle.case.id,
    cutoffAt: bundle.cutoffAt,
    sourcePolicyVersion: bundle.sourcePolicyVersion,
    promptPolicyVersion: bundle.promptPolicyVersion,
    scorePolicyVersion: bundle.scorePolicyVersion,
    experimentPolicy: bundle.experimentPolicy,
    cohort: result.cohort,
    scores: result.scores,
    stabilityExperiment: result.stabilityExperiment,
    proposalHolds: result.proposalHolds,
    diagnostics: result.diagnostics,
    execution: usage,
    notice: '適合度の比較であり、本人の投票・同意・支持率を示さない。直接表明との比較は後日表明のある対象だけ。',
  };
}
