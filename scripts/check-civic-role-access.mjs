import assert from 'node:assert/strict';
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import {
  hashCivicRoleAccessProfile,
  validateCivicRoleAbility,
  validateCivicRoleAccessProfile,
  verifyCivicRoleAccess,
} from '../src/governance/civic-role-access.js';

const guildId = '11111111111111111';
const userId = '22222222222222222';
const botId = '99999999999999999';
const ids = ['33333333333333333', '44444444444444444', '55555555555555555'];
const channels = ['66666666666666666', '77777777777777777', '88888888888888888'];
const bit = (value) => ({ bitfield: value });
const role = (id, position, bits = 0n) => ({
  id,
  guild: { id: guildId },
  managed: false,
  permissions: { bitfield: bits, has: (flag) => (bits & flag) === flag },
  comparePositionTo(other) {
    return position - other.position;
  },
  position,
});
const overwrite = (id, allow = 0n, deny = 0n) => ({ id, allow: bit(allow), deny: bit(deny) });
const channel = (id, type, overwrites = []) => ({
  id,
  type,
  permissionOverwrites: { cache: new Map(overwrites.map((item) => [item.id, item])) },
});

const profiles = [
  ...ids.map((roleId) => ({
    version: 1,
    roleId,
    channels: [{
      channelId: channels[0],
      channelType: 'GuildText',
      deniedAbilities: [
        'SendMessages',
        'SendMessagesInThreads',
        'CreatePublicThreads',
        'CreatePrivateThreads',
      ],
    }],
    guaranteedAccess: [{
      channelId: channels[1],
      channelType: 'GuildText',
      abilities: [
        'ViewChannel',
        'ReadMessageHistory',
        'SendMessages',
      ],
    }],
  })),
];
const registry = ['arrest', 'prison', 'life'].map((kind, i) => ({
  kind,
  roleId: ids[i],
  profileHash: hashCivicRoleAccessProfile(profiles[i]),
  registrationLawId: i + 1,
  provisionCode: `P${i + 1}`,
}));

let targetRoleIds = [];
const guildRoles = new Map([[guildId, role(guildId, 0)], ...ids.map((id, i) => [id, role(id, i + 1)])]);
const everyone = guildRoles.get(guildId);
const makeGuild = () => {
  const textBase = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory |
    PermissionFlagsBits.SendMessages | PermissionFlagsBits.AttachFiles |
    PermissionFlagsBits.SendMessagesInThreads |
    PermissionFlagsBits.CreatePublicThreads | PermissionFlagsBits.CreatePrivateThreads;
  const testChannels = [
    channel(channels[0], ChannelType.GuildText, [
      overwrite(guildId, textBase),
      ...ids.map((id) =>
        overwrite(
          id,
          0n,
          PermissionFlagsBits.SendMessages | PermissionFlagsBits.SendMessagesInThreads |
            PermissionFlagsBits.CreatePublicThreads | PermissionFlagsBits.CreatePrivateThreads,
        )
      ),
    ]),
    channel(channels[1], ChannelType.GuildText, [overwrite(
      guildId,
      PermissionFlagsBits.ViewChannel |
        PermissionFlagsBits.ReadMessageHistory | PermissionFlagsBits.SendMessages,
    )]),
    channel(channels[2], ChannelType.GuildText, [overwrite(guildId, textBase)]),
  ];
  const guild = {
    id: guildId,
    ownerId: '10101010101010101',
    client: { user: { id: botId } },
    roles: {
      everyone,
      cache: new Map(guildRoles),
      async fetch() {
        return new Map(guildRoles);
      },
    },
    channels: {
      cache: new Map(testChannels.map((item) => [item.id, item])),
      async fetch() {
        return new Map(testChannels.map((item) => [item.id, item]));
      },
    },
    members: {
      async fetch(options) {
        return options.user === userId ? target : actor;
      },
    },
  };
  const target = {
    id: userId,
    guild,
    user: { id: userId, bot: false },
    permissions: {
      has: (flag) => targetRoleIds.some((id) => (guildRoles.get(id).permissions.bitfield & flag) === flag),
    },
    roles: {
      cache: new Map(targetRoleIds.map((id) => [id, guildRoles.get(id)])),
      highest: role('target-highest', 2),
    },
  };
  const actor = {
    id: botId,
    guild,
    user: { id: botId, bot: true },
    permissions: { has: (flag) => flag === PermissionFlagsBits.ManageRoles },
    roles: { highest: role('bot-highest', 20) },
  };
  return { guild, target, actor };
};
const input = (requiredRoleIds, patch = {}) => ({ ...makeGuild(), registry, profiles, requiredRoleIds, ...patch });
const fails = (promise, pattern) => assert.rejects(promise, pattern);

assert.deepEqual(validateCivicRoleAccessProfile(profiles[0]).guaranteedAccess[0].abilities, [
  'ReadMessageHistory',
  'SendMessages',
  'ViewChannel',
]);
assert.equal(
  hashCivicRoleAccessProfile({ ...profiles[0], channels: [...profiles[0].channels].reverse() }),
  hashCivicRoleAccessProfile(profiles[0]),
);
assert.throws(() => validateCivicRoleAccessProfile({ ...profiles[0], extra: true }), /shape/);
assert.throws(() => validateCivicRoleAccessProfile({ ...profiles[2], channels: [] }), /shape/);
assert.throws(
  () =>
    validateCivicRoleAccessProfile({
      ...profiles[0],
      channels: [{ ...profiles[0].channels[0], deniedAbilities: ['BanMembers'] }],
    }),
  /unsupported/,
);
assert.throws(
  () =>
    validateCivicRoleAccessProfile({
      ...profiles[0],
      channels: [{ ...profiles[0].channels[0], channelType: 'PublicThread' }],
    }),
  /unsupported/,
);
const featureProfile = (roleId, channelId, channelType, deniedAbilities, guaranteedAccess = []) => ({
  version: 1,
  roleId,
  channels: [{ channelId, channelType, deniedAbilities }],
  guaranteedAccess,
});
for (const kind of ['arrest', 'prison', 'life']) {
  assert.doesNotThrow(() => validateCivicRoleAbility(kind, profiles[0]));
  assert.throws(() =>
    validateCivicRoleAbility(
      kind,
      featureProfile(ids[0], channels[0], 'GuildVoice', [
        'SendMessages',
        'SendMessagesInThreads',
        'CreatePublicThreads',
        'CreatePrivateThreads',
      ]),
    ), /GuildText/);
  assert.throws(
    () => validateCivicRoleAbility(kind, featureProfile(ids[0], channels[0], 'GuildText', ['SendMessages'])),
    /exactly the fixed/,
  );
}
assert.doesNotThrow(() =>
  validateCivicRoleAbility('attachments', featureProfile(ids[0], channels[0], 'GuildText', ['AttachFiles']))
);
assert.throws(
  () =>
    validateCivicRoleAbility(
      'attachments',
      featureProfile(ids[0], channels[0], 'GuildText', ['AttachFiles', 'SendMessages']),
    ),
  /exactly its designated/,
);
assert.doesNotThrow(() =>
  validateCivicRoleAbility(
    'threads',
    featureProfile(ids[1], channels[0], 'GuildText', ['CreatePublicThreads', 'CreatePrivateThreads']),
  )
);
assert.throws(
  () =>
    validateCivicRoleAbility('threads', featureProfile(ids[1], channels[0], 'GuildText', ['CreatePublicThreads'])),
  /exactly its designated/,
);
assert.doesNotThrow(() =>
  validateCivicRoleAbility('threads', featureProfile(ids[1], channels[0], 'GuildForum', ['SendMessages']))
);
assert.throws(
  () =>
    validateCivicRoleAbility(
      'threads',
      featureProfile(ids[1], channels[0], 'GuildForum', ['SendMessages', 'SendMessagesInThreads']),
    ),
  /exactly its designated/,
);
assert.doesNotThrow(() =>
  validateCivicRoleAbility('stream', featureProfile(ids[1], channels[0], 'GuildVoice', ['Stream']))
);
assert.throws(
  () => validateCivicRoleAbility('stream', featureProfile(ids[1], channels[0], 'GuildStageVoice', ['Stream'])),
  /unsupported channel type/,
);
assert.doesNotThrow(() =>
  validateCivicRoleAbility('soundboard', featureProfile(ids[1], channels[0], 'GuildVoice', ['UseSoundboard']))
);
assert.doesNotThrow(() =>
  validateCivicRoleAbility(
    'voice_messages',
    featureProfile(ids[1], channels[0], 'GuildAnnouncement', ['SendVoiceMessages']),
  )
);
assert.doesNotThrow(() =>
  validateCivicRoleAbility(
    'invites',
    featureProfile(ids[1], channels[0], 'GuildStageVoice', ['CreateInstantInvite']),
  )
);
assert.doesNotThrow(() =>
  validateCivicRoleAccessProfile(featureProfile(
    ids[0],
    channels[0],
    'GuildText',
    ['AttachFiles'],
    [{ channelId: channels[0], channelType: 'GuildText', abilities: ['SendMessages'] }],
  ))
);

// A standalone feature role is a valid non-empty registry subset, with authoritative fetch results.
const attachmentProfile = featureProfile(ids[0], channels[0], 'GuildText', ['AttachFiles'], [
  { channelId: channels[0], channelType: 'GuildText', abilities: ['SendMessages'] },
]);
const attachmentRegistry = [{
  kind: 'attachments',
  roleId: ids[0],
  profileHash: hashCivicRoleAccessProfile(attachmentProfile),
  registrationLawId: 4,
  provisionCode: 'F1',
}];
const attachmentGuild = makeGuild();
const attachmentChannel = attachmentGuild.guild.channels.cache.get(channels[0]);
attachmentChannel.permissionOverwrites.cache.set(ids[0], overwrite(ids[0], 0n, PermissionFlagsBits.AttachFiles));
attachmentGuild.guild.roles.cache.set(ids[0], {
  ...guildRoles.get(ids[0]),
  permissions: { bitfield: 0n },
  managed: false,
});
const standalone = await verifyCivicRoleAccess({
  ...attachmentGuild,
  registry: attachmentRegistry,
  profiles: [attachmentProfile],
  requiredRoleIds: [ids[0]],
});
assert.deepEqual(standalone.requiredRoleIds, [ids[0]]);
const unchanged = makeGuild();
const restricted = unchanged.guild.channels.cache.get(channels[0]).permissionOverwrites.cache;
restricted.set(ids[0], overwrite(ids[0], 0n, PermissionFlagsBits.AttachFiles));
restricted.set(userId, overwrite(userId, 0n, PermissionFlagsBits.AttachFiles));
await fails(
  verifyCivicRoleAccess({
    ...unchanged,
    registry: attachmentRegistry,
    profiles: [attachmentProfile],
    requiredRoleIds: [ids[0]],
  }),
  /no effective permission/,
);
restricted.set(userId, overwrite(userId, PermissionFlagsBits.AttachFiles, 0n));
await fails(
  verifyCivicRoleAccess({
    ...unchanged,
    registry: attachmentRegistry,
    profiles: [attachmentProfile],
    requiredRoleIds: [ids[0]],
  }),
  /projected permissions/,
);
restricted.delete(userId);
restricted.set(guildId, overwrite(guildId, PermissionFlagsBits.AttachFiles, PermissionFlagsBits.ViewChannel));
await fails(
  verifyCivicRoleAccess({
    ...unchanged,
    registry: attachmentRegistry,
    profiles: [attachmentProfile],
    requiredRoleIds: [ids[0]],
  }),
  /no effective permission/,
);

const threadProfile = featureProfile(ids[1], channels[2], 'GuildText', [
  'CreatePublicThreads',
  'CreatePrivateThreads',
]);
const twoFeatureRegistry = [attachmentRegistry[0], {
  kind: 'threads',
  roleId: ids[1],
  profileHash: hashCivicRoleAccessProfile(threadProfile),
  registrationLawId: 5,
  provisionCode: 'F2',
}];
const twoFeatureGuild = makeGuild();
twoFeatureGuild.guild.channels.cache.get(channels[0]).permissionOverwrites.cache.set(
  ids[0],
  overwrite(ids[0], 0n, PermissionFlagsBits.AttachFiles),
);
twoFeatureGuild.guild.channels.cache.get(channels[0]).permissionOverwrites.cache.delete(ids[1]);
twoFeatureGuild.guild.channels.cache.get(channels[2]).permissionOverwrites.cache.set(
  ids[1],
  overwrite(ids[1], 0n, PermissionFlagsBits.CreatePublicThreads | PermissionFlagsBits.CreatePrivateThreads),
);
const bothFeatures = await verifyCivicRoleAccess({
  ...twoFeatureGuild,
  registry: twoFeatureRegistry,
  profiles: [attachmentProfile, threadProfile],
  requiredRoleIds: [ids[0], ids[1]],
});
assert.deepEqual(bothFeatures.requiredRoleIds, [ids[0], ids[1]]);

// Forum thread restriction removes post creation while preserving permission to reply.
const forumProfile = featureProfile(ids[2], channels[2], 'GuildForum', ['SendMessages'], [
  { channelId: channels[2], channelType: 'GuildForum', abilities: ['SendMessagesInThreads'] },
]);
const forumRegistry = [{
  kind: 'threads',
  roleId: ids[2],
  profileHash: hashCivicRoleAccessProfile(forumProfile),
  registrationLawId: 6,
  provisionCode: 'F3',
}];
const forumGuild = makeGuild();
forumGuild.guild.channels.cache.get(channels[0]).permissionOverwrites.cache.delete(ids[2]);
const forumChannel = forumGuild.guild.channels.cache.get(channels[2]);
forumChannel.type = ChannelType.GuildForum;
forumChannel.permissionOverwrites.cache.delete(ids[2]);
forumChannel.permissionOverwrites.cache.set(ids[2], overwrite(ids[2], 0n, PermissionFlagsBits.SendMessages));
const forumResult = await verifyCivicRoleAccess({
  ...forumGuild,
  registry: forumRegistry,
  profiles: [forumProfile],
  requiredRoleIds: [ids[2]],
});
assert.equal(forumResult.guaranteedAccess[0].abilities[0], 'SendMessagesInThreads');

// Stale manager caches are ignored: verification consumes each forced fetch result.
const staleCacheGuild = makeGuild();
staleCacheGuild.guild.channels.cache.get(channels[0]).permissionOverwrites.cache.set(
  ids[0],
  overwrite(ids[0], 0n, PermissionFlagsBits.AttachFiles),
);
staleCacheGuild.guild.roles.cache.clear();
staleCacheGuild.guild.channels.cache.clear();
await verifyCivicRoleAccess({
  ...staleCacheGuild,
  registry: attachmentRegistry,
  profiles: [attachmentProfile],
  requiredRoleIds: [ids[0]],
});

targetRoleIds = [];
const allowed = await verifyCivicRoleAccess(input([ids[0]]));
assert.deepEqual(allowed.requiredRoleIds, [ids[0]]);
assert.deepEqual(allowed.guaranteedAccess[0].abilities, ['ReadMessageHistory', 'SendMessages', 'ViewChannel']);
assert.equal(allowed.guildId, guildId);
const multiple = await verifyCivicRoleAccess(input([ids[0], ids[1]]));
assert.equal(multiple.guaranteedAccess.length, 2);

// Custody restrictions are effective only when all four fixed denies remove granted abilities.
const custodyGuild = makeGuild();
const custodyResult = await verifyCivicRoleAccess({
  ...custodyGuild,
  registry,
  profiles,
  requiredRoleIds: [ids[0]],
});
assert.deepEqual(custodyResult.requiredRoleIds, [ids[0]]);
assert.deepEqual(custodyResult.guaranteedAccess[0].abilities, [
  'ReadMessageHistory',
  'SendMessages',
  'ViewChannel',
]);
// Users who never had private thread creation can still lose posting access.
const ordinary = makeGuild();
ordinary.guild.channels.cache.get(channels[0]).permissionOverwrites.cache.set(
  guildId,
  overwrite(
    guildId,
    PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages | PermissionFlagsBits.ReadMessageHistory,
  ),
);
await verifyCivicRoleAccess({ ...ordinary, registry, profiles, requiredRoleIds: [ids[0]] });
for (
  const permissions of [
    PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory,
    PermissionFlagsBits.SendMessages,
  ]
) {
  const inert = makeGuild();
  inert.guild.channels.cache.get(channels[0]).permissionOverwrites.cache.set(
    guildId,
    overwrite(guildId, permissions),
  );
  await fails(
    verifyCivicRoleAccess({ ...inert, registry, profiles, requiredRoleIds: [ids[0]] }),
    /no effective posting/,
  );
}
const custodyAllowOverride = makeGuild();
custodyAllowOverride.guild.channels.cache.get(channels[0]).permissionOverwrites.cache.set(
  ids[0],
  overwrite(
    ids[0],
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.SendMessagesInThreads |
      PermissionFlagsBits.CreatePublicThreads | PermissionFlagsBits.CreatePrivateThreads,
  ),
);
await fails(
  verifyCivicRoleAccess({ ...custodyAllowOverride, registry, profiles, requiredRoleIds: [ids[0]] }),
  /unregistered|exact Discord overwrite/,
);
const custodyMemberAllow = makeGuild();
custodyMemberAllow.guild.channels.cache.get(channels[0]).permissionOverwrites.cache.set(
  userId,
  overwrite(userId, PermissionFlagsBits.SendMessages),
);
await fails(
  verifyCivicRoleAccess({ ...custodyMemberAllow, registry, profiles, requiredRoleIds: [ids[0]] }),
  /projected permissions/,
);

// Removing a previously owned managed role restores only its pinned access.
targetRoleIds = [ids[0]];
await verifyCivicRoleAccess(input([]));
targetRoleIds = [];

const mismatched = makeGuild();
mismatched.guild.channels.cache.get(channels[0]).permissionOverwrites.cache.set(
  ids[0],
  overwrite(ids[0], 0n, PermissionFlagsBits.SendMessages | PermissionFlagsBits.AddReactions),
);
await fails(
  verifyCivicRoleAccess({ ...mismatched, registry, profiles, requiredRoleIds: [ids[0]] }),
  /unregistered|exact Discord overwrite/,
);
const wrongType = makeGuild();
wrongType.guild.channels.cache.get(channels[0]).type = ChannelType.GuildVoice;
await fails(
  verifyCivicRoleAccess({ ...wrongType, registry, profiles, requiredRoleIds: [ids[0]] }),
  /channel type|unsupported/,
);
const brokenGuarantee = makeGuild();
brokenGuarantee.guild.channels.cache.get(channels[1]).permissionOverwrites.cache.set(
  userId,
  overwrite(userId, 0n, PermissionFlagsBits.ReadMessageHistory),
);
await fails(
  verifyCivicRoleAccess({ ...brokenGuarantee, registry, profiles, requiredRoleIds: [ids[0]] }),
  /guaranteed access/,
);
const admin = makeGuild();
admin.target.permissions.has = (flag) => flag === PermissionFlagsBits.Administrator;
await fails(verifyCivicRoleAccess({ ...admin, registry, profiles, requiredRoleIds: [ids[0]] }), /administrator/);
const noBotPower = makeGuild();
noBotPower.actor.permissions.has = () => false;
await fails(
  verifyCivicRoleAccess({ ...noBotPower, registry, profiles, requiredRoleIds: [ids[0]] }),
  /ManageRoles/,
);
const badHierarchy = makeGuild();
badHierarchy.actor.roles.highest = role('bot-low', 1);
await fails(
  verifyCivicRoleAccess({ ...badHierarchy, registry, profiles, requiredRoleIds: [ids[0]] }),
  /hierarchy/,
);
const owner = makeGuild();
owner.target.id = owner.guild.ownerId;
owner.guild.members.fetch = async (options) => options.user === botId ? owner.actor : owner.target;
await fails(
  verifyCivicRoleAccess({ ...owner, registry, profiles, requiredRoleIds: [ids[0]] }),
  /target, actor, or guild/,
);

console.log(
  'civic role access: profile hashing, exact projections, protected access, hierarchy, and fail-closed cases OK',
);
