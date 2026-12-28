import './native-storage.mjs';
import assert from 'node:assert/strict';
import { ChannelType, Events, MessageFlags } from 'discord.js';
import { ConstitutionalRuntime } from '../constitution/runtime.ts';
import { DiscordPhysicsGateway } from '../host/physics/discord.ts';
import { PolityStorage } from '../host/physics/storage.ts';
import { activateConduct } from '../laws/conduct/effect.ts';
import { createPoliceLaw } from '../laws/police/index.ts';
import { createHostPolityStack } from '../host/boot.ts';
import { handleCourtButtonInteraction } from '../laws/governance/court-intake.ts';

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
activateConduct(storage, 1, 'fixture-genesis');
const guildId = '123456789012345678';
const now = 1_800_000_000_000;
const gateway = new DiscordPhysicsGateway({ storage, token: 'fixture', allowedGuildIds: [guildId] });
const previous = process.env.POLITY_POLICE_DRY_RUN;
process.env.POLITY_POLICE_DRY_RUN = '0';
let calls = 0;
const host = {
  storage, repoDir: process.cwd(), discord: null, cloudflare: null, watchdog: null,
  canonicalAi: async () => {
    calls++;
    return { provider: 'openai', model: 'fixture', text: JSON.stringify({ guilty: true, statuteId: 'anti-spam-harassment', reason: '複数の投稿で違反の疑い' }),
      toolCalls: [], finishReason: 'stop', usage: { promptTokens: 2, completionTokens: 3, estimatedUsd: 0 } };
  },
};
const runtime = new ConstitutionalRuntime({ modules: [createPoliceLaw()], host, now: () => now });
const ctx = { host, services: { get: () => undefined }, now: () => now, log() {} };
try {
  await runtime.reconcileAll();
  const command = runtime.getCommandJsonList().find((c) => c.type === 3);
  assert.equal(command.name, 'このメッセージを通報');
  let handled;
  gateway.onEvent((event) => { handled = runtime.dispatchEvent(event); return handled; });
  const channel = { id: 'public', type: ChannelType.GuildText, isDMBased: () => false, permissionsFor: () => ({ has: () => true }) };
  const message = { guildId, channelId: channel.id, channel, id: 'selected', content: '対象の投稿', createdTimestamp: now, author: { id: 'target' }, attachments: new Map() };
  async function report(target, reporter = 'viewer') {
    const replies = [];
    const receive = async (response) => { replies.push(response); };
    gateway.client.emit(Events.InteractionCreate, {
      guildId, guild: { id: guildId, roles: { everyone: {} } }, channelId: channel.id,
      user: { id: reporter }, commandName: command.name, targetMessage: target,
      isChatInputCommand: () => false, isMessageContextMenuCommand: () => true, isButton: () => false,
      isAutocomplete: () => false, isAnySelectMenu: () => false, isModalSubmit: () => false,
      reply: receive, deferReply: receive, editReply: receive,
    });
    await handled;
    assert.equal(replies[0]?.flags, MessageFlags.Ephemeral);
    return replies.at(-1).content;
  }
  assert.match(await report({ ...message, channel: { ...channel, permissionsFor: () => null } }), /公開チャンネル/);
  assert.match(await report(message, 'target'), /ほかのメンバー/);
  assert.equal(calls, 0);
  assert.match(await report(message), /裁判へ送りました/);
  assert.match(await report(message, 'second'), /すでに/);
  assert.equal(calls, 1);
  const row = storage.polityDb.prepare('SELECT * FROM law_cases WHERE message_id = ?').get(message.id);
  assert.equal(row.status, 'awaiting_defense');
  assert.match(row.evidence_summary, /対象の投稿/);
  assert.doesNotMatch(row.evidence_summary, /viewer/);
  let modal;
  const courtBtn = { guildId, user: { id: 'target' }, customId: 'polity:court:defense:' + guildId + ':' + row.case_id,
    showModal: async (value) => { modal = value.toJSON(); } };
  await handleCourtButtonInteraction(ctx, storage, courtBtn);
  assert.equal(modal.custom_id, 'polity:court:modal:defense:' + guildId + ':' + row.case_id);
  let denied;
  await handleCourtButtonInteraction(ctx, storage, { ...courtBtn, user: { id: 'viewer' }, reply: async (p) => { denied = p; } });
  assert.equal(denied.flags, MessageFlags.Ephemeral);

  const refs = [], notices = [];
  const reportReply = (visible) => runtime.dispatchEvent({ type: 'messageCreate', message: {
    id: 'request-' + visible, guildId, authorId: 'other', channelId: channel.id, content: '@通報', createdAtMs: now,
    referenceMessageId: 'deleted',
    raw: {
      guild: { id: guildId, roles: { everyone: {} } },
      channel: { ...channel, permissionsFor: () => visible ? { has: () => true } : null,
        messages: { fetch: async id => { refs.push(id); return null; } } },
      reply: async payload => { notices.push(payload.content); },
    },
  } });
  await reportReply(false);
  assert.deepEqual(refs, []);
  assert.deepEqual(notices, []);
  await reportReply(true);
  assert.deepEqual(refs, ['deleted']);
  assert.match(notices[0], /返信先を確認できません/);
  assert.equal(calls, 1);
  assert.equal(storage.polityDb.prepare('SELECT COUNT(*) n FROM law_cases').get().n, 1);

  let removed = 0;
  const post = (id) => runtime.dispatchEvent({ type: 'messageCreate', message: {
    id, guildId, authorId: 'spammer', channelId: channel.id, content: 'x'.repeat(400), createdAtMs: now,
    raw: { delete: async () => { removed++; } },
  } });
  const count = (table) => storage.polityDb.prepare('SELECT COUNT(*) n FROM ' + table + " WHERE target_user_id = 'spammer'").get().n;
  await post('first');
  await post('first');
  assert.equal(count('law_sanctions'), 0);
  await post('next');
  assert.equal(removed, 3);
  assert.equal(count('law_cases'), 1);
  assert.equal(count('law_sanctions'), 1);
  const detention = storage.polityDb.prepare("SELECT * FROM law_sanctions WHERE target_user_id = 'spammer'").get();
  assert.equal(detention.expires_at_ms, now + 30 * 60_000);
  const meta = storage.polityDb.prepare('SELECT verdict_json FROM law_cases WHERE case_id = ?').get(detention.case_id);
  assert.equal(JSON.parse(meta.verdict_json).defenseDeadlineMs, now + 86400_000);
  assert.equal(storage.polityDb.prepare('SELECT status FROM law_cases WHERE case_id = ?').get(detention.case_id).status, 'awaiting_defense');

  const stack = createHostPolityStack({ storage, discord: null, cloudflare: null, ipcClient: null, now: () => now });
  await stack.runtime.reconcileAll();
  try {
    let panel;
    const click = async (id, kind = 'button') => {
      panel = null;
      const capture = async (payload) => { panel = payload; };
      await stack.runtime.dispatchEvent({ type: 'interaction', kind, nameOrId: id, guildId, userId: 'target',
        raw: { customId: id, guildId, user: { id: 'target' }, reply: capture, update: capture,
          isButton: () => kind === 'button', isStringSelectMenu: () => true, values: ['ai-safety'] } });
      return panel;
    };
    assert.equal((await click('polity:rules:details:' + guildId)).flags, MessageFlags.Ephemeral);
    const scope = await click('polity:rules:select:' + guildId, 'select');
    assert.match(scope.embeds[0].toJSON().title, /Bot/);
    const criteria = await click(scope.components[1].toJSON().components[0].custom_id);
    assert.match(JSON.stringify(criteria.embeds[0].toJSON()), /一時制限をしない場合/);
    const back = await click(criteria.components[1].toJSON().components[0].custom_id);
    assert.match(JSON.stringify(back.embeds[0].toJSON()), /対象外の例/);
    const participation = await click('polity:participation:' + guildId);
    assert.equal(participation.flags, MessageFlags.Ephemeral);
    const commandNames = stack.runtime.getCommandJsonList().map((item) => item.name);
    assert.ok(!commandNames.includes('mycontext'), 'The new bot must not register /mycontext');
    const cases = await click('polity:court:mycases:' + guildId);
    assert.equal(cases.flags, MessageFlags.Ephemeral);
    assert.equal(cases.components[0].toJSON().components[0].custom_id, courtBtn.customId);
  } finally { await stack.runtime.shutdown(); }
  console.log('[PASS] Discord message menu → private reply, trial modal, repeated disruption, rules and participation controls');
} finally {
  await gateway.disconnect();
  await runtime.shutdown();
  storage.close();
  if (previous === undefined) delete process.env.POLITY_POLICE_DRY_RUN;
  else process.env.POLITY_POLICE_DRY_RUN = previous;
}
