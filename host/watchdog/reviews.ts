import { validatePolicyRationale } from '../../constitution/policy-rationale.js';
import { createHash, createHmac } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { appendFile, readFile, rename, rm, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ballotChange } from '../../constitution/assessment-change.js';
import { canonicalJson } from '../../constitution/audit.js';
import { stabilityDecision, summarizeStability } from '../../constitution/stability.js';
import { meanApprovalPct } from '../../constitution/approval.js';
import { classifyAmendmentTier, verifyPatchSecurityGate } from '../../constitution/amendment.js';
import { checkMandateScope } from '../../constitution/mandate-scope.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import { verifyConstitutionalClosure } from '../../constitution/closure.js';
import type { BallotProgress, BallotReading } from '../../laws/democracy/ballot.js';
import type { SlotActivationResult } from './index.js';
import type { GateEvidence, WatchdogSlotState } from '../../constitution/types.js';
import { candidateDiff, candidateIdentity } from './candidate.js';
import { runGit } from './git-ops.js';
import { gateSummary, scoreDigest, type IndependentReviewer, type ReviewBinding, type ReviewCheckpoint, type ReviewJob,
  type ReviewRequest, type ReviewResult, type ReviewStatus } from './review-contract.js';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const unavailable = '審査を完了できませんでした。同じ資料で再確認します。';

interface Journal {
  binding: ReviewBinding;
  request: ReviewJob['request'];
  progress?: ReviewJob['progress'];
  // Old journals contain their full pending snapshot inline.
  externalReadings?: true;
  priorCourt?: ReviewJob['priorCourt'];
  result?: ReviewResult;
  consumed?: boolean;
  activation?: SlotActivationResult;
  enactedAtMs?: number;
  vetoDeadlineMs?: number;
}

export function validateReviewRequest(input: ReviewRequest) {
  if (!validatePolicyRationale(input.rationale)) throw new Error('Missing policy rationale');
  const ref = input.policyReference;
  if (ref !== undefined && (!ref || !/^[a-f0-9]{24}$/.test(ref.frameId) ||
      (ref.planningFrameId !== undefined && !/^[a-f0-9]{24}$/.test(ref.planningFrameId)) ||
      !/^[a-f0-9]{64}$/.test(ref.digest))) throw new Error('Invalid review policy reference');
  if (input.sourceMessageIds !== undefined && (!Array.isArray(input.sourceMessageIds) ||
      input.sourceMessageIds.length > 6 || new Set(input.sourceMessageIds).size !== input.sourceMessageIds.length ||
      input.sourceMessageIds.some(i => typeof i !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(i)))) {
    throw new Error('Invalid review sources');
  }
  if (Object.hasOwn(Object.prototype, input.proposalId) || !validId.test(input.proposalId) || !validId.test(input.guildId) ||
      ![input.proposalId, input.guildId, input.baseCommit, input.candidateCommit].every(v => typeof v === 'string' && !!v) ||
      !/^[0-9a-f]{40}$/.test(input.baseCommit) || !/^[0-9a-f]{40}$/.test(input.candidateCommit)) {
    throw new Error('Invalid review identity');
  }
}

/** Recompute every aggregate before issuing or using a receipt. */
function checkBallot(result: ReviewResult) {
  const { score, binding } = result;
  const a = score?.assessment;
  if (!score || !a || !score.consistencyChecksPassed || !a.model || !a.rulesVersion ||
      a.asOfMs !== binding.asOfMs || !digestPattern.test(a.impactDigest) || !digestPattern.test(a.inputDigest)) {
    throw new Error('Incomplete review assessment');
  }
  const ids = score.entries.map(e => e.userId).sort();
  if (!ids.length || score.totalActiveCitizens !== ids.length || score.evaluatedCitizens !== ids.length ||
      new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string' || !id) ||
      a.electorateDigest !== hash([binding.guildId, binding.asOfMs, ids])) throw new Error('Inconsistent review electorate');
  let total = 0;
  for (const row of score.entries) {
    if (!Number.isFinite(row.approvalPct) || row.approvalPct < 0 || row.approvalPct > 100) throw new Error('Invalid score');
    total += Math.round(row.approvalPct * 10);
  }
  const margin = (total - 500 * ids.length) / 10;
  if (score.stability) {
    // H_old's gate determines which test has been adopted. Invalid exact
    // totals are never acceptable even when the running supervisor is older.
    stabilityDecision(score.stability, 'paired_single');
  }
  if (!['pass', 'reject', 'hold'].includes(score.decision ?? '') ||
      (margin <= 0 && score.decision !== 'reject') ||
      (margin > 0 && score.decision === 'reject') || (score.decision === 'hold' && !score.stability)) {
    throw new Error('Invalid review decision');
  }
  if (margin !== score.weightedMargin || meanApprovalPct(margin, ids.length) !== score.approvalRatePct ||
      (score.stability && (score.stability.count !== ids.length || score.stability.aTenths !== total)) ||
      (score.decision === 'pass') !== score.recommended || (score.recommended && margin <= 0)) {
    throw new Error('Inconsistent review tally');
  }
}

function readingKey(row: BallotReading): string {
  if (typeof row.userId !== 'string' || !row.userId || (row.reading !== 'A' && row.reading !== 'B') ||
      !digestPattern.test(row.contextHash) || !Number.isFinite(row.approvalPct) ||
      row.approvalPct < 0 || row.approvalPct > 100 || Math.round(row.approvalPct * 10) / 10 !== row.approvalPct) {
    throw new Error('Invalid individual assessment');
  }
  return row.userId + '/' + row.reading;
}

// Verify the entire signed checkpoint set once, before deleting its private
// intermediate readings. Activation later verifies the sealed aggregate.
function validateReadings(result: ReviewResult, progress: ReviewJob['progress']) {
  const score = result.score!;
  const assessment = score.assessment!;
  if (!progress || canonicalJson(progress.assessment) !== canonicalJson(assessment) ||
      progress.impactBrief !== score.impactBrief) throw new Error('Missing final assessment checkpoint');
  const mode = assessment.stabilityMode;
  const ids = score.entries.map(r => r.userId);
  const readings = new Map<string, number>();
  for (const r of progress.records) {
    const key = readingKey(r);
    if (readings.has(key)) throw new Error('Duplicate individual assessment');
    readings.set(key, r.approvalPct);
  }
  if (readings.size !== ids.length * (mode === 'off' ? 1 : 2) ||
      score.entries.some(row => readings.get(row.userId + '/A') !== row.approvalPct)) {
    throw new Error('Individual assessments do not match electorate');
  }
  if (mode === 'off') {
    if (score.stability || score.decision !== (score.weightedMargin > 0 ? 'pass' : 'reject')) throw new Error('Unexpected stability condition');
    return;
  }
  const totals = summarizeStability(ids.map(userId => ({
    userId, a: readings.get(userId + '/A')!, b: readings.get(userId + '/B')!,
  })), ids);
  if (canonicalJson(totals) !== canonicalJson(score.stability) || stabilityDecision(totals, mode) !== score.decision) {
    throw new Error('Invalid stability result');
  }
}

function stateFor(result: ReviewResult, progress: ReviewJob['progress']): ReviewStatus {
  if (result.inputState === 'changed') return 'stale_conflict';
  if (result.inputState === 'corrected') return 'mandate_held';
  if (result.testPassed && result.courtApproved && result.score?.totalActiveCitizens === 0 &&
      result.score.evaluatedCitizens === 0 && !result.score.entries.length) return 'ballot_rejected';
  if (result.incomplete) return 'review_pending';
  if (result.testPassed !== true) return 'sandbox_failed';
  if (result.courtApproved !== true) return 'court_rejected';
  if (!result.score || result.score.decision === 'incomplete') return 'review_pending';
  checkBallot(result);
  validateReadings(result, progress);
  if (result.score.decision === 'hold') return 'mandate_held';
  return result.score.decision === 'pass' ? 'reviewed_approved' : 'ballot_rejected';
}

function reasonOf(r: ReviewResult): string {
  switch (r.status) {
    case 'reviewed_approved': return '審査が完了しました。';
    case 'review_pending': return unavailable;
    case 'mandate_held': return r.inputState === 'corrected'
      ? '評価の訂正が認められたため、施行を保留します。'
      : '安定性の成立条件を満たしません。変更の必要性と手段について話し合ってください。';
    case 'stale_conflict': return '審査の基点または資料が変わりました。新しい議案として再審査が必要です。';
    case 'ballot_rejected': return r.score?.totalActiveCitizens === 0
      ? '対象者がいないため、現状を維持します。'
      : '平均適合度が50%を超えなかったため現状を維持します。';
    case 'court_rejected': return r.courtNotes;
    case 'sandbox_failed': return '独立した検証を通過しませんでした。';
  }
}

/** Private to the watchdog. Untrusted RPC clients can request a review,
 * never write a result or submit a claimed receipt for signing. */
export class ReviewBook {
  private readonly dir: string;
  private readonly running = new Map<string, Promise<ReviewResult>>();
  constructor(private readonly repo: string, root: string, private readonly key: string) {
    this.dir = join(root, 'reviews');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
  }
  private mac(name: string, json: string) {
    return createHmac('sha256', this.key).update('sakana-review-v1\0' + name + '\0' + json).digest('hex');
  }
  private sealed(name: string, value: unknown) {
    const json = JSON.stringify(value);
    return JSON.stringify({ json, mac: this.mac(name, json) });
  }
  private put(name: string, value: unknown) {
    const path = join(this.dir, name);
    const tmp = path + '.tmp';
    writeFileSync(tmp, this.sealed(name, value), { mode: 0o600, flush: true });
    renameSync(tmp, path);
  }
  private async checkpoint(name: string, value: Journal | number) {
    // Flush each completed assessment without blocking the Observer IPC loop.
    const path = join(this.dir, name);
    const tmp = path + '.progress';
    await writeFile(tmp, this.sealed(name, value), { mode: 0o600, flush: true });
    await rename(tmp, path);
  }
  private unseal<T>(name: string, data: string): T {
    const { json, mac } = JSON.parse(data);
    if (typeof json !== 'string' || mac !== this.mac(name, json)) throw new Error('Invalid Watchdog review record');
    return JSON.parse(json) as T;
  }
  private get<T>(name: string): T | undefined {
    const path = join(this.dir, name);
    if (!existsSync(path)) return undefined;
    return this.unseal<T>(name, readFileSync(path, 'utf8'));
  }

  /** Acknowledge a row only after its signed byte boundary is durable. A
   * disconnected writer can leave an uncommitted tail, never a partial vote. */
  private async openReadings(journal: Journal) {
    const { reviewId, asOfMs } = journal.binding;
    const path = join(this.dir, reviewId + '.readings');
    const cursor = reviewId + '.bytes';
    const rowName = (i: number) => reviewId + '/reading/' + i;
    const records = new Map<string, BallotReading>();
    let bytes = 0;
    if (journal.externalReadings) {
      const end = this.get<number>(cursor);
      const data = await readFile(path);
      if (!journal.progress || end === undefined || !Number.isSafeInteger(end) || end < 0 ||
          end > data.length || (end > 0 && data[end - 1] !== 10)) throw new Error('Invalid Watchdog reading log');
      if (end > 0) {
        for (const line of data.toString('utf8', 0, end - 1).split('\n')) {
          const row = this.unseal<BallotReading>(rowName(records.size), line);
          const key = readingKey(row);
          if (records.has(key)) throw new Error('Duplicate Watchdog reading');
          records.set(key, row);
        }
      }
      if (data.length > end) await truncate(path, end);
      bytes = end;
    } else {
      for (const row of journal.progress?.records ?? []) {
        const key = readingKey(row);
        if (records.has(key)) throw new Error('Duplicate Watchdog reading');
        records.set(key, row);
      }
    }

    const snapshot = (): BallotProgress | undefined => journal.progress &&
      ({ ...journal.progress, records: [...records.values()] });
    let begun = false;
    const save = async (event: ReviewCheckpoint) => {
      const legacy = !('kind' in event);
      if (legacy || event.kind === 'begin') {
        const { assessment, impactBrief, court } = event;
        if (assessment.asOfMs !== asOfMs || (journal.progress &&
            (canonicalJson(assessment) !== canonicalJson(journal.progress.assessment) ||
              impactBrief !== journal.progress.impactBrief))) throw new Error('Review input changed');
        if (!journal.externalReadings) {
          const initial = [...records.values()].map((row, i) => this.sealed(rowName(i), row) + '\n').join('');
          await writeFile(path, initial, { mode: 0o600, flush: true });
          bytes = Buffer.byteLength(initial);
          await this.checkpoint(cursor, bytes);
          const header: Journal = { ...journal, externalReadings: true,
            progress: { assessment: structuredClone(assessment), impactBrief, records: [] },
            priorCourt: structuredClone(court ?? journal.priorCourt) };
          await this.checkpoint(reviewId, header);
          Object.assign(journal, header);
        }
        begun = true;
        if (!legacy) return;
      }
      if (!begun) throw new Error('Missing review header');
      for (const row of legacy ? event.records : [event.record]) {
        const key = readingKey(row);
        const prior = records.get(key);
        if (prior) {
          if (legacy && canonicalJson(prior) === canonicalJson(row)) continue;
          throw new Error('Duplicate Watchdog reading');
        }
        const record = structuredClone(row);
        const line = this.sealed(rowName(records.size), record) + '\n';
        await appendFile(path, line, { mode: 0o600, flush: true });
        bytes += Buffer.byteLength(line);
        await this.checkpoint(cursor, bytes);
        records.set(key, record);
      }
    };
    return { snapshot, save };
  }
  private latest(id: string): Journal | undefined {
    const reviewId = this.get<string>('proposal-' + hash(id));
    if (!reviewId) return undefined;
    const journal = this.get<Journal>(reviewId);
    if (journal?.binding.proposalId !== id || journal.binding.reviewId !== reviewId) throw new Error('Missing Watchdog review');
    return journal;
  }

  async assess(input: ReviewRequest, reviewer: IndependentReviewer, active: () => string, now: () => number) {
    validateReviewRequest(input);
    const { guildId, proposalId, candidateCommit, baseCommit } = input;
    const id = candidateIdentity(this.repo, baseCommit, candidateCommit);
    const substantive = ballotChange(candidateDiff(this.repo, baseCommit, candidateCommit));
    const usage = 'change-' + hash([guildId, baseCommit, substantive ?? id.tree]);
    const other = this.get<string>(usage);
    if (other && other !== proposalId) {
      const prior = this.latest(other);
      if (!prior || !['court_rejected', 'sandbox_failed'].includes(prior.result?.status ?? '')) {
        throw new Error('This change already has a review under another proposal');
      }
    }
    const pending = this.running.get(proposalId);
    const previous = this.latest(proposalId);
    if (previous && previous.binding.guildId !== guildId) throw new Error('Different guild for registered review');
    const same = previous && previous.binding.tree === id.tree && previous.binding.baseCommit === baseCommit;
    if (same && (candidateCommit !== previous.binding.candidateCommit ||
        previous.request.title !== (input.title ?? '').slice(0, 120) ||
        previous.request.summary !== (input.summary ?? '').slice(0, 600) ||
        canonicalJson(previous.request.policyReference ?? null) !== canonicalJson(input.policyReference ?? null) ||
        canonicalJson(previous.request.sourceMessageIds ?? []) !== canonicalJson(input.sourceMessageIds ?? []) ||
        previous.request.deliberationId !== (input.deliberationId ?? '').slice(0, 128) ||
        previous.request.petitionId !== (input.petitionId ?? '').slice(0, 128) ||
        previous.request.evidenceSummary !== (input.evidenceSummary ?? '').slice(0, 1600) ||
        canonicalJson(previous.request.rationale) !== canonicalJson(validatePolicyRationale(input.rationale)))) {
      throw new Error('Review already bound to a different candidate or description');
    }
    if (pending) {
      if (!same) throw new Error('Review already in progress');
      return pending;
    }
    if (active() !== baseCommit) throw new Error('Stale review base');
    if (same && previous.result && previous.result.status !== 'review_pending') {
      if (previous.consumed) throw new Error('Consumed review requires a new proposal');
      if (now() - previous.binding.asOfMs > INITIAL_CONSTITUTION.reviewLifetimeMs) {
        throw new Error('Expired review requires a new proposal');
      }
      return structuredClone(previous.result);
    }
    if (previous && !same && !['court_rejected', 'sandbox_failed'].includes(previous.result?.status ?? '')) {
      throw new Error('New revision requires a new proposal after citizen evaluation');
    }
    let journal: Journal;
    if (same) {
      journal = previous;
    } else {
      const revision = (previous?.binding.revision ?? 0) + 1;
      const asOfMs = now();
      const reviewId = hash([guildId, proposalId, revision, baseCommit, candidateCommit, id.tree, id.diffDigest, asOfMs]);
      const binding = { ...id, guildId, proposalId, revision, candidateCommit, reviewId, asOfMs };
      const text = (v: unknown, n: number) => typeof v === 'string' ? v.slice(0, n) : '';
      journal = { binding, request: { guildId, proposalId, baseCommit, candidateCommit, title: text(input.title, 120),
        summary: text(input.summary, 600), rationale: validatePolicyRationale(input.rationale)!, evidenceSummary: text(input.evidenceSummary, 1600),
        deliberationId: text(input.deliberationId, 128), petitionId: text(input.petitionId, 128),
        sourceMessageIds: [...(input.sourceMessageIds ?? [])],
        ...(input.policyReference ? { policyReference: structuredClone(input.policyReference) } : {}) } };
      this.put(reviewId, journal);
      this.put('proposal-' + hash(proposalId), reviewId);
      this.put(usage, proposalId);
    }
    const work = this.run(journal, reviewer, active, now);
    this.running.set(proposalId, work);
    try { return await work; }
    finally { this.running.delete(proposalId); }
  }

  private async run(journal: Journal, reviewer: IndependentReviewer, active: () => string, now: () => number): Promise<ReviewResult> {
    const { binding, request } = journal;
    const { candidateCommit: sha, baseCommit: base, reviewId } = binding;
    const parents = runGit(this.repo, ['rev-list', '--parents', '-n', '1', sha]);
    if (parents !== sha + ' ' + base) throw new Error('Only the exact reviewed parent can be used');
    const changedFiles = runGit(this.repo, ['diff', '--name-only', '--no-renames', '-z', base, sha]).split('\0').filter(Boolean);
    const diff = candidateDiff(this.repo, base, sha);
    const scope = checkMandateScope(this.repo, base, sha, changedFiles);
    const classified = classifyAmendmentTier(changedFiles, INITIAL_CONSTITUTION, diff);
    if (!changedFiles.length || classified === 'forbidden' || scope.invalid ||
        !verifyConstitutionalClosure(this.repo, sha).passed || !verifyPatchSecurityGate(this.repo, base, sha).passed) {
      throw new Error('Candidate does not pass current source, closure or security policy');
    }
    const tier = scope.protected ? 'constitutional' : classified;
    const readings = await this.openReadings(journal);
    const prior = journal.result?.score;
    const job: ReviewJob = { binding, request, changedFiles, diff, tier, progress: readings.snapshot(),
      previousAssessment: prior?.assessment ? { assessment: prior.assessment, impactBrief: prior.impactBrief ?? '' } : undefined,
      priorCourt: journal.priorCourt ?? (journal.result?.courtApproved && journal.result.judicialInputs
        ? { approved: true, notes: journal.result.courtNotes, inputs: journal.result.judicialInputs } : undefined) };
    const expired = () => now() - binding.asOfMs > INITIAL_CONSTITUTION.reviewLifetimeMs || active() !== base;
    let result: ReviewResult = {
      binding, tier, reviewedAtMs: now(), status: 'review_pending', reason: unavailable,
      testPassed: false, testSummary: '', courtApproved: false, courtNotes: '', incomplete: true,
    };
    if (!expired()) {
      let pendingWrite = Promise.resolve();
      try {
        const evaluated = await reviewer(structuredClone(job), event =>
          pendingWrite = pendingWrite.then(() => readings.save(event)));
        await pendingWrite;
        result = { ...evaluated, binding, tier, reviewedAtMs: now(), status: 'review_pending', reason: unavailable };
        if (result.score) result.score = { ...result.score, policyRationale: request.rationale,
          ...(request.policyReference ? { policyDigest: request.policyReference.digest } : {}) };
        result.status = stateFor(result, readings.snapshot());
        if (evaluated.score && !evaluated.incomplete) result.summary = gateSummary(evaluated.score);
      } catch (error) {
        await pendingWrite.catch(() => {});
        console.warn('[watchdog] Review stopped before completion:', error instanceof Error ? error.name : 'invalid result');
        result.incomplete = true;
        result.status = 'review_pending';
        delete result.score;
      }
    }
    if (expired()) result.status = 'stale_conflict';
    result.reason = reasonOf(result);
    if (result.status !== 'review_pending') {
      delete journal.progress;
      delete journal.externalReadings;
      delete journal.priorCourt;
    }
    journal.result = result;
    this.put(reviewId, journal);
    if (result.status !== 'review_pending') {
      for (const suffix of ['.readings', '.bytes']) {
        await rm(join(this.dir, reviewId + suffix), { force: true });
      }
    }
    return result;
  }

  /** Activation never considers scores unless a completed host review
   * agrees with both the registered commit and the application readback. */
  requireApproval(commit: string, evidence: GateEvidence, now: number): ReviewResult {
    const journal = this.latest(evidence.proposalId);
    const result = journal?.result;
    if (!journal || !result || journal.consumed || result.status !== 'reviewed_approved' || !result.score || !result.summary) {
      throw new Error('A completed Watchdog review is required');
    }
    const b = result.binding;
    if (b.guildId !== evidence.guildId || b.proposalId !== evidence.proposalId ||
        b.candidateCommit !== commit || b.reviewId !== evidence.reviewId || b.revision !== evidence.reviewRevision) {
      throw new Error('Watchdog review identity mismatch');
    }
    if (!Number.isSafeInteger(now) || now < result.reviewedAtMs || now - b.asOfMs > INITIAL_CONSTITUTION.reviewLifetimeMs) {
      throw new Error('Expired Watchdog review');
    }
    const actual = candidateIdentity(this.repo, b.baseCommit, commit);
    if (actual.tree !== b.tree || actual.diffDigest !== b.diffDigest) throw new Error('Reviewed tree mismatch');
    checkBallot(result);
    if (evidence.reviewScoreDigest !== scoreDigest(result.score) || evidence.reviewDiffDigest !== b.diffDigest ||
        journal.request.title !== (evidence.title ?? '') || journal.request.summary !== (evidence.summary ?? '') ||
        !result.testPassed || !result.courtApproved || evidence.testsPassed !== true || evidence.courtApproved !== true ||
        evidence.testSummary !== result.testSummary || evidence.courtNotes !== result.courtNotes ||
        canonicalJson(evidence.socialBallot) !== canonicalJson(result.summary)) {
      throw new Error('Stored results differ from Watchdog review');
    }
    return result;
  }

  async revalidate(commit: string, evidence: GateEvidence, reviewer: IndependentReviewer) {
    const result = this.requireApproval(commit, evidence, evidence.evaluatedAtMs);
    const journal = this.latest(evidence.proposalId)!;
    const { binding, tier, score } = result;
    if (!score?.assessment || !score.impactBrief || !result.judicialInputs) throw new Error('Missing Watchdog review inputs');
    const check = await reviewer({
      binding, request: journal.request, changedFiles: [], tier,
      diff: candidateDiff(this.repo, binding.baseCommit, commit),
      priorCourt: { approved: true, notes: result.courtNotes, inputs: result.judicialInputs },
      verifyOnly: { assessment: score.assessment, impactBrief: score.impactBrief },
    }, () => { throw new Error('A readback cannot submit scores'); });
    if (check.inputState === 'matches') return;
    if (check.inputState !== 'changed' && check.inputState !== 'corrected') throw new Error('Review readback unavailable');
    // Another activation may have completed while the public scope was fetched.
    const latest = this.latest(evidence.proposalId)!;
    if (latest.consumed || latest.binding.reviewId !== binding.reviewId) throw new Error('Consumed Watchdog review');
    const status = check.inputState === 'corrected' ? 'mandate_held' : 'stale_conflict';
    latest.result = { ...result, status, inputState: check.inputState };
    latest.result.reason = reasonOf(latest.result);
    this.put(binding.reviewId, latest);
    throw new Error(check.inputState === 'corrected' ? 'Assessment correction upheld' : 'Review evidence changed');
  }

  postVetoWindow(proposalId: string, guildId: string, commit: string) {
    const journal = this.latest(proposalId);
    if (!journal) return undefined;
    if (!journal.consumed || journal.binding.candidateCommit !== commit || journal.binding.guildId !== guildId ||
        !journal.vetoDeadlineMs || journal.enactedAtMs === undefined) throw new Error('Unregistered post-veto target');
    const tier = journal.activation?.verdict.tier;
    if (!tier || tier !== journal.result?.tier) throw new Error('Missing activation tier');
    if (tier === 'restricted' || tier === 'constitutional') {
      const start = journal.result?.reviewedAtMs;
      if (start === undefined || start > journal.enactedAtMs) throw new Error('Invalid vote window');
      return { start, end: journal.vetoDeadlineMs, earlyTier: tier, enactedAt: journal.enactedAtMs, base: journal.binding.baseCommit };
    }
    return { start: journal.enactedAtMs, end: journal.vetoDeadlineMs };
  }

  /** The signed intent is written before state.json, which is the commit point.
   * A restart can finish the switch without issuing a second approval. */
  stageActivation(evidence: GateEvidence, activation: SlotActivationResult) {
    const journal = this.latest(evidence.proposalId);
    if (!journal || journal.consumed || journal.binding.reviewId !== evidence.reviewId ||
        journal.binding.candidateCommit !== activation.state.activeCommit) throw new Error('Missing Watchdog review at activation');
    journal.activation = activation;
    this.put(journal.binding.reviewId, journal);
  }

  completeActivation(state: WatchdogSlotState, updateLink: () => void) {
    if (!state.activeProposalId) return;
    const journal = this.latest(state.activeProposalId);
    if (!journal || journal.consumed) return;
    const intended = journal.activation?.state;
    if (!intended || intended.activeCommit !== state.activeCommit || intended.activeSlot !== state.activeSlot ||
        intended.previousCommit !== state.previousCommit || intended.enactedAtMs !== state.enactedAtMs ||
        intended.activeVersion !== state.activeVersion || intended.postVetoDeadlineMs !== state.postVetoDeadlineMs) {
      throw new Error('Activation state does not match the signed intent');
    }
    updateLink();
    journal.consumed = true;
    journal.enactedAtMs = state.enactedAtMs;
    journal.vetoDeadlineMs = state.postVetoDeadlineMs ?? undefined;
    this.put(journal.binding.reviewId, journal);
  }

  rememberActivation(outcome: SlotActivationResult) {
    const journal = this.latest(outcome.state.activeProposalId!);
    if (!journal?.consumed || journal.binding.candidateCommit !== outcome.state.activeCommit) throw new Error('Unconfirmed activation');
    this.put(journal.binding.reviewId, { ...journal, activation: outcome });
  }

  replayActivation(evidence: GateEvidence, state: WatchdogSlotState) {
    const journal = this.latest(evidence.proposalId);
    const receipt = journal?.result;
    if (!journal?.consumed || !journal.activation || !receipt?.score ||
        journal.binding.guildId !== evidence.guildId || journal.binding.proposalId !== state.activeProposalId ||
        journal.binding.reviewId !== evidence.reviewId || journal.binding.revision !== evidence.reviewRevision ||
        journal.binding.candidateCommit !== state.activeCommit || scoreDigest(receipt.score) !== evidence.reviewScoreDigest ||
        journal.binding.diffDigest !== evidence.reviewDiffDigest || journal.request.title !== evidence.title ||
        journal.request.summary !== evidence.summary || evidence.testsPassed !== true || evidence.courtApproved !== true ||
        receipt.courtNotes !== evidence.courtNotes || receipt.testSummary !== evidence.testSummary ||
        canonicalJson(receipt.summary) !== canonicalJson(evidence.socialBallot)) {
      throw new Error('Watchdog review identity mismatch at replay');
    }
    return { ...journal.activation, state,
      ...(state.workerDeployment ? { workerDeployed: state.workerDeployment.status === 'deployed' } : {}) };
  }
}
