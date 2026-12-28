import assert from 'node:assert/strict';
import { buildProposalVoteComponents, buildVoteCardEmbed } from '../laws/governance/channels.ts';
import { publicBallot } from '../laws/governance/approval-display.ts';
import { formatProposalStatusJa } from '../laws/shared/polity-utils.ts';
import { acceptsObserverVote } from '../worker/src/polity/participation.ts';
import { statusPill } from '../worker/src/polity/views/shared.ts';

const sourceScore = {
  decision: 'hold',
  assessment: { stabilityMode: 'paired_single', inputDigest: 'secret-person' },
  approvalRatePct: 61.2,
  consistencyChecksPassed: true,
  totalActiveCitizens: 12,
  evaluatedCitizens: 12,
  stability: { count: 3, aTenths: 1500, lowerTenths: 1450, neutralizedTenths: 1250, privateId: 'secret-person' },
  policyRationale: { issue: '通知の負担が課題です', sourceMessageIds: ['secret-message'] },
  entries: [{ userId: 'secret-person', reason: 'secret reason' }],
};
const publicScore = publicBallot(sourceScore);
assert.equal(publicScore.approvalRatePct, 61.2);
assert.equal(publicScore.decision, 'hold');
assert.deepEqual(publicScore.stability, { count: 3, aTenths: 1500, lowerTenths: 1450, neutralizedTenths: 1250 });
assert.deepEqual(publicScore.policyRationale, { issue: '通知の負担が課題です' });
assert.doesNotMatch(JSON.stringify(publicScore), /secret-person|secret-message|secret reason|totalActiveCitizens|evaluatedCitizens/);

const held = buildVoteCardEmbed({
  title: '通知設定', summary: '夜間通知を調整します', impactLead: '', diffMeta: '', tier: 'ordinary',
  status: 'mandate_held', deadlineMs: 0, deadlinePassed: false, courtApproved: true, courtNotes: '',
  socialScoreJson: JSON.stringify(publicScore), cleanNote: '',
});
assert.match(held.plainTextFallback, /自動施行を保留しました/);
assert.match(held.plainTextFallback, /通知の負担が課題です/);
assert.match(held.plainTextFallback, /平均適合度 61.2%/);
assert.match(held.plainTextFallback, /二通りの低い方の平均 48.33%/);
assert.match(held.plainTextFallback, /最大の寄与を中立にした平均 41.67%/);
assert.doesNotMatch(held.plainTextFallback, /市民投票|賛成\s*61|secret/);
assert.equal(buildProposalVoteComponents({ proposalId: 'p', status: 'closed', tally: { approve: 0, reject: 0 } })[0].components.some((button) => button.data.custom_id?.startsWith('polity:vote:')), false);

const pending = buildVoteCardEmbed({
  title: '審査待ち', summary: '審査を再試行します', impactLead: '', diffMeta: '', tier: 'ordinary',
  status: 'review_pending', deadlineMs: 0, deadlinePassed: false, courtApproved: false, courtNotes: '',
  socialScoreJson: '{}', cleanNote: '',
});
assert.match(pending.plainTextFallback, /審査が未完了です。再試行可能/);
assert.match(pending.plainTextFallback, /承認されるまで投票は始まりません/);

for (const status of ['mandate_held', 'review_pending', 'stale_conflict']) {
  assert.equal(acceptsObserverVote({ status, window_ends_at_ms: null }, Date.now()), false, `${status} does not accept Observer votes`);
}
assert.equal(acceptsObserverVote({ status: 'voting_window', window_ends_at_ms: null }, Date.now()), true);
assert.match(formatProposalStatusJa('mandate_held'), /保留/);
assert.match(formatProposalStatusJa('review_pending'), /未完了/);
assert.match(statusPill('mandate_held'), /自動施行を保留/);
assert.match(statusPill('review_pending'), /再試行待ち/);
assert.match(statusPill('stale_conflict'), /競合/);

console.log('[PASS] Held, retryable review, stale conflict and public score boundaries');
