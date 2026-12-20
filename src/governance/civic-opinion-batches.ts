import type { CivicSource, NecessityReview } from './civic-review.js';
import { canonicalJson, sha256 } from './policy.js';

export const CIVIC_REVIEW_MAX_SOURCES = 500;
export const CIVIC_REVIEW_MAX_SOURCE_TEXT = 60_000;
const MAX_AGENDA_SOURCES = 500;
const MAX_AGENDA_TEXT = 60_000;
const MAX_BATCH_CONTEXT_SOURCES = 20;
const MAX_BATCH_CONTEXT_TEXT = 10_000;

export interface CivicOpinionBatch {
  opinions: CivicSource[];
  duplicateOpinionIds: Array<{ id: string; duplicateOf: string; textHash: string }>;
  index: number;
  count: number;
}

export function sourcesForCivicOpinionBatch(input: {
  requiredEvidence: readonly CivicSource[];
  opinions: readonly CivicSource[];
  context: readonly CivicSource[];
}): CivicSource[] {
  const sources = [...input.requiredEvidence, ...input.opinions];
  const ids = new Set(sources.map((source) => source.id));
  let chars = sources.reduce((sum, source) => sum + source.text.length, 0);
  let contextCount = 0;
  let contextChars = 0;
  for (
    const source of [...input.context].sort((a, b) =>
      (b.observedAt ?? 0) - (a.observedAt ?? 0) || a.id.localeCompare(b.id)
    )
  ) {
    assertSource(source);
    if (
      ids.has(source.id) || sources.length >= CIVIC_REVIEW_MAX_SOURCES ||
      contextCount >= MAX_BATCH_CONTEXT_SOURCES || contextChars + source.text.length > MAX_BATCH_CONTEXT_TEXT ||
      chars + source.text.length > CIVIC_REVIEW_MAX_SOURCE_TEXT
    ) continue;
    ids.add(source.id);
    sources.push(source);
    chars += source.text.length;
    contextChars += source.text.length;
    contextCount++;
  }
  return sources;
}

function assertSource(source: CivicSource): void {
  if (
    !source || typeof source.id !== 'string' || !source.id || typeof source.text !== 'string' ||
    !source.text.trim()
  ) {
    throw new Error('invalid civic batch source');
  }
}

/** Preserve every opinion record, but send identical cleaned text once and retain its audit mapping. */
export function distinctCivicOpinions(opinions: readonly CivicSource[]): {
  opinions: CivicSource[];
  duplicateOpinionIds: Array<{ id: string; duplicateOf: string; textHash: string }>;
} {
  const ordered = [...opinions].sort((a, b) =>
    (a.observedAt ?? 0) - (b.observedAt ?? 0) || a.id.localeCompare(b.id)
  );
  const byText = new Map<string, CivicSource>();
  const distinct: CivicSource[] = [];
  const duplicateOpinionIds: Array<{ id: string; duplicateOf: string; textHash: string }> = [];
  const seenIds = new Set<string>();
  for (const opinion of ordered) {
    assertSource(opinion);
    if (opinion.kind !== 'opinion' || seenIds.has(opinion.id)) {
      throw new Error('invalid or duplicate civic opinion');
    }
    seenIds.add(opinion.id);
    const digest = sha256(opinion.text);
    const representative = byText.get(digest);
    if (representative) {
      duplicateOpinionIds.push({ id: opinion.id, duplicateOf: representative.id, textHash: digest });
    } else {
      byText.set(digest, opinion);
      distinct.push(opinion);
    }
  }
  return { opinions: distinct, duplicateOpinionIds };
}

/** Issue evidence is mandatory in every batch. Opinions are oldest first and none are truncated. */
export function planCivicOpinionBatches(input: {
  requiredEvidence: readonly CivicSource[];
  opinions: readonly CivicSource[];
}): CivicOpinionBatch[] {
  const required = [...input.requiredEvidence];
  const { opinions, duplicateOpinionIds } = distinctCivicOpinions(input.opinions);
  const ids = new Set<string>();
  let requiredChars = 0;
  for (const source of required) {
    assertSource(source);
    if (ids.has(source.id)) throw new Error('duplicate required civic evidence');
    ids.add(source.id);
    requiredChars += source.text.length;
  }
  if (required.length > CIVIC_REVIEW_MAX_SOURCES || requiredChars > CIVIC_REVIEW_MAX_SOURCE_TEXT) {
    throw new Error('required civic evidence exceeds the bounded review input');
  }
  for (const opinion of opinions) {
    if (ids.has(opinion.id)) throw new Error('civic opinion conflicts with required evidence');
    ids.add(opinion.id);
  }

  const groups: CivicSource[][] = [];
  let group: CivicSource[] = [];
  let chars = requiredChars;
  for (const opinion of opinions) {
    if (opinion.text.length > CIVIC_REVIEW_MAX_SOURCE_TEXT - requiredChars) {
      throw new Error('an opinion exceeds the bounded review input');
    }
    if (
      group.length + required.length >= CIVIC_REVIEW_MAX_SOURCES ||
      chars + opinion.text.length > CIVIC_REVIEW_MAX_SOURCE_TEXT
    ) {
      if (group.length === 0) throw new Error('an opinion cannot fit in a bounded review input');
      groups.push(group);
      group = [];
      chars = requiredChars;
    }
    group.push(opinion);
    chars += opinion.text.length;
  }
  if (group.length || groups.length === 0) groups.push(group);
  return groups.map((batchOpinions, index) => ({
    opinions: batchOpinions,
    duplicateOpinionIds: index === 0 ? duplicateOpinionIds : [],
    index: index + 1,
    count: groups.length,
  }));
}

/** Bounded sample for daily agenda review; final necessity review uses the exhaustive batch planner. */
export function selectCivicAgendaSources(sources: readonly CivicSource[]): CivicSource[] {
  const selected: CivicSource[] = [];
  const ids = new Set<string>();
  let chars = 0;
  for (
    const source of [...sources].sort((a, b) =>
      (b.observedAt ?? 0) - (a.observedAt ?? 0) || a.id.localeCompare(b.id)
    )
  ) {
    assertSource(source);
    if (ids.has(source.id)) continue;
    if (selected.length >= MAX_AGENDA_SOURCES || chars + source.text.length > MAX_AGENDA_TEXT) continue;
    selected.push(source);
    ids.add(source.id);
    chars += source.text.length;
  }
  return selected;
}

function combineField(reviews: readonly NecessityReview[], field: keyof NecessityReview): string {
  const values = [...new Set(reviews.map((review) => String(review[field]).trim()).filter(Boolean))];
  let result = '';
  for (const value of values) {
    const line = `${result ? '\n' : ''}${value}`;
    if (result.length + line.length > 1_800) {
      result += `${result ? '\n' : ''}${value.slice(0, Math.max(0, 1_800 - result.length - 1))}`;
      break;
    }
    result += line;
  }
  return result || '複数の資料群を個別に確認しました。';
}

/** Proceed is allowed only when every independently reviewed batch agrees. */
export function aggregateCivicNecessity(reviews: readonly NecessityReview[]): NecessityReview {
  if (reviews.length === 0) throw new Error('civic necessity review has no batches');
  const first = reviews[0]!;
  if (reviews.some((review) => review.issueHash !== first.issueHash || review.draftHash !== first.draftHash)) {
    throw new Error('civic necessity batches reviewed different targets');
  }
  const verdict = reviews.every((review) => review.verdict === 'proceed')
    ? 'proceed'
    : reviews.every((review) => review.verdict === 'close')
    ? 'close'
    : 'revise';
  return {
    verdict,
    reason: reviews.length === 1
      ? first.reason
      : `意見と根拠を${reviews.length}回に分けて確認しました。${
        verdict === 'proceed'
          ? '全ての審査で必要性を確認しました'
          : verdict === 'close'
          ? '全ての審査で立法を見送る理由を確認しました'
          : '審査結果に相違があるため、この案を修正します'
      }。\n${
        combineField(
          [...reviews].sort((a, b) => Number(b.verdict === verdict) - Number(a.verdict === verdict)),
          'reason',
        )
      }`,
    evidenceIds: [...new Set(reviews.flatMap((review) => review.evidenceIds))],
    currentSituation: combineField(reviews, 'currentSituation'),
    opinionAssessment: combineField(reviews, 'opinionAssessment'),
    maintainComparison: combineField(reviews, 'maintainComparison'),
    lighterAlternative: combineField(reviews, 'lighterAlternative'),
    rightsAndBurden: combineField(reviews, 'rightsAndBurden'),
    implementationAndRemedy: combineField(reviews, 'implementationAndRemedy'),
    issueHash: first.issueHash,
    draftHash: first.draftHash,
  };
}

export function civicReviewBatchHash(
  issueHash: string,
  draftHash: string,
  sources: readonly CivicSource[],
): string {
  return sha256(canonicalJson({
    issueHash,
    draftHash,
    sources: sources.map(({ id, kind, text, observedAt }) => ({
      id,
      kind,
      textHash: sha256(text),
      ...(observedAt === undefined ? {} : { observedAt }),
    })),
  }));
}
