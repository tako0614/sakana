import './native-storage.mjs';
import assert from 'node:assert/strict';
import { ChannelType, Events, GatewayIntentBits } from 'discord.js';
import { DiscordPhysicsGateway, assertAllowedPhysicalDiscordRequest } from '../host/physics/discord.ts';
import { PolityStorage } from '../host/physics/storage.ts';
import { activateConduct } from '../laws/conduct/effect.ts';
import { filePoliceCase, liftPoliceCaseSanctions } from '../laws/police/cases.ts';

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
activateConduct(storage, 1, 'fixture-genesis');
const gateway = new DiscordPhysicsGateway({ storage, token: 'fixture', allowedGuildIds: ['guild'] });
try {
  const events = [];
  gateway.onEvent(event => events.push(event));
  assert.equal(gateway.client.options.intents.has(GatewayIntentBits.DirectMessages), false);
  gateway.client.emit(Events.MessageCreate, { inGuild: () => false, author: { bot: false } });
  gateway.client.emit(Events.InteractionCreate, { guildId: null, customId: 'polity:court:mycases:guild' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, []);
  assert.throws(() => assertAllowedPhysicalDiscordRequest('POST', '/users/@me/channels'), /direct messaging/);

  process.env.POLITY_COURT_CHANNEL_ID = 'court';
  process.env.POLITY_POLICE_DRY_RUN = 'false';
  const posts = [];
  const edits = [];
  const starter = { id: 'starter', edit: async payload => edits.push(payload) };
  const thread = {
    id: 'thread', guildId: 'guild', parentId: 'court', isThread: () => true, messages: { fetch: async () => starter },
    fetchStarterMessage: async () => starter, send: async payload => posts.push(payload),
  };
  const forum = {
    type: ChannelType.GuildForum, guildId: 'guild',
    threads: { create: async ({ message }) => { posts.push(message); return thread; } },
  };
  let userLookups = 0;
  const client = {
    channels: { fetch: async id => id === 'court' ? forum : thread },
    users: { fetch: async () => { userLookups++; return null; } },
  };
  const ctx = { now: Date.now, services: { get: () => undefined }, host: { discord: { client } }, log() {} };
  const input = {
    guildId: 'guild', targetUserId: '123456789012345678', ruleId: 'police/short-burst-flood',
    severity: 'medium', occurredAtMs: Date.now(), evidenceSummary: '@everyone <@999999999999999999>',
  };
  await filePoliceCase(ctx, storage, { ...input, guildId: "different-guild" });
  assert.equal(posts.length, 0, "a different server must never receive the notice");
  const record = await filePoliceCase(ctx, storage, input);
  await liftPoliceCaseSanctions(ctx, storage, { guildId: 'guild', actorUserId: 'admin', caseId: record.caseId });
  assert.equal(posts.length, 2);
  for (const post of posts) {
    assert.deepEqual(post.allowedMentions, { parse: [], users: [input.targetUserId] });
    assert.doesNotMatch(post.content, /DM/);
  }
  assert.deepEqual(edits[0].allowedMentions, { parse: [] });
  process.env.POLITY_POLICE_DRY_RUN = 'true';
  await filePoliceCase(ctx, storage, input);
  assert.deepEqual(posts[2].allowedMentions, { parse: [] });
  assert.equal(userLookups, 0);
  console.log('[PASS] Discord ignores DMs and limits court notices to the affected member');
} finally {
  await gateway.disconnect();
  storage.close();
}
