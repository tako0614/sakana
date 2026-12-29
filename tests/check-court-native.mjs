import './native-storage.mjs';
import assert from 'node:assert/strict';
import { PolityStorage } from '../host/physics/storage.ts';
import { activateConduct } from '../laws/conduct/effect.ts';
import { filePoliceCase } from '../laws/police/cases.ts';
import { handleCourtButtonInteraction, handleCourtModalInteraction } from '../laws/governance/court-intake.ts';

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
activateConduct(storage, 1, 'fixture-genesis');
const guildId = '123456789012345678';
const ownerId = 'case-owner';
const now = 1_800_000_000_000;
const ctx = { now: () => now, services: { get: () => undefined }, host: { discord: null }, log() {} };
let submits = 0;
ctx.services.get = (name) => name === 'police' ? {
  submitPrivateDefense: async (caseId, userId, defenseText) => {
    submits++;
    assert.equal(userId, ownerId);
    assert.ok(defenseText);
    storage.polityDb.prepare('UPDATE law_cases SET defense_text = ? WHERE case_id = ?').run(defenseText, caseId);
    return { status: 'sanctioned', verdictReason: 'fixture ruling' };
  },
} : undefined;

async function fixtureCase(targetUserId = ownerId) {
  return filePoliceCase(ctx, storage, {
    guildId, targetUserId, ruleId: 'police/short-burst-flood', severity: 'medium',
    occurredAtMs: now, evidenceSummary: 'Isolated fixture case',
  });
}

try {
  const filed = await fixtureCase();
  const customId = `polity:court:defense:${guildId}:${filed.caseId}`;
  const postId = '123456789012345679', channelId = '123456789012345680';
  storage.polityDb.prepare('UPDATE law_cases SET evidence_summary=?,message_id=?,channel_id=? WHERE case_id=?')
    .run('対象発言: 投稿時の本文\n通報メモ: 通報者の秘密',postId,channelId,filed.caseId);
  let openedModal;
  const courtButton = {
    guildId, user: { id: ownerId }, customId,
    showModal: async (modal) => { openedModal = modal.toJSON(); },
    reply: async (payload) => { throw new Error(`unexpected reply: ${JSON.stringify(payload)}`); },
  };
  await handleCourtButtonInteraction(ctx, storage, { ...courtButton, guildId: null });
  assert.equal(openedModal, undefined, 'legacy DM buttons must not open a form');
  assert.equal(await handleCourtButtonInteraction(ctx, storage, courtButton), true);
  assert.equal(openedModal.custom_id, `polity:court:modal:defense:${guildId}:${filed.caseId}`);

  let mine;
  await handleCourtButtonInteraction(ctx, storage, {
    ...courtButton, customId: `polity:court:mycases:${guildId}`, reply: async (payload) => { mine = payload; },
  });
  assert.equal(mine.components[0].toJSON().components[0].custom_id, customId);
  const url = 'https://discord.com/channels/' + [guildId,channelId,postId].join('/');
  assert.ok(mine.content.includes(url));
  assert.equal(openedModal.components[0].type,10);
  assert.ok(openedModal.components[0].content.includes(url));
  assert.match(openedModal.components[0].content,/投稿時の本文/);
  assert.match(openedModal.components[0].content,/弁明期限/);
  assert.equal(openedModal.components[1].component.custom_id,'appeal_defense');
  assert.doesNotMatch(JSON.stringify([mine,openedModal]), /通報者の秘密|通報メモ/);
  let denied;
  await handleCourtButtonInteraction(ctx, storage, {
    ...courtButton, user: { id: 'not-the-owner' }, reply: async (payload) => { denied = payload; },
  });
  assert.match(denied.content, /対象外/);

  let replies = [];
  const modal = {
    guildId, user: { id: ownerId }, customId: openedModal.custom_id,
    fields: { getTextInputValue: () => 'fixture defense' },
    deferReply: async () => {}, editReply: async (payload) => { replies.push(payload); },
    reply: async (payload) => { replies.push(payload); },
  };
  await handleCourtModalInteraction(ctx, storage, { ...modal, guildId: null });
  assert.equal(submits, 0, 'legacy DM forms must not submit');
  assert.deepEqual(replies, []);
  assert.equal(await handleCourtModalInteraction(ctx, storage, modal), true);
  assert.equal(submits, 1);
  assert.match(replies.at(-1).content, /判決/);
  assert.doesNotMatch(replies.at(-1).content, /fixture ruling/, "withhold unchecked reasons if evidence is missing");

  replies = [];
  await handleCourtModalInteraction(ctx, storage, modal);
  assert.equal(submits, 1, 'the submitted case must not be accepted twice');
  assert.match(replies.at(-1).content, /受付を終了/);

  const sanctioned = await fixtureCase();
  storage.polityDb.prepare("UPDATE law_cases SET status = 'sanctioned' WHERE case_id = ?").run(sanctioned.caseId);
  let staleDefenseReply;
  await handleCourtButtonInteraction(ctx, storage, {
    ...courtButton,
    customId: `polity:court:defense:${guildId}:${sanctioned.caseId}`,
    reply: async (payload) => { staleDefenseReply = payload; },
  });
  assert.match(staleDefenseReply.content, /対象外/);

  const other = await fixtureCase('different-owner');
  let mismatchedGuildReply;
  await handleCourtButtonInteraction(ctx, storage, {
    ...courtButton,
    customId: `polity:court:appeal:999999999999999999:${other.caseId}`,
    reply: async (payload) => { mismatchedGuildReply = payload; },
  });
  assert.match(mismatchedGuildReply.content, /対象サーバー/);

  const stale = await fixtureCase();
  storage.polityDb.prepare("UPDATE law_cases SET status = 'adjudicating' WHERE case_id = ?").run(stale.caseId);
  let staleReply;
  await handleCourtButtonInteraction(ctx, storage, {
    ...courtButton, customId: `polity:court:defense:${guildId}:${stale.caseId}`,
    reply: async (payload) => { staleReply = payload; },
  });
  assert.match(staleReply.content, /対象外/);
} finally {
  storage.close();
}

console.log('[PASS] guild-only Discord court button, owner/guild/stage checks and one-use submit');
