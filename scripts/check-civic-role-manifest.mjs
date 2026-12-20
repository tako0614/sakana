import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashCivicRoleAccessProfile } from '../src/governance/civic-role-access.ts';
import {
  AKAGUMI_ADMIN_CATEGORY_ID,
  AKAGUMI_OBSERVER_ROLE_ID,
  AKAGUMI_STUDIO_GUILD_ID,
  civicCustodyBindings,
  civicRoleBindings,
  civicPublicNoticeChannel,
  akagumiPrivateObserverScope,
} from '../src/governance/civic-role-manifest.ts';

const tempDirectory = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'sakana-civic-role-manifest-'));
const manifestPath = join(tempDirectory, 'manifest.json');
const previousManifestPath = process.env.GOVERNANCE_CIVIC_ROLE_MANIFEST;

const ids = {
  guild: '11111111111111111',
  otherGuild: '12121212121212121',
  role: '22222222222222222',
  roleTwo: '23232323232323232',
  trusted: '33333333333333333',
  appeal: '34343434343434343',
  legislature: '35353535353535353',
  judiciary: '36363636363636363',
  observer: '37373737373737373',
  procedure: '44444444444444444',
  parliament: '45454545454545454',
  court: '46464646464646464',
  statute: '47474747474747474',
  courtChat: '48484848484848484',
  restricted: '49494949494949494',
  restrictedTwo: '49494949494949495',
  general: '49494949494949496',
  arrest: '49494949494949497',
  prison: '49494949494949498',
  life: '49494949494949499',
};

const guild = {
  guild_id: ids.guild,
  trusted_role_id: ids.trusted,
  appeal_role_id: ids.appeal,
  legislature_role_id: ids.legislature,
  judiciary_role_id: ids.judiciary,
  procedure_channel_id: ids.procedure,
  parliament_forum_id: ids.parliament,
  court_forum_id: ids.court,
  statute_forum_id: ids.statute,
  court_chat_channel_id: ids.courtChat,
};

const guarantees = [
  { channelId: ids.procedure, channelType: 'GuildText', abilities: ['ViewChannel', 'ReadMessageHistory'] },
  {
    channelId: ids.parliament,
    channelType: 'GuildForum',
    abilities: ['ViewChannel', 'ReadMessageHistory', 'SendMessagesInThreads'],
  },
  {
    channelId: ids.court,
    channelType: 'GuildForum',
    abilities: ['ViewChannel', 'ReadMessageHistory', 'SendMessagesInThreads'],
  },
  { channelId: ids.statute, channelType: 'GuildForum', abilities: ['ViewChannel', 'ReadMessageHistory'] },
  {
    channelId: ids.courtChat,
    channelType: 'GuildText',
    abilities: ['ViewChannel', 'ReadMessageHistory', 'SendMessages'],
  },
  {
    channelId: ids.general,
    channelType: 'GuildText',
    abilities: ['ViewChannel', 'ReadMessageHistory', 'SendMessages'],
  },
];

function profile(roleId = ids.role, overrides = {}) {
  return {
    version: 1,
    roleId,
    channels: [{ channelId: ids.restricted, channelType: 'GuildText', deniedAbilities: ['AttachFiles'] }],
    guaranteedAccess: structuredClone(guarantees),
    ...overrides,
  };
}
function writeManifest(bindings, extra = {}, guildId = ids.guild) {
  writeFileSync(
    manifestPath,
    JSON.stringify({
      version: 1,
      guilds: { [guildId]: bindings },
      ...extra,
    }),
  );
  process.env.GOVERNANCE_CIVIC_ROLE_MANIFEST = manifestPath;
}
function feature(kind, value = profile()) {
  return { kind, profile: value };
}
function custody(kind, roleId) {
  return {
    kind,
    profile: {
      version: 1,
      roleId,
      channels: [ids.restricted, ids.restrictedTwo].map((channelId) => ({
        channelId,
        channelType: 'GuildText',
        deniedAbilities: [
          'SendMessages',
          'SendMessagesInThreads',
          'CreatePublicThreads',
          'CreatePrivateThreads',
        ],
      })),
      guaranteedAccess: structuredClone(guarantees),
    },
  };
}
try {
  delete process.env.GOVERNANCE_CIVIC_ROLE_MANIFEST;
  assert.deepEqual(civicRoleBindings(guild), []);
  assert.deepEqual(civicCustodyBindings(guild), []);

  process.env.GOVERNANCE_CIVIC_ROLE_MANIFEST = fileURLToPath(
    new URL('../governance/civic/role-manifest.example.json', import.meta.url),
  );
  const setupGuild = { ...guild, statute_forum_id: '', court_chat_channel_id: ids.court, appeal_role_id: '' };
  const exampleBindings = civicRoleBindings(setupGuild);
  assert.equal(exampleBindings.length, 1);
  assert.deepEqual(exampleBindings[0].profile.channels.map((channel) => channel.channelId), ['49494949494949494']);
  const exampleCustody = civicCustodyBindings(setupGuild);
  assert.equal(exampleCustody.length, 1);
  assert.equal(exampleCustody[0].kind, 'prison');
  assert.deepEqual(
    exampleBindings[0].profile.guaranteedAccess.find((g) => g.channelId === ids.court).abilities.sort(),
    ['ReadMessageHistory', 'ViewChannel'],
  );

  writeManifest([], { guilds: { [ids.otherGuild]: [] } });
  assert.deepEqual(civicRoleBindings(guild), []);

  const original = profile();
  writeManifest([feature('attachments', original)]);
  const first = civicRoleBindings(guild);
  assert.equal(first.length, 1);
  assert.equal(first[0].kind, 'attachments');
  assert.deepEqual(first[0].scopeChannelIds, ['49494949494949494']);
  assert.equal(first[0].profileHash, hashCivicRoleAccessProfile(original));
  first[0].profile.channels[0].deniedAbilities[0] = 'SendMessages';
  assert.equal(civicRoleBindings(guild)[0].profile.channels[0].deniedAbilities[0], 'AttachFiles');
  assert.equal(civicRoleBindings(guild)[0].profileHash, hashCivicRoleAccessProfile(original));

  writeManifest([feature('attachments', profile())]);
  const updated = structuredClone(profile());
  updated.channels[0].channelId = '49494949494949495';
  writeManifest([feature('attachments', updated)]);
  assert.equal(civicRoleBindings(guild)[0].profileHash, hashCivicRoleAccessProfile(updated));
  assert.notEqual(civicRoleBindings(guild)[0].profileHash, hashCivicRoleAccessProfile(original));

  const custodyRows = [custody('arrest', ids.arrest), custody('prison', ids.prison), custody('life', ids.life)];
  writeManifest([feature('attachments'), ...custodyRows]);
  assert.deepEqual(civicRoleBindings(guild).map((binding) => binding.kind), ['attachments']);
  const custodyBindings = civicCustodyBindings(guild);
  assert.deepEqual(custodyBindings.map((binding) => binding.kind), ['arrest', 'prison', 'life']);
  assert.equal(custodyBindings[0].profileHash, hashCivicRoleAccessProfile(custodyRows[0].profile));
  assert.deepEqual(custodyBindings[0].scopeChannelIds, [ids.restricted, ids.restrictedTwo]);
  custodyBindings[0].profile.channels[0].deniedAbilities[0] = 'AttachFiles';
  assert.equal(civicCustodyBindings(guild)[0].profile.channels[0].deniedAbilities.includes('AttachFiles'), false);

  writeManifest([custody('arrest', ids.role), feature('attachments', profile(ids.role))]);
  assert.throws(() => civicCustodyBindings(guild), /duplicate civic restriction role id/);
  assert.throws(() => civicRoleBindings(guild), /duplicate civic restriction role id/);
  writeManifest([custody('arrest', ids.arrest), custody('arrest', ids.prison)]);
  assert.throws(() => civicCustodyBindings(guild), /duplicate civic restriction kind/);

  const withoutProtection = custody('life', ids.life);
  withoutProtection.profile.guaranteedAccess = guarantees.filter((entry) => entry.channelId !== ids.courtChat);
  writeManifest([withoutProtection]);
  assert.throws(() => civicCustodyBindings(guild), /not guaranteed|retain viewing and history/);
  const missingGeneral = custody('life', ids.life);
  missingGeneral.profile.guaranteedAccess = guarantees.filter((entry) => entry.channelId !== ids.general);
  writeManifest([missingGeneral]);
  assert.throws(() => civicCustodyBindings(guild), /separate general GuildText/);
  const restrictedProtectedCustody = custody('life', ids.life);
  restrictedProtectedCustody.profile.channels[0].channelId = ids.courtChat;
  restrictedProtectedCustody.profile.guaranteedAccess = guarantees.filter((entry) =>
    entry.channelId !== ids.courtChat
  );
  writeManifest([restrictedProtectedCustody]);
  assert.throws(() => civicCustodyBindings(guild), /cannot be restricted/);
  const wrongProtectedType = custody('life', ids.life);
  wrongProtectedType.profile.guaranteedAccess.find((entry) => entry.channelId === ids.courtChat).channelType =
    'GuildForum';
  writeManifest([wrongProtectedType]);
  assert.throws(() => civicCustodyBindings(guild), /not guaranteed/);
  const noProtectedSetup = { ...guild, court_forum_id: '' };
  writeManifest([custody('life', ids.life)]);
  assert.throws(() => civicCustodyBindings(noProtectedSetup), /every protected governance channel/);
  writeManifest([feature('attachments', profile(ids.trusted))]);
  assert.throws(() => civicRoleBindings(guild), /control role/);
  writeManifest([feature('attachments', profile(ids.observer))]);
  assert.throws(() => civicRoleBindings(guild, ids.observer), /control role/);
  for (const controlId of [ids.appeal, ids.legislature, ids.judiciary]) {
    writeManifest([feature('attachments', profile(controlId))]);
    assert.throws(() => civicRoleBindings(guild), /control role/);
  }

  const restrictedProtected = profile(ids.role, {
    channels: [{ channelId: ids.court, channelType: 'GuildForum', deniedAbilities: ['AttachFiles'] }],
  });
  writeManifest([feature('attachments', restrictedProtected)]);
  assert.throws(() => civicRoleBindings(guild), /cannot be restricted/);

  const missingGuarantee = profile(ids.role, {
    guaranteedAccess: guarantees.filter((entry) => entry.channelId !== ids.court),
  });
  writeManifest([feature('attachments', missingGuarantee)]);
  assert.throws(() => civicRoleBindings(guild), /not guaranteed/);

  const insufficientCourt = profile(ids.role, {
    guaranteedAccess: guarantees.map((entry) =>
      entry.channelId === ids.court ? { ...entry, abilities: ['ViewChannel'] } : entry
    ),
  });
  writeManifest([feature('attachments', insufficientCourt)]);
  assert.throws(() => civicRoleBindings(guild), /not guaranteed/);

  writeManifest([feature('attachments'), feature('attachments', profile(ids.roleTwo))]);
  assert.throws(() => civicRoleBindings(guild), /duplicate civic restriction kind/);
  const threadProfile = profile(ids.role, {
    channels: [{
      channelId: ids.restricted,
      channelType: 'GuildText',
      deniedAbilities: ['CreatePrivateThreads', 'CreatePublicThreads'],
    }],
  });
  writeManifest([feature('attachments'), feature('threads', threadProfile)]);
  assert.throws(() => civicRoleBindings(guild), /duplicate civic restriction role id/);

  writeManifest([feature('unknown')]);
  assert.throws(() => civicRoleBindings(guild), /binding shape/);
  writeManifest([feature('attachments', profile(ids.role, { unexpected: true }))]);
  assert.throws(() => civicRoleBindings(guild), /profile shape/);
  writeFileSync(
    manifestPath,
    JSON.stringify({ version: 1, guilds: { [ids.guild]: [feature('attachments')] }, extra: true }),
  );
  assert.throws(() => civicRoleBindings(guild), /manifest shape/);
  process.env.GOVERNANCE_CIVIC_ROLE_MANIFEST = 'relative.json';
  assert.throws(() => civicRoleBindings(guild), /absolute local file path/);

  // Optional protected channels are omitted when the guild row has no configured channel id.
  const partialGuild = { ...guild, court_chat_channel_id: '', procedure_channel_id: '' };
  writeManifest([feature(
    'attachments',
    profile(ids.role, {
      guaranteedAccess: guarantees.filter((entry) =>
        entry.channelId !== ids.procedure && entry.channelId !== ids.courtChat
      ),
    }),
  )]);
  assert.equal(civicRoleBindings(partialGuild).length, 1);

  // Actual new setup aliases courtChat to the read-only forum and publishes statutes on the Web.
  const modern = { ...guild, court_chat_channel_id: ids.court, statute_forum_id: '', appeal_role_id: '' };
  const currentGuarantees = guarantees.filter((entry) => ![ids.courtChat, ids.statute].includes(entry.channelId))
    .map((entry) =>
      entry.channelId === ids.court ? { ...entry, abilities: ['ViewChannel', 'ReadMessageHistory'] } : entry
    );
  const modernPrison = custody('prison', ids.prison);
  modernPrison.profile.guaranteedAccess = currentGuarantees;
  writeManifest([
    feature('attachments', profile(ids.role, { guaranteedAccess: currentGuarantees })),
    modernPrison,
  ]);
  assert.equal(civicCustodyBindings(modern).length, 1);
  assert.equal(civicRoleBindings(modern).length, 1);
  const akagumi = {
    ...modern,
    guild_id: AKAGUMI_STUDIO_GUILD_ID,
    records_channel_id: '49555555555555555',
  };
  const akagumiGuarantees = currentGuarantees.filter((entry) => entry.channelId !== ids.procedure);
  akagumiGuarantees.push({
    channelId: akagumi.records_channel_id,
    channelType: 'GuildText',
    abilities: ['ViewChannel', 'ReadMessageHistory'],
  });
  const privateProcedure = feature('attachments', profile(ids.role, {
    channels: [{ channelId: ids.restricted, channelType: 'GuildText', deniedAbilities: ['AttachFiles'] }],
    guaranteedAccess: akagumiGuarantees,
  }));
  writeManifest([privateProcedure], {}, AKAGUMI_STUDIO_GUILD_ID);
  assert.equal(civicRoleBindings(akagumi).length, 1,
    'private procedure channels stay protected without a public-access guarantee');
  privateProcedure.profile.channels[0].channelId = ids.procedure;
  writeManifest([privateProcedure], {}, AKAGUMI_STUDIO_GUILD_ID);
  assert.throws(() => civicRoleBindings(akagumi), /cannot be restricted/);
  assert.equal(civicPublicNoticeChannel(akagumi), akagumi.records_channel_id);
  assert.equal(civicPublicNoticeChannel(modern), modern.procedure_channel_id);
  assert.equal(akagumiPrivateObserverScope(
    AKAGUMI_STUDIO_GUILD_ID,
    AKAGUMI_OBSERVER_ROLE_ID,
    AKAGUMI_ADMIN_CATEGORY_ID,
  ), true);
  assert.equal(akagumiPrivateObserverScope(
    AKAGUMI_STUDIO_GUILD_ID,
    ids.observer,
    AKAGUMI_ADMIN_CATEGORY_ID,
  ), false);
  writeManifest([feature('attachments', profile(ids.role, { guaranteedAccess: currentGuarantees }))]);
  const split = { ...modern, records_channel_id: '49555555555555555' };
  assert.throws(() => civicRoleBindings(split), /not guaranteed/);
  for (const channelType of ['GuildForum', 'GuildText']) {
    const guaranteedAccess = [...currentGuarantees, {
      channelId: split.records_channel_id, channelType, abilities: ['ViewChannel', 'ReadMessageHistory'],
    }];
    modernPrison.profile.guaranteedAccess = guaranteedAccess;
    writeManifest([feature('attachments', profile(ids.role, { guaranteedAccess })), modernPrison]);
    if (channelType === 'GuildForum') {
      assert.throws(() => civicRoleBindings(split), /not guaranteed/);
      assert.throws(() => civicCustodyBindings(split), /not guaranteed/);
    } else {
      assert.equal(civicRoleBindings(split).length, 1);
      assert.equal(civicCustodyBindings(split).length, 1);
    }
  }
  console.log('civic role manifest checks passed');
} finally {
  if (previousManifestPath === undefined) delete process.env.GOVERNANCE_CIVIC_ROLE_MANIFEST;
  else process.env.GOVERNANCE_CIVIC_ROLE_MANIFEST = previousManifestPath;
  rmSync(tempDirectory, { recursive: true, force: true });
}
