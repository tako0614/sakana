import './native-storage.mjs';
import { publicPetitions, reviewRulings } from '../laws/governance/petition-visibility.ts';
import { recentCourtRulings } from '../laws/governance/court.ts';
import assert from 'node:assert/strict';
import { PolityStorage } from '../host/physics/storage.ts';
import { handleCourtButtonInteraction, handleCourtModalInteraction, markCourtPetitionRemediated } from '../laws/governance/court-intake.ts';

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
const guildId = 'guild-1';
const proposalId = 'proposal-1';
const userId = 'member-1';
let quote = 'ONLY_PRIVATE_SOURCE_TEXT';
let visible = true;
let authorId = userId;
const archive = {
  getPublicMessagesAround: (guild, id, options) => {
    assert.equal(guild, guildId);
    assert.equal(options.excludeBots, true);
    return visible && id === 'source-1'
      ? [{ guildId, channelId: 'public-1', authorId, id, content: quote, replyToMessageId: null }]
      : [];
  },
};
const ctx = {
  now: () => 1_800_000_000_000,
  host: { auditAppend() {} },
  services: { get: (name) => name === 'society/archive' ? archive : null },
};
function insertProposal(scoreEntry) {
  storage.polityDb.prepare(`INSERT INTO proposals
    (proposal_id,guild_id,tier,status,title,summary,proposer_domain,base_commit,candidate_commit,diff_text,social_score_json,created_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(proposalId,guildId,'ordinary','enacted','Title','Summary','governance','base','candidate','diff-one',
      JSON.stringify({ entries: scoreEntry ? [scoreEntry] : [] }),1);
  storage.setLawKv('governance',`policy_frame:${guildId}:frame-1`,{ guildId, asOfMs: 1 },1);
  storage.setLawKv('governance',`policy_record:${guildId}:${proposalId}`,{
    frameId:'frame-1',sources:[{id:'source-1',available:true}],diffHash:'diff-hash',
    review:{revision:1,baseCommit:'base',tree:'candidate-tree',diffDigest:'digest',reviewId:'review-1'},
  },1);
}
const ownEntry = { userId, approvalPct: 88, reason: 'recorded evaluation', memory: { selectedIds: ['source-1'] } };
try {
  insertProposal(ownEntry);
  let shown;
  const makeButton = (buttonGuildId = guildId, buttonUserId = userId) => ({
    customId:`polity:assessment:correct:${guildId}:${proposalId}`, guildId:buttonGuildId, user:{id:buttonUserId},
    reply: async payload => { instance.replyPayload = payload; },
    showModal: async modal => { shown = modal; },
  });
  let instance = makeButton();
  const button = instance;
  assert.equal(await handleCourtButtonInteraction(ctx, storage, button), true);
  const modalId = shown?.toJSON().custom_id;
  assert.ok(modalId.startsWith(`polity:assessment:modal:${guildId}:`));
  assert.equal(JSON.stringify(button.replyPayload ?? {}).includes(quote), false);

  const foreign = makeButton('guild-elsewhere'); instance = foreign;
  assert.equal(await handleCourtButtonInteraction(ctx, storage, foreign), true);
  assert.match(foreign.replyPayload.content, /一致しない/);

  const noEntry = makeButton(guildId,'not-the-owner'); instance = noEntry;
  assert.equal(await handleCourtButtonInteraction(ctx, storage, noEntry), true);
  assert.match(noEntry.replyPayload.content, /本人の評価/);

  authorId = 'someone-else';
  const wrongOwner = makeButton(); instance = wrongOwner;
  assert.equal(await handleCourtButtonInteraction(ctx, storage, wrongOwner), true);
  assert.match(wrongOwner.replyPayload.content, /本人が投稿した根拠/);
  authorId = userId;

  const token = modalId.split(':').at(-1);
  const wrongSubmitter = {
    customId:modalId, guildId, user:{id:'not-the-owner'}, fields:{ getTextInputValue: () => 'my correction' },
    reply: async payload => { wrongSubmitter.replyPayload = payload; },
  };
  assert.equal(await handleCourtModalInteraction(ctx, storage, wrongSubmitter), true);
  assert.match(wrongSubmitter.replyPayload.content, /有効期限が切れたか、提出者を確認できません/);
  storage.polityDb.prepare('UPDATE proposals SET diff_text=? WHERE proposal_id=?').run('diff-two',proposalId);
  const staleModal = {
    customId:modalId, guildId, user:{id:userId},
    fields:{ getTextInputValue: () => 'my correction' },
    reply: async payload => { staleModal.replyPayload = payload; },
  };
  assert.equal(await handleCourtModalInteraction(ctx, storage, staleModal), true);
  assert.match(staleModal.replyPayload.content, /評価版または公開根拠が変わった/);
  assert.equal(storage.getLawKv('governance',`assessment_corrections:${guildId}:${proposalId}`), null);

  visible = false;
  storage.polityDb.prepare('UPDATE proposals SET diff_text=? WHERE proposal_id=?').run('diff-one',proposalId);
  const hiddenModal = {
    customId:modalId, guildId, user:{id:userId}, fields:{ getTextInputValue: () => 'my correction' },
    reply: async payload => { hiddenModal.replyPayload = payload; },
  };
  assert.equal(await handleCourtModalInteraction(ctx, storage, hiddenModal), true);
  assert.match(hiddenModal.replyPayload.content, /評価版または公開根拠が変わった/);
  assert.equal(storage.getLawKv('governance',`assessment_correction_intent:${guildId}:${token}`).userId,userId);
  visible = true;
  quote = 'edited between views';
  await handleCourtModalInteraction(ctx, storage, hiddenModal);
  assert.match(hiddenModal.replyPayload.content, /評価版または公開根拠が変わった/);
  quote = 'ONLY_PRIVATE_SOURCE_TEXT';
  const audited = [];
  const accepted = { ...hiddenModal, deferReply: async () => {}, editReply: async reply => { accepted.payload = reply; } };
  const privateContext = { ...ctx, log: () => {}, host: { storage, repoDir: process.cwd(), auditAppend: e => audited.push(e),
    canonicalAi: async req => {
      assert.match(JSON.stringify(req.messages), /ONLY_PRIVATE_SOURCE_TEXT/);
      assert.match(JSON.stringify(req.messages), /my correction/);
      return { text: JSON.stringify({ verdict: 'unconstitutional', summary: 'my correction', notes: quote }), toolCalls: [] };
    } } };
  const originalScore = storage.polityDb.prepare('SELECT social_score_json FROM proposals').get();
  await handleCourtModalInteraction(privateContext, storage, accepted);
  assert.match(accepted.payload.content, /訂正を認定/);
  const rereview = storage.getLawKv('governance', `policy_re_review:${guildId}:${proposalId}`);
  assert.equal(rereview.reviewId, 'review-1');
  assert.equal(rereview.status, 'requested');
  const petitions = storage.getLawKv('governance', `court_petitions:${guildId}`);
  assert.equal(petitions[0].privateAssessment, true);
  assert.equal(petitions[0].remediationPending, true);
  assert.doesNotMatch(JSON.stringify({ petitions, audited }), /member-1|source-1|ONLY_PRIVATE|my correction/);
  assert.deepEqual(storage.polityDb.prepare('SELECT social_score_json FROM proposals').get(), originalScore);
  assert.equal(storage.getLawKv('governance', `assessment_correction_intent:${guildId}:${token}`), null);
  // A late correction must remain available when early posts disappear.
  assert.deepEqual(publicPetitions(storage, guildId), []);
  assert.deepEqual(recentCourtRulings(storage, guildId, 10, 'other').recentCitizenPetitions, []);
  const [reconsider] = reviewRulings(storage, guildId);
  assert.equal(reconsider.remediationPending, true);
  assert.match(reconsider.subject, /proposal-1/);
  assert.doesNotMatch(JSON.stringify(reconsider), /petition-ac-|member-1|source-1|ONLY_PRIVATE|my correction/);
  assert.equal(markCourtPetitionRemediated(ctx, storage, guildId, reconsider.petitionId), true);
  assert.equal(reviewRulings(storage, guildId)[0].remediationPending, false);
  assert.equal(markCourtPetitionRemediated(ctx, storage, guildId, reconsider.petitionId), false);
  const allIds = Array.from({ length: 10 }, (_, i) => 'selected-' + i);
  const score = { entries: [{ ...ownEntry, memory: { selectedIds: allIds } }], assessment: { asOfMs: 600 } };
  storage.polityDb.prepare('UPDATE proposals SET social_score_json=? WHERE proposal_id=?').run(JSON.stringify(score), proposalId);
  let reads = 0, received;
  const batchArchive = { getAssessmentOriginals(g, owner, ids, at) {
    reads++;
    assert.equal(g, guildId); assert.equal(owner, userId); assert.equal(at, 600);
    assert.deepEqual(ids, allIds);
    return [
      { id: 'selected-9', guildId, channelId: 'public', authorId: userId, content: '> UNRELATED_QUOTE\nI_CHANGED_MY_MIND', createdAtMs: 500 },
      { id: 'selected-8', guildId, channelId: 'public', authorId: 'other', content: 'OTHER_SPEAKER', createdAtMs: 500 },
      { id: 'selected-7', guildId, channelId: 'public', authorId: userId, content: 'FUTURE_TEXT', createdAtMs: 700 },
    ];
  } };
  const lateCtx = { ...privateContext, services: { get: domain => domain === 'society/archive' ? batchArchive : null },
    host: { ...privateContext.host, canonicalAi: async req => {
      received = JSON.stringify(req.messages);
      return { text: JSON.stringify({ verdict: 'constitutional', summary: '確認済み', notes: '判断' }), toolCalls: [] };
    } } };
  shown = undefined;
  const late = makeButton();
  await handleCourtButtonInteraction(lateCtx, storage, late);
  const lateSubmit = { ...accepted, customId: shown.toJSON().custom_id, fields: { getTextInputValue: () => 'late correction' } };
  await handleCourtModalInteraction(lateCtx, storage, lateSubmit);
  assert.equal(reads, 2, 'one bounded archive lookup on opening and one at submission');
  assert.match(received, /I_CHANGED_MY_MIND/);
  assert.doesNotMatch(received, /FUTURE_TEXT|OTHER_SPEAKER|UNRELATED_QUOTE/);
  assert.doesNotMatch(JSON.stringify({ audited, petitions }), /I_CHANGED_MY_MIND|late correction/);
  console.log('[PASS] assessment corrections bind to the recorded owner, current sources and exact reviewed revision');
} finally { storage.close(); }
