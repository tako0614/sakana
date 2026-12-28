import './native-storage.mjs';
import assert from 'node:assert/strict';
import { ChannelType, PermissionOverwrites } from 'discord.js';
import { syncSanctionRoleOverwrites, syncSingleChannelSanctionOverwrites } from '../laws/police/roles-sync.ts';

const roles = ['arrest', 'mute', 'ban'];
for (const role of roles) process.env[`POLITY_${role.toUpperCase()}_SANCTION_ROLE_ID`] = role;
process.env.POLITY_COURT_CHANNEL_ID = 'court';

const guild = {
  id: 'guild',
  roles: { cache: new Map(roles.map(id => [id, { id }])), fetch: async () => {} },
  channels: { cache: new Map(), fetch: async () => {} },
  members: { me: { id: 'bot' } },
};
const client = { isReady: () => true, guilds: { fetch: async () => guild } };
const ctx = { host: { discord: { client } }, log() {} };

function channel(id, type, hidden = false) {
  const cache = new Map();
  if (hidden) cache.set(guild.id, PermissionOverwrites.resolveOverwriteOptions({ ViewChannel: false }));
  if (id === 'court') {
    for (const role of roles) {
      cache.set(role, PermissionOverwrites.resolveOverwriteOptions({
        ViewChannel: false, ReadMessageHistory: false, UseApplicationCommands: false,
        SendMessages: false, SendMessagesInThreads: false,
      }));
    }
  }
  return {
    id, type, guild,
    permissionsFor: () => ({ has: () => true }),
    permissionOverwrites: {
      cache,
      async edit(role, options) {
        assert.ok(roles.includes(role));
        cache.set(role, PermissionOverwrites.resolveOverwriteOptions(options, cache.get(role)));
      },
    },
  };
}

function checkCourt(court) {
  for (const role of roles) {
    const { allow, deny } = court.permissionOverwrites.cache.get(role);
    for (const key of ['ViewChannel', 'ReadMessageHistory', 'UseApplicationCommands']) {
      assert.ok(allow.has(key) && !deny.has(key), `${role} must have ${key}`);
    }
    for (const key of ['SendMessages', 'CreatePublicThreads', 'CreatePrivateThreads', 'CreateInstantInvite', 'AddReactions']) {
      assert.ok(!allow.has(key) && deny.has(key), `${role} must lack ${key}`);
    }
    assert.equal(allow.has('SendMessagesInThreads'), role === 'arrest');
    assert.equal(deny.has('SendMessagesInThreads'), role !== 'arrest');
  }
}

const court = channel('court', ChannelType.GuildForum, true);
const other = channel('other', ChannelType.GuildCategory);
const privateRoom = channel('private', ChannelType.GuildText, true);
for (const ch of [court, other, privateRoom]) guild.channels.cache.set(ch.id, ch);
const sync = () => syncSanctionRoleOverwrites(ctx, guild.id, { force: true });
assert.deepEqual(await sync(), { updated: 6, skipped: 1 });
checkCourt(court);
assert.ok(court.permissionOverwrites.cache.get(guild.id).deny.has('ViewChannel'));
assert.equal(privateRoom.permissionOverwrites.cache.size, 1);
for (const role of roles) assert.ok(other.permissionOverwrites.cache.get(role).deny.has('ViewChannel'));
assert.deepEqual(await sync(), { updated: 0, skipped: 1 });

for (const hidden of [true, false]) {
  const created = channel('court', ChannelType.GuildText, hidden);
  const single = () => syncSingleChannelSanctionOverwrites(ctx, guild.id, created);
  assert.deepEqual(await single(), { updated: 3, skipped: 0 });
  checkCourt(created);
  assert.deepEqual(await single(), { updated: 0, skipped: 0 });
}
console.log('[PASS] Court controls for all sanction roles, trial replies only during arrest, other channels isolated');
