import assert from 'node:assert/strict';
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import { db } from '../src/db.js';
import { CIVIC_LIMITS } from '../src/governance/civic-policy.js';
import { loadBootstrapDocuments } from '../src/governance/config.js';
import { civicSetupDocuments } from '../src/governance/civic-setup.js';
import { bootstrapGovernanceGuild, civicRolePaused } from '../src/governance/db.js';
import { hashCivicRoleAccessProfile } from '../src/governance/civic-role-access.js';
import { civicManagedUsers, reconcileCivicMember } from '../src/governance/civic-role-adapter.js';

const guildId = '11111111111111111';
const userId = '22222222222222222';
const otherId = '23232323232323232';
const botId = '99999999999999999';
const roleId = '33333333333333333';
const unrelatedRoleId = '34343434343434343';
const channelId = '44444444444444444';
const now = 1_800_000_000_000;
const bit = (bitfield) => ({ bitfield });
const role = (id, position, bits = 0n) => ({
  id,
  guild: { id: guildId },
  managed: false,
  position,
  permissions: { bitfield: bits, has: (flag) => (bits & flag) === flag },
  comparePositionTo(other) {
    return position - other.position;
  },
});
const everyone = role(
  guildId,
  0,
  PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory |
    PermissionFlagsBits.SendMessages | PermissionFlagsBits.AttachFiles,
);
const managed = role(roleId, 1);
const guildRoles = new Map([[guildId, everyone], [roleId, managed], [unrelatedRoleId, role(unrelatedRoleId, 2)]]);
const deny = { id: roleId, allow: bit(0n), deny: bit(PermissionFlagsBits.AttachFiles) };
const channel = {
  id: channelId,
  type: ChannelType.GuildText,
  permissionOverwrites: { cache: new Map([[roleId, deny]]) },
};
const held = new Map([[userId, new Set()], [otherId, new Set()]]);
let missingUserResponse = null;
let removalFails = false;
let addFailsAfterEffect = false;
let allowAfterAdd = false;
let fetchedId = null;
let ownerId = '10101010101010101';
let targetAdmin = false;
let targetPosition = 1;
let actorCanManage = true;
const guild = {
  id: guildId,
  client: { user: { id: botId } },
  get ownerId() {
    return ownerId;
  },
  roles: {
    cache: guildRoles,
    everyone,
    async fetch() {
      return guildRoles;
    },
  },
  channels: {
    cache: new Map([[channelId, channel]]),
    async fetch() {
      return this.cache;
    },
  },
  members: {
    async fetch({ user, force }) {
      assert.equal(force, true);
      fetchedId = user;
      if (user === userId && missingUserResponse) throw missingUserResponse;
      if (user === botId || user === '98989898989898989') return actor;
      const set = held.get(user);
      if (!set) throw new Error('unknown member');
      return {
        id: user,
        user: { id: user, bot: false },
        guild,
        permissions: { has: (flag) => flag === PermissionFlagsBits.Administrator && targetAdmin },
        roles: {
          cache: new Map([...set].map((id) => [id, guildRoles.get(id)])),
          highest: role('target', targetPosition),
          async add(id) {
            set.add(id);
            if (allowAfterAdd) {
              channel.permissionOverwrites.cache.set(user, {
                id: user,
                allow: bit(PermissionFlagsBits.AttachFiles),
                deny: bit(0n),
              });
            }
            if (addFailsAfterEffect) throw new Error('Discord add result ambiguous');
          },
          async remove(id) {
            if (removalFails) throw new Error('Discord removal failed');
            set.delete(id);
          },
        },
      };
    },
  },
};
const actor = {
  id: botId,
  user: { id: botId, bot: true },
  guild,
  permissions: { has: (flag) => flag === PermissionFlagsBits.ManageRoles && actorCanManage },
  roles: { highest: role('bot', 20) },
};
const profile = {
  version: 1,
  roleId,
  channels: [{ channelId, channelType: 'GuildText', deniedAbilities: ['AttachFiles'] }],
  guaranteedAccess: [{ channelId, channelType: 'GuildText', abilities: ['ViewChannel'] }],
};
const hash = hashCivicRoleAccessProfile(profile);
const registry = [{ kind: 'attachments', roleId, profileHash: hash, registrationLawId: 1, provisionCode: 'A1' }];
const ground = (id, user = userId, patch = {}) => ({
  id,
  caseId: id,
  guildId,
  userId: user,
  kind: 'attachments',
  status: 'active',
  lawId: 2,
  provisionCode: 'A2',
  decisionId: id + 10,
  decisionVersion: 1,
  profileHash: hash,
  startedAt: now - 1000,
  endsAt: now + 10000,
  durationKind: 'finite',
  ...patch,
});
let grounds = [ground(1)];
let currentRegistry = registry;
const authority = () => ({
  registry: currentRegistry,
  profiles: currentRegistry.length ? [profile] : [],
  grounds,
});

const civic = { version: 1, voteMode: 'all', observerRoleId: null, ...CIVIC_LIMITS };
bootstrapGovernanceGuild({
  guildId,
  enactedBy: botId,
  enforcementMode: 'live',
  trustedRoleId: '55555555555555555',
  appealRoleId: '66666666666666666',
  parliamentForumId: '77777777777777777',
  courtForumId: '88888888888888888',
  courtChatChannelId: '12121212121212121',
  ...civicSetupDocuments(loadBootstrapDocuments({ serverName: 'Civic Adapter Test' }), civic),
});

await reconcileCivicMember(guild, userId, authority, () => now);
assert(held.get(userId).has(roleId));
assert.deepEqual(civicManagedUsers(guildId), [userId]);
assert.equal(db.prepare('SELECT state FROM civic_role_receipts WHERE guild_id = ?').get(guildId).state, 'owned');
await reconcileCivicMember(guild, userId, authority, () => now);
assert.equal(db.prepare('SELECT COUNT(*) AS n FROM civic_role_receipts').get().n, 1, 'duplicate reconciliation');

held.get(userId).add(unrelatedRoleId);
channel.permissionOverwrites.cache.set(userId, {
  id: userId,
  allow: bit(PermissionFlagsBits.AttachFiles),
  deny: bit(0n),
});
await assert.rejects(reconcileCivicMember(guild, userId, authority, () => now), /unenforceable/);
assert(!held.get(userId).has(roleId), 'direct allow releases the owned ineffective restriction');
assert(held.get(userId).has(unrelatedRoleId), 'release preserves unrelated roles');
assert.deepEqual(civicManagedUsers(guildId), []);
channel.permissionOverwrites.cache.delete(userId);
await reconcileCivicMember(guild, userId, authority, () => now);

channel.permissionOverwrites.cache.set(userId, {
  id: userId,
  allow: bit(0n),
  deny: bit(PermissionFlagsBits.ViewChannel),
});
await assert.rejects(reconcileCivicMember(guild, userId, authority, () => now), /unenforceable/);
assert(!held.get(userId).has(roleId), 'lost guaranteed access releases an owned restriction');
assert(held.get(userId).has(unrelatedRoleId));
channel.permissionOverwrites.cache.delete(userId);
await reconcileCivicMember(guild, userId, authority, () => now);

targetAdmin = true;
await assert.rejects(reconcileCivicMember(guild, userId, authority, () => now), /unenforceable/);
assert(!held.get(userId).has(roleId), 'new administrator access releases an owned restriction');
assert(held.get(userId).has(unrelatedRoleId));
targetAdmin = false;
await reconcileCivicMember(guild, userId, authority, () => now);

targetPosition = 30;
grounds = [ground(1, userId, { endsAt: now })];
await assert.rejects(reconcileCivicMember(guild, userId, authority, () => now), /cannot safely remove/);
assert(held.get(userId).has(roleId), 'promotion above the bot blocks removal');
assert.deepEqual(civicManagedUsers(guildId), [userId]);
targetPosition = 1;
actorCanManage = false;
await assert.rejects(reconcileCivicMember(guild, userId, authority, () => now), /cannot safely remove/);
assert(held.get(userId).has(roleId), 'lost ManageRoles blocks removal');
actorCanManage = true;
channel.permissionOverwrites.cache.set(roleId, {
  id: roleId,
  allow: bit(PermissionFlagsBits.AttachFiles),
  deny: bit(PermissionFlagsBits.AttachFiles),
});
await assert.rejects(reconcileCivicMember(guild, userId, authority, () => now), /channel permissions changed/);
assert(held.get(userId).has(roleId), 'mutated owned role cannot be removed');
channel.permissionOverwrites.cache.set(roleId, deny);
guildRoles.set(roleId, role(roleId, 1, PermissionFlagsBits.ManageRoles));
await assert.rejects(reconcileCivicMember(guild, userId, authority, () => now), /privileged, mutated/);
assert(held.get(userId).has(roleId), 'newly privileged role cannot be removed');
guildRoles.set(roleId, managed);
grounds = [ground(1)];
held.get(userId).delete(unrelatedRoleId);

grounds = [ground(1, userId), ground(2, userId)];
grounds[0].endsAt = now;
await reconcileCivicMember(guild, userId, authority, () => now);
assert(held.get(userId).has(roleId), 'other active case keeps role');
grounds = [ground(1, userId, { status: 'stayed' }), ground(2, userId, { status: 'revoked' })];
removalFails = true;
await assert.rejects(reconcileCivicMember(guild, userId, authority, () => now), /Discord removal failed/);
assert.deepEqual(civicManagedUsers(guildId), [userId], 'failed release retains receipt');
removalFails = false;
await reconcileCivicMember(guild, userId, authority, () => now);
assert(!held.get(userId).has(roleId));
assert.deepEqual(civicManagedUsers(guildId), []);

held.get(otherId).add(roleId);
grounds = [ground(3, otherId)];
await assert.rejects(reconcileCivicMember(guild, otherId, authority, () => now), /手動|manual/);
assert.deepEqual(civicManagedUsers(guildId), [], 'manual role is never claimed');
held.get(otherId).clear();

grounds = [ground(4)];
channel.permissionOverwrites.cache.set(roleId, {
  id: roleId,
  allow: bit(0n),
  deny: bit(PermissionFlagsBits.AttachFiles | PermissionFlagsBits.SendMessages),
});
await assert.rejects(reconcileCivicMember(guild, userId, authority, () => now), /overwrite|profile/);
assert(!held.get(userId).has(roleId), 'permission drift blocks award');
channel.permissionOverwrites.cache.set(roleId, deny);

ownerId = userId;
await assert.rejects(reconcileCivicMember(guild, userId, authority, () => now), /target|owner/);
ownerId = '10101010101010101';
guild.client.user.id = '98989898989898989';
await assert.rejects(reconcileCivicMember(guild, userId, authority, () => now), /identity|actor|bot/);
guild.client.user.id = botId;
assert.equal(fetchedId, '98989898989898989');

db.prepare('INSERT INTO civic_role_member_leases (guild_id, user_id, token, expires_at) VALUES (?, ?, ?, ?)')
  .run(guildId, userId, 'other-process', Date.now() + 60_000);
await assert.rejects(reconcileCivicMember(guild, userId, authority, () => now), /leased/);
db.prepare('DELETE FROM civic_role_member_leases WHERE guild_id = ?').run(guildId);

await reconcileCivicMember(guild, userId, authority, () => now);
db.prepare("UPDATE governance_guilds SET enforcement_mode = 'shadow' WHERE guild_id = ?").run(guildId);
grounds = [ground(4, userId, { endsAt: now })];
await reconcileCivicMember(guild, userId, authority, () => now);
assert(!held.get(userId).has(roleId), 'paused governance still releases owned role');
grounds = [ground(5)];
await reconcileCivicMember(guild, userId, authority, () => now);
assert(!held.get(userId).has(roleId), 'paused governance cannot award');
db.prepare("UPDATE governance_guilds SET enforcement_mode = 'live' WHERE guild_id = ?").run(guildId);

await reconcileCivicMember(guild, userId, authority, () => now);
currentRegistry = [];
grounds = [];
assert.deepEqual(await reconcileCivicMember(guild, userId, authority, () => now), {
  add: [],
  remove: [],
  required: [],
  expiredGroundIds: [],
});
assert(!held.get(userId).has(roleId), 'removed registration releases only its receipt');
assert.deepEqual(civicManagedUsers(guildId), []);
assert.deepEqual(await reconcileCivicMember(guild, userId, authority, () => now), {
  add: [],
  remove: [],
  required: [],
  expiredGroundIds: [],
}, 'empty live authority stays quiescent');

currentRegistry = registry;
grounds = [ground(6)];
allowAfterAdd = true;
await assert.rejects(reconcileCivicMember(guild, userId, authority, () => now));
assert(!held.get(userId).has(roleId), 'permission changes after confirmed add roll back that role');
assert.deepEqual(civicManagedUsers(guildId), [], 'confirmed rollback clears only its ownership receipt');
channel.permissionOverwrites.cache.delete(userId);
allowAfterAdd = false;
addFailsAfterEffect = true;
await assert.rejects(reconcileCivicMember(guild, userId, authority, () => now), /ambiguous/);
assert.equal(db.prepare('SELECT state FROM civic_role_receipts WHERE guild_id = ?').get(guildId).state, 'adding');
assert.deepEqual(civicManagedUsers(guildId), [userId]);
addFailsAfterEffect = false;
await assert.rejects(reconcileCivicMember(guild, userId, authority, () => now), /ambiguous prior add/);
held.get(userId).clear();
grounds = [];
await reconcileCivicMember(guild, userId, authority, () => now);
assert.deepEqual(civicManagedUsers(guildId), [], 'absent ambiguous add can be retried');
grounds = [ground(9)];
await reconcileCivicMember(guild, userId, authority, () => now);
assert(held.get(userId).has(roleId));
const ambiguousRole = '81818181818181818';
held.get(userId).add(ambiguousRole);
db.prepare("INSERT INTO civic_role_receipts VALUES(?,?,?,'adding','{}','{}',?)").run(
  guildId,
  userId,
  ambiguousRole,
  now,
);
grounds = [];
await assert.rejects(reconcileCivicMember(guild, userId, authority, () => now), /ambiguous prior add/);
assert(
  !held.get(userId).has(roleId) && held.get(userId).has(ambiguousRole),
  'a disputed add cannot strand a different expired grant',
);
for (
  const response of [{ status: 403, code: 50013 }, { status: 404, code: 10004 }, { status: 503, code: 10007 }]
) {
  missingUserResponse = response;
  await assert.rejects(reconcileCivicMember(guild, userId, authority, () => now));
  assert.deepEqual(civicManagedUsers(guildId), [userId]);
}
missingUserResponse = { status: 404, code: 10007 };
await reconcileCivicMember(guild, userId, authority, () => now);
assert.deepEqual(
  civicManagedUsers(guildId),
  [],
  'confirmed departure retires stale intent without modifying a member',
);
assert(held.get(userId).has(ambiguousRole));
missingUserResponse = null;
held.get(userId).clear();
grounds = [ground(10)];
db.prepare("INSERT INTO civic_role_receipts VALUES(?,?,?,'adding','{}','{}',?)").run(
  guildId,
  otherId,
  roleId,
  Date.now() - 130_000,
);
assert(civicRolePaused(guildId, roleId));
assert(!civicRolePaused(guildId, unrelatedRoleId));
assert(!civicRolePaused(otherId, roleId));
await assert.rejects(reconcileCivicMember(guild, userId, authority, () => now), /paused pending role release/);
assert(!held.get(userId).has(roleId), 'a stale receipt must pause new grants on the affected role');
db.prepare('INSERT INTO civic_role_member_leases VALUES(?,?,?,?)').run(
  guildId,
  otherId,
  'in-flight',
  Date.now() + 120_000,
);
assert(!civicRolePaused(guildId, roleId), 'an ongoing grant still holds its own lease');
db.prepare('DELETE FROM civic_role_member_leases WHERE user_id=?').run(otherId);
db.prepare('DELETE FROM civic_role_receipts WHERE user_id=?').run(otherId);
db.prepare(`INSERT INTO civic_preservations(case_id,guild_id,user_id,role_id,state,request_json,notice_id)
  VALUES(99,?,?,?,'releasing','{}','case-notice')`).run(guildId, otherId, roleId);
await assert.rejects(reconcileCivicMember(guild, userId, authority, () => now), /paused pending role release/);
assert(!held.get(userId).has(roleId));
db.prepare("UPDATE civic_preservations SET state='released' WHERE case_id=99").run();
await reconcileCivicMember(guild, userId, authority, () => now);
assert(held.get(userId).has(roleId), 'confirmed release allows new grants');
grounds = [];
await reconcileCivicMember(guild, userId, authority, () => now);
assert(!held.get(userId).has(roleId));
console.log('civic role adapter: isolated Discord + SQLite checks passed');
