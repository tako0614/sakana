import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { AiRequest, AiResponse, DecisionRequest, LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../physics/storage.js';
import { JapanLawPhysicsClient } from '../physics/japan-law.js';
import type { ReviewCheckpoint, ReviewEvidence, ReviewJob } from './review-contract.js';
import { openReviewData, recordReviewSpend } from './review-data.js';
import { runIndependentReview } from './review-execution.js';
import { verifyReviewTests } from './review-tests.js';

type Spend = Parameters<PolityStorage['recordAiSpend']>[0];
export type ReviewStart =
  | { op: 'tests'; repoDir: string; options: Pick<ReviewJob, 'changedFiles'> & { baseCommit: string; candidateCommit: string } }
  | { op: 'assess'; supportsFlex?: true; repoDir: string; sourceDir: string; job: ReviewJob; checked: { ok: boolean; summary: string };
      channels: string[]; members: string[]; archiveDbPath: string; polityDbPath: string };
export type Request =
  | { op: 'complete'; spent: number; req: AiRequest }
  | { op: 'decide'; spent: number; req: DecisionRequest }
  | { op: 'checkpoint'; progress: ReviewCheckpoint };
export type Reply = { id: number; ok: boolean; data?: unknown; spend?: Spend[]; rateLimitedMs?: number };
export type ReviewMessage = (Request & { id: number })
  | { op: 'done'; result: ReviewEvidence | { ok: boolean; summary: string } }
  | { op: 'failed'; reason: string };

async function execute(input: ReviewStart) {
  if (process.getuid?.() === 0) throw new Error('Privileged reviewer forbidden');
  if (input.op === 'tests') {
    // This process never receives membership, archive paths or an AI broker.
    return verifyReviewTests({ repoDir: input.repoDir, ...input.options });
  }
  const { job, checked, repoDir, sourceDir, members, channels, polityDbPath, archiveDbPath } = input;
  // A supervisor from before the tier-aware transport would silently
  // send standard-priced requests. Verification-only reads do not use it.
  if (!job.verifyOnly && INITIAL_CONSTITUTION.canonicalBallotModel.serviceTier === 'flex' && !input.supportsFlex) {
    throw new Error('Flex-capable supervisor required for ballots');
  }
  const data = openReviewData(job, polityDbPath, archiveDbPath, channels);
  const pending = new Map<number, (reply: Reply) => void>();
  let serial = 0;
  const receive = (reply: Reply) => { pending.get(reply.id)?.(reply); pending.delete(reply.id); };
  process.on('message', receive);
  let spendingFailed = false;
  async function rpc<T>(body: Request): Promise<T> {
    if (spendingFailed) throw new Error('Spend ledger not writable');
    // The legal model is pinned by this process's H_old, which can be newer
    // than the supervisor after an authorized constitutional amendment.
    if (body.op !== 'checkpoint') {
      const expected = body.req.role.startsWith('citizen_') ? INITIAL_CONSTITUTION.canonicalBallotModel :
        INITIAL_CONSTITUTION.canonicalLawModel;
      if (body.req.spec.provider !== expected.provider || body.req.spec.model !== expected.model ||
          body.req.spec.reasoningEffort !== expected.reasoningEffort || body.req.spec.baseUrl !== expected.baseUrl ||
          body.req.spec.serviceTier !== expected.serviceTier) {
        throw new Error('Unexpected review model');
      }
    }
    const id = ++serial;
    const reply = await new Promise<Reply>((resolve, reject) => {
      pending.set(id, resolve);
      process.send!({ ...body, id }, (err: Error | null) => { if (err) reject(err); });
    });
    try { if (reply.spend?.length) recordReviewSpend(polityDbPath, reply.spend); }
    catch (error) { spendingFailed = true; throw error; }
    if (!reply.ok && reply.rateLimitedMs !== undefined) {
      throw Object.assign(new Error('Review capacity unavailable'), { status: 429, retryAfterMs: reply.rateLimitedMs });
    }
    if (!reply.ok) throw new Error('Review broker unavailable');
    return reply.data as T;
  }
  try {
    const ctx: LawExecutionContext = {
      domain: 'governance', capabilities: new Set(), now: () => job.binding.asOfMs, log() {},
      services: {
        get: <T>(domain: string) => domain === 'society/archive' ? data.archive as T : undefined,
        listDomains: () => ['society/archive'],
      },
      host: {
        repoDir: sourceDir, gitRepoDir: repoDir, activeCommit: job.binding.baseCommit,
        storage: data.storage, discord: null, japanLaw: new JapanLawPhysicsClient(),
        canonicalAi: req => rpc<AiResponse>({ op: 'complete', req, spent: data.spent() }),
      },
    };
    return await runIndependentReview(job, {
      repoDir, ctx, storage: data.storage, currentMemberIds: new Set(members), verify: () => checked,
      save: progress => rpc<void>({ op: 'checkpoint', progress }), readDiscussion: data.readDiscussion,
    });
  } finally { process.off('message', receive); data.close(); }
}

if (process.send) {
  process.once('disconnect', () => process.exit(0));
  process.once('message', (input: ReviewStart) => {
    const finish = (msg: ReviewMessage) => process.send!(msg, () => process.disconnect());
    execute(input).then(result => finish({ op: 'done', result }), error => {
      // Never send raw DB errors, messages or prompts into service logs.
      finish({ op: 'failed', reason: error instanceof Error ? error.name : 'Error' });
    });
  });
}
