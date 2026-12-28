import './native-storage.mjs';
import assert from 'node:assert/strict';
import { MessageFlags } from 'discord.js';
import { createHostPolityStack } from '../host/boot.ts';
import { PolityStorage } from '../host/physics/storage.ts';
import { buildProposalVoteComponents } from '../laws/governance/channels.ts';
import { persistProposalRecord } from '../laws/governance/brake.ts';
import { handleProposalPanel, proposalListButton } from '../laws/governance/proposal-panel.ts';

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
const guildId = '123456789012345678';
const now = 1800000000000;
const { runtime } = createHostPolityStack({ storage, discord: null, cloudflare: null, ipcClient: null, now: () => now });
const asJson = (value) => JSON.parse(JSON.stringify(value));
async function click(id, { selected, privatePanel = false, user = 'reader', guild = guildId } = {}) {
  let reply;
  const record = (mode) => async (payload) => { reply = { mode, ...asJson(payload) }; };
  await runtime.dispatchEvent({
    type: 'interaction', kind: selected ? 'select' : 'button', nameOrId: id, guildId: guild, userId: user,
    raw: { customId: id, guildId: guild, user: { id: user }, isButton: () => !selected,
      isStringSelectMenu: () => !!selected, values: [selected], showModal: record('modal'), reply: record('reply'), update: record('update'),
      message: { flags: { has: (bit) => privatePanel && bit === MessageFlags.Ephemeral } } },
  });
  assert.ok(reply, 'No interaction response for ' + id);
  if (!privatePanel) {
    assert.equal(reply.mode, 'reply', 'Public cards must not be edited');
    assert.equal(reply.flags, MessageFlags.Ephemeral);
  }
  assert.doesNotMatch(JSON.stringify(reply), /https?:\/\/|OTHERS_PRIVATE_TEXT|UNRELATED_GUILD/);
  return reply;
}
try {
  await runtime.reconcileAll();
  const list = asJson([proposalListButton()])[0].custom_id;
  assert.match((await click(list)).embeds[0].description, /まだ議案はありません/);
  for (let i = 0; i <= 8; i++) {
    persistProposalRecord({ services: { get: () => undefined } }, storage, {
      guildId: i === 8 ? 'other' : guildId, proposalId: 'p-' + i, status: i === 0 ? 'voting_window' : 'finalized',
      title: i === 8 ? 'UNRELATED_GUILD' : '議案' + i, summary: '対象の説明', tier: 'restricted', baseCommit: 'test',
      candidateCommit: null, branchName: null, diffText: '', changedFiles: [], testPassed: true, testSummary: 'ok',
      courtApproved: true, courtNotes: '事前審査の理由', createdAtMs: now + i,
      socialScore: { approvalRatePct: 64, totalActiveCitizens: 2, impactBrief: '通知の回数が減ります', entries: [
        { userId: 'reader', relevant: true, approvalPct: 73, weight: 1, reason: 'MY_PRIVATE_TEXT', memory: { totalMessages: 18, selectedIds: ['reader-source', 'other-source', 'hidden-source', 'bot-source'] } },
        { userId: 'someone', relevant: true, approvalPct: 55, weight: 1, reason: 'OTHERS_PRIVATE_TEXT' },
      ] },
    });
  }
  const page = await click(list);
  const select = page.components[0].components[0];
  assert.equal(select.options[0].value, 'p-0', 'Active proposals appear first');
  assert.equal(select.options.length, 6);
  const more = await click(page.components[1].components[0].custom_id, { privatePanel: true });
  assert.equal(more.mode, 'update');
  const secondMenu = more.components[0].components[0];
  assert.equal(secondMenu.options.length, 2);
  const detail = await click(secondMenu.custom_id, { selected: secondMenu.options[0].value, privatePanel: true });
  assert.equal(detail.mode, 'update');
  assert.match(JSON.stringify(detail.embeds), /通知の回数が減ります/);
  assert.match(JSON.stringify(detail.embeds), /事前審査の理由/);
  assert.match(JSON.stringify(detail.embeds), /MY_PRIVATE_TEXT/);
  assert.match(JSON.stringify(detail.embeds), /評価対象の公開発言 18件/);
  assert.match(JSON.stringify(detail.embeds), /根拠 0\/4件/);
  const correction = detail.components.flatMap((row) => row.components).find((button) => button.custom_id?.startsWith('polity:assessment:correct:'));
  assert.equal(correction, undefined, 'No correction button without a currently verified source and review');
  storage.setLawKv('governance', 'policy_frame:' + guildId + ':frame', { guildId, asOfMs: now }, now);
  storage.setLawKv('governance', 'policy_record:' + guildId + ':p-0',
    { frameId: 'frame', sources: [], review: { reviewId: 'review-id' } }, now);
  const archiveCalls = [];
  const archive = { getPublicMessagesAround: (g, id, options) => {
    archiveCalls.push({ g, id, options });
    if (id === 'reader-source') return [{ id, guildId: g, channelId: 'public-channel', authorId: 'reader', content: 'must not be shown' }];
    if (id === 'other-source') return [{ id, guildId: g, channelId: 'public-channel', authorId: 'someone-else', content: 'private' }];
    if (id === 'bot-source' && !options.excludeBots) return [{ id, guildId: g, channelId: 'public-channel', authorId: 'reader', content: 'bot' }];
    return [];
  } };
  let liveDetail;
  await handleProposalPanel({ now: () => now, services: { get: (name) => name === 'society/archive' ? archive : undefined } }, storage, {
    customId: 'polity:bills:open:p-0', guildId, user: { id: 'reader' }, isStringSelectMenu: () => false,
    reply: async (payload) => { liveDetail = asJson(payload); },
  });
  assert.ok(archiveCalls.every((call) => call.g === guildId && call.options.excludeBots === true));
  assert.match(JSON.stringify(liveDetail.embeds), /根拠 1\/4件/);
  const sourceLinks = liveDetail.components.flatMap((row) => row.components).filter((button) => button.style === 5);
  assert.ok(liveDetail.components.flatMap(row => row.components).some(btn =>
    btn.custom_id === `polity:assessment:correct:${guildId}:p-0`));
  assert.equal(sourceLinks.length, 1, 'Only a currently public source authored by the requesting member may link');
  assert.equal(sourceLinks[0].url, `https://discord.com/channels/${guildId}/public-channel/reader-source`);
  assert.doesNotMatch(JSON.stringify(liveDetail), /must not be shown|private/);
  const back = await click(detail.components[0].components[0].custom_id, { privatePanel: true });
  assert.deepEqual(back.components, more.components);
  const direct = asJson(buildProposalVoteComponents({ proposalId: 'p-0', status: 'voting_window', tally: { approve: 1, reject: 0 } }))[0].components;
  assert.equal(direct.filter((b) => b.custom_id.startsWith('polity:vote:')).length, 2);
  const open = direct.find((b) => b.label === '議案の詳細').custom_id;
  assert.match(JSON.stringify(await click(open)), /MY_PRIVATE_TEXT/);
  assert.doesNotMatch(JSON.stringify(await click(open, { user: 'guest' })), /MY_PRIVATE_TEXT|reader-source|根拠の確認/);
  assert.match(JSON.stringify(await click(open, { guild: 'other' })), /見つかりません/);
  assert.match(JSON.stringify(await click(select.custom_id, { selected: 'p-8' })), /見つかりません/);
  storage.polityDb.prepare('UPDATE proposals SET social_score_json=? WHERE proposal_id=?').run(JSON.stringify({totalActiveCitizens:0,approvalRatePct:100}), 'p-0');
  const emptyElectorate = JSON.stringify((await click(open)).embeds);
  assert.match(emptyElectorate, /対象者なし/);
  assert.doesNotMatch(emptyElectorate, /100%/);
  const originals = Array.from({ length: 12 }, (_, i) => 'original-' + (10 + i));
  const longScore = { approvalRatePct: 65, totalActiveCitizens: 1, assessment: { asOfMs: now }, entries: [
    { userId: 'reader', approvalPct: 65, reason: '理由', memory: { totalMessages: 50, selectedIds: originals } },
    { userId: 'other', approvalPct: 70, reason: 'OTHER_REASON', memory: { selectedIds: ['other-source'] } },
  ] };
  storage.polityDb.prepare('UPDATE proposals SET social_score_json=? WHERE proposal_id=?').run(JSON.stringify(longScore), 'p-0');
  let visibleIds = [...originals], calls = 0;
  const bulk = { getAssessmentOriginals: (g, owner, ids, at) => {
    calls++;
    assert.equal(at, now);
    return ids.filter(id => visibleIds.includes(id)).map(id => ({ guildId: g, id, channelId: 'visible', authorId: owner,
      content: 'NO_INLINE_PRIVATE_EVIDENCE', createdAtMs: now - 1000 }));
  } };
  const openPrivate = async (customId, owner = 'reader', ephemeral = true, g = guildId) => {
    let result;
    const record = mode => async payload => { result = { mode, ...asJson(payload) }; };
    assert.equal(await handleProposalPanel({ now: () => now, services: { get: name => name === 'society/archive' ? bulk : undefined } },
      storage, { customId, guildId: g, user: { id: owner }, isStringSelectMenu: () => false,
        message: { flags: { has: flag => ephemeral && flag === MessageFlags.Ephemeral } },
        reply: record('reply'), update: record('update') }), true);
    assert.doesNotMatch(JSON.stringify(result), /NO_INLINE_PRIVATE_EVIDENCE|OTHER_REASON/);
    return result;
  };
  const card = await openPrivate(open);
  const browse = card.components.flatMap(r => r.components).find(c => c.label === '原文を一覧で見る');
  assert.ok(browse);
  assert.equal(calls, 1);
  const firstPage = await openPrivate(browse.custom_id);
  assert.equal(firstPage.mode, 'update');
  assert.equal((firstPage.embeds[0].description.match(/https:/g) ?? []).length, 10);
  assert.match(firstPage.embeds[0].description, /original-21/);
  assert.doesNotMatch(firstPage.embeds[0].description, /original-10/);
  const nextPage = firstPage.components[0].components.find(c => c.label === '次へ');
  const second = await openPrivate(nextPage.custom_id);
  assert.equal((second.embeds[0].description.match(/https:/g) ?? []).length, 2);
  assert.match(second.embeds[0].description, /original-10/);
  visibleIds = originals.slice(1);
  const refreshed = await openPrivate(nextPage.custom_id);
  assert.doesNotMatch(refreshed.embeds[0].description, /original-10/);
  assert.match(refreshed.embeds[0].description, /original-11/);
  assert.doesNotMatch(JSON.stringify(await openPrivate(browse.custom_id, 'guest')), /original-|https:/);
  assert.doesNotMatch(JSON.stringify(await openPrivate(browse.custom_id, 'reader', true, 'other')), /original-|https:/);
  const forcedPrivate = await openPrivate(browse.custom_id, 'reader', false);
  assert.equal(forcedPrivate.mode, 'reply');
  assert.equal(forcedPrivate.flags, MessageFlags.Ephemeral);
  const goBack = firstPage.components[0].components.find(c => c.label === '議案に戻る');
  assert.match(JSON.stringify((await openPrivate(goBack.custom_id)).embeds), /あなたの適合度評価/);
  assert.equal(storage.listSignedHumanActions(guildId, 'p-0').length, 0);
  assert.ok(!runtime.getCommandJsonList().some((command) => command.name === 'mycontext'), 'The new bot must not register /mycontext');
  console.log('[PASS] Native proposals without Web, pagination, private votes, guild scope and stale cards');
} finally {
  await runtime.shutdown();
  storage.close();
}
