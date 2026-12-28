import assert from 'node:assert/strict';
import { buildProposalVoteComponents, buildVoteCardEmbed } from '../laws/governance/channels.ts';
import { formatProposalStatusJa } from '../laws/shared/polity-utils.ts';
import { renderProposalDetailView } from '../worker/src/polity/views/parliament.ts';

const deadline = Date.now() + 3_600_000;
function views(tier, status, closed = false) {
  const deadlineMs = closed ? Date.now() - 1000 : deadline;
  const card = buildVoteCardEmbed({
    title: '改正案', summary: '要約', impactLead: '', diffMeta: '', tier, status, deadlineMs,
    deadlinePassed: closed, courtApproved: true, courtNotes: '', socialScoreJson: '{}', cleanNote: '',
  });
  const web = renderProposalDetailView({
    guildId: 'g', session: {}, isObserver: true, returnTo: '/g', myVoteChoice: 'reject',
    proposal: {
      proposal_id: 'p', tier, status, title: '改正案', summary: '要約', created_at_ms: Date.now(),
      window_ends_at_ms: deadlineMs, social_score_json: '{}', tally_json: '{}', discord_links_json: '{}', diff_text: '',
    },
  });
  return [card.plainTextFallback, web];
}

for (const tier of ['restricted', 'constitutional']) {
  for (const text of views(tier, 'voting_window')) {
    assert.match(text, /2人以上が賛成し、賛成が反対を上回ると先行適用/);
    assert.match(text, /最新の有効票/);
    assert.match(text, /24時間/);
  }
  assert.equal(formatProposalStatusJa('enacted_post_veto', tier), '先行適用中');
  const [card, web] = views(tier, 'enacted_post_veto');
  for (const text of [card, web]) {
    assert.match(text, /先行適用中/);
    assert.match(text, /当初の.*24時間/);
    assert.match(text, /途中でも元に戻します/);
    assert.match(text, tier === 'constitutional' ? /同数・無投票でも元に戻します/ : /同数でも確定/);
    assert.doesNotMatch(text, /72時間/);
  }
  assert.ok(card.includes(`<t:${Math.floor(deadline / 1000)}:R>`));
  assert.ok(web.includes(`data-deadline-ms="${deadline}"`));
  assert.match(web, /value="rollback" class="[^"]*btn-chosen/);
  assert.match(web, /value="approve"/);
  const [closedCard, closedWeb] = views(tier, 'enacted_post_veto', true);
  assert.match(closedCard, /投票は終了/);
  assert.doesNotMatch(closedWeb, /name="choice"|投票を続けます/);
}
for (const text of views('ordinary', 'enacted_post_veto')) {
  assert.match(text, /72時間/);
  assert.doesNotMatch(text, /先行適用/);
}
const buttons = buildProposalVoteComponents({ proposalId: 'p', status: 'enacted_post_veto', tally: { approve: 2, reject: 1 } });
assert.deepEqual(buttons[0].toJSON().components.slice(0, 2).map(b => b.custom_id), ['polity:vote:approve:p', 'polity:vote:rollback:p']);
console.log('[PASS] Early application, voting deadlines and vote changes on Discord and Web');
