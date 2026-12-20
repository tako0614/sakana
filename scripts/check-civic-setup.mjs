import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'sakana-civic-setup-'));
process.env.DATABASE_PATH = join(directory, 'main.sqlite');
process.env.ARCHIVE_DB_PATH = join(directory, 'archive.sqlite');
process.env.OPENROUTER_API_KEY = 'check';
process.env.MEMORY_EMBEDDINGS = '0';
const originalNow = Date.now;
let clock = Date.UTC(2027, 2, 1);
Date.now = () => clock;
try {
  const { ChannelType, Collection, PermissionFlagsBits, PermissionsBitField } = await import('discord.js');
  const { loadBootstrapDocuments } = await import('../src/governance/config.js');
  const { civicSetupDocuments, civicSetupResources, storedCivicSetupPolicy } = await import(
    '../src/governance/civic-setup.js'
  );
  const { CIVIC_LIMITS, getCivicPolicy } = await import('../src/governance/civic-policy.js');
  const { governanceCommands, handleGovernanceComponent } = await import('../src/governance/commands.js');
  const db = await import('../src/governance/db.js');
  const OWNER = '123456789012345680', BOT = '123456789012345681', OBSERVER = '123456789012345682';
  const all = { version: 1, voteMode: 'all', observerRoleId: null, ...CIVIC_LIMITS };
  const observer = { ...all, voteMode: 'observer', observerRoleId: OBSERVER };
  const original = loadBootstrapDocuments({ serverName: 'Setup' });
  for (const selected of [all, observer]) {
    const docs = civicSetupDocuments(original, selected);
    assert.equal(docs.constitution, original.constitution);
    assert(docs.policy.investigation.tools.parliament.includes('read_governance_history'));
    assert(!original.policy.investigation.tools.parliament.includes('read_governance_history'));
    for (const tools of Object.values(docs.policy.investigation.tools)) {
      assert.equal(tools.includes('read_precedent'), tools.includes('read_governance_history'));
    }
    assert.equal(original.laws[0].provisions.articles.some((article) => article.code === 'A6'), false);
    assert.equal(docs.laws[0].provisions.articles.some((article) => article.code === 'A6'), true);
    assert.deepEqual(
      getCivicPolicy({
        rules: (await import('../src/governance/rules.js'))
          .compileConstitution({ content: docs.constitution, laws: docs.laws }).rules,
      }),
      selected,
    );
  }
  const setup = governanceCommands.find((entry) => entry.data.name === 'governance');
  assert.ok(setup);
  assert.deepEqual(setup.data.toJSON().options.map((option) => option.name), ['vote_mode', 'observer_role']);
  assert.ok(setup.data.toJSON().options.every((option) => !option.required));

  function makeGuild(id) {
    const channels = new Collection();
    const roles = new Collection();
    let next = 1;
    const bot = {
      id: BOT,
      permissions: { has: () => true },
      roles: {
        cache: new Collection(),
        add: async (role) => {
          bot.roles.cache.set(role.id, role);
        },
      },
    };
    const observerRole = { id: OBSERVER, name: 'Observer', managed: false, permissions: { has: () => false } };
    roles.set(OBSERVER, observerRole);
    function overwrites(initial = []) {
      const cache = new Collection();
      const save = (entry) =>
        cache.set(entry.id, {
          id: entry.id,
          type: entry.type,
          allow: new PermissionsBitField(entry.allow ?? []),
          deny: new PermissionsBitField(entry.deny ?? []),
        });
      initial.forEach(save);
      return {
        cache,
        edit: async (roleId, state) => {
          const allow = Object.entries(state).filter(([, enabled]) => enabled).map(([key]) =>
            PermissionFlagsBits[key]
          );
          const deny = Object.entries(state).filter(([, enabled]) => !enabled).map(([key]) =>
            PermissionFlagsBits[key]
          );
          save({ id: roleId, allow, deny });
        },
        set: async (entries) => {
          cache.clear();
          entries.forEach(save);
        },
      };
    }
    function makeThread(name, parentId) {
      const thread = {
        id: `${id}-thread-${next++}`,
        name,
        guildId: id,
        parentId,
        archived: false,
        isThread: () => true,
        send: async (payload) => ({
          id: `${id}-post-${next++}`,
          content: payload.content ?? '',
          author: { id: BOT },
        }),
        setName: async (value) => {
          thread.name = value;
        },
        setArchived: async (value) => {
          thread.archived = value;
        },
      };
      channels.set(thread.id, thread);
      return thread;
    }
    function makeChannel(input) {
      const channel = {
        id: `${id}-channel-${next++}`,
        guildId: id,
        name: input.name,
        type: input.type,
        parentId: input.parent ?? null,
        position: next,
        topic: input.topic ?? null,
        client: { user: { id: BOT } },
        availableTags: (input.availableTags ?? []).map((tag, i) => ({ id: `tag-${i}`, ...tag })),
        permissionOverwrites: overwrites(input.permissionOverwrites ?? []),
        isTextBased: () => input.type === ChannelType.GuildText,
        isThread: () => false,
        setName: async (value) => {
          channel.name = value;
        },
        setTopic: async (value) => {
          channel.topic = value;
        },
        setPosition: async (value) => {
          channel.position = value;
        },
        setAvailableTags: async (value) => {
          channel.availableTags = value;
        },
      };
      const messages = new Collection();
      channel.messages = { fetch: async (arg) => {
        const messageId = typeof arg === 'string' ? arg : arg.message;
        if (!messageId) return messages;
        if (!messages.has(messageId)) throw Object.assign(new Error('Unknown Message'), { code: 10008 });
        return messages.get(messageId);
      } };
      channel.send = async (payload) => {
        const message = {
          id: `${id}-message-${next++}`,
          content: payload.content ?? '',
          components: payload.components ?? [],
          author: { id: BOT, bot: true },
          channelId: channel.id,
          guildId: id,
          edit: async (update) => {
            if (update.content !== undefined) message.content = update.content;
            if (update.components !== undefined) message.components = update.components;
            return message;
          },
          delete: async () => {
            messages.delete(message.id);
          },
          startThread: async ({ name }) => {
            message.thread = makeThread(name, channel.id);
            return message.thread;
          },
        };
        messages.set(message.id, message);
        return message;
      };
      channel.threads = {
        fetchActive: async () => ({ threads: channels.filter(t => t.parentId === channel.id && t.isThread()) }),
        create: async ({ name, message }) => {
          const t = makeThread(name, channel.id);
          const starter = { ...message, id: t.id, author: { id: BOT }, edit: async data => Object.assign(starter,data) };
          Object.assign(t, { ownerId: BOT, fetchStarterMessage: async () => starter, pin: async () => { t.pinned = true; },
            flags: { has: () => t.pinned } });
          return t;
        }
      };
      channels.set(channel.id, channel);
      return channel;
    }
    const guild = {
      id,
      name: `Setup ${id}`,
      ownerId: OWNER,
      memberCount: 2,
      client: { user: { id: BOT } },
      members: {
        me: bot,
        fetchMe: async () => bot,
        fetch: async (memberId) =>
          memberId
            ? memberId === BOT ? bot : { id: OWNER, user: { id: OWNER } }
            : new Collection([[BOT, bot], [OWNER, { id: OWNER, user: { id: OWNER } }]]),
      },
      roles: {
        everyone: { id },
        cache: roles,
        fetch: async (roleId) => roles.get(roleId) ?? null,
        create: async ({ name }) => {
          const role = {
            id: `${id}-role-${next++}`,
            name,
            managed: false,
            permissions: { has: () => false },
          };
          roles.set(role.id, role);
          return role;
        },
      },
      channels: {
        cache: channels,
        fetch: async (channelId) => channelId ? channels.get(channelId) ?? null : channels,
        create: async (input) => makeChannel(input),
      },
    };
    return { guild, observerRole, channels };
  }
  async function open(guild, mode, role) {
    let response;
    await setup.execute({
      commandName: 'governance',
      guildId: guild.id,
      guild,
      member: { id: OWNER, guild },
      user: { id: OWNER, bot: false, system: false },
      options: { getString: () => mode, getRole: () => role },
      reply: async (payload) => {
        response = payload;
      },
      deferReply: async () => {},
      editReply: async (payload) => {
        response = payload;
      },
    });
    return response;
  }
  async function confirm(guild, customId, userId = OWNER) {
    let response = null;
    await handleGovernanceComponent({
      customId,
      guildId: guild.id,
      guild,
      member: { id: userId, guild },
      user: { id: userId, bot: false, system: false },
      isButton: () => true,
      deferUpdate: async () => {},
      editReply: async (payload) => {
        response = payload;
      },
      reply: async (payload) => {
        response = payload;
      },
      update: async (payload) => {
        response = payload;
      },
    });
    return response;
  }
  const observerFixture = makeGuild('123456789012345679');
  const { guild } = observerFixture;
  assert.match((await open(guild, null, null)).content, /vote_mode:observer/);
  assert.equal(db.getGovernanceGuild(guild.id), null);
  assert.match((await open(guild, 'observer', null)).content, /実行できません/);
  assert.match((await open(guild, 'all', observerFixture.observerRole)).content, /実行できません/);
  const manifest = join(directory, 'reserved.json');
  const { validObserverRole } = await import('../src/governance/civic-observer.js');
  const originalManifest = process.env.GOVERNANCE_CIVIC_ROLE_MANIFEST;
  writeFileSync(
    manifest,
    JSON.stringify({
      version: 1,
      guilds: { [guild.id]: [{ kind: 'attachments', profile: { roleId: OBSERVER } }] },
    }),
  );
  process.env.GOVERNANCE_CIVIC_ROLE_MANIFEST = manifest;
  assert.equal(
    await validObserverRole(guild, OBSERVER),
    false,
    'initial observer must be separate from all restriction roles',
  );
  if (originalManifest === undefined) delete process.env.GOVERNANCE_CIVIC_ROLE_MANIFEST;
  else process.env.GOVERNANCE_CIVIC_ROLE_MANIFEST = originalManifest;
  const receipts = db.governanceDatabase;
  receipts.prepare("INSERT INTO civic_role_receipts VALUES(?,?,?,'adding','{}','{}',?)").run(
    guild.id,
    BOT,
    OBSERVER,
    Date.now(),
  );
  assert.equal(await validObserverRole(guild, OBSERVER), false, 'unresolved prior grant also prevents role reuse');
  receipts.prepare('DELETE FROM civic_role_receipts WHERE guild_id=?').run(guild.id);
  assert.equal(await validObserverRole(guild, OBSERVER), true);
  const preview = await open(guild, 'observer', observerFixture.observerRole);
  assert.match(preview.content, /専用observer/);
  assert.equal(preview.files.length, 2);
  const button = preview.components[0].components[0].data.custom_id;
  const session = db.getGovernanceSetupSession(button.split(':')[2]);
  assert.deepEqual(storedCivicSetupPolicy(session.resources), observer);
  assert.equal(db.getGovernanceGuild(guild.id), null);
  const wrongUser = await confirm(guild, button, BOT);
  assert.match(wrongUser.content, /実行できません/);
  assert.equal(db.getGovernanceSetupSession(session.id).status, 'preview');
  const anotherGuild = makeGuild('123456789012345691').guild;
  assert.match((await confirm(anotherGuild, button)).content, /この導入確認は使用できません/);
  assert.equal(db.getGovernanceSetupSession(session.id).status, 'preview');
  observerFixture.observerRole.managed = true;
  assert.match((await confirm(guild, button)).content, /observer専用ロール/);
  assert.equal(db.getGovernanceSetupSession(session.id).status, 'preview');
  observerFixture.observerRole.managed = false;
  db.updateGovernanceSetupSession(session.id, { resources: { ...session.resources, appealRoleId: OBSERVER } });
  assert.match((await confirm(guild, button)).content, /observer専用のロール/);
  db.updateGovernanceSetupSession(session.id, { resources: session.resources });
  clock += 16 * 60_000;
  assert.match((await confirm(guild, button)).content, /期限切れ/);
  assert.equal(db.getGovernanceGuild(guild.id), null);
  const fresh = await open(guild, 'observer', observerFixture.observerRole);
  const freshId = fresh.components[0].components[0].data.custom_id.split(':')[2];
  const partialCategory = await guild.channels.create({
    name: '途中まで作成された統治',
    type: ChannelType.GuildCategory,
  });
  db.updateGovernanceSetupSession(freshId, {
    status: 'failed',
    resources: {
      ...db.getGovernanceSetupSession(freshId).resources,
      categoryId: partialCategory.id,
    },
  });
  assert.match((await open(guild, 'all', null)).content, /同じ方式を選んで導入を再開/);
  const resumed = await open(guild, 'observer', observerFixture.observerRole);
  assert.match(resumed.content, /続きから再開/);
  assert.equal(resumed.components[0].components[0].data.custom_id.split(':')[2], freshId);
  const final = await confirm(guild, resumed.components[0].components[0].data.custom_id);
  assert.match(typeof final === 'string' ? final : final.content, /記録のみの状態で導入しました/);
  assert.equal(db.getGovernanceGuild(guild.id).enforcement_mode, 'shadow');
  assert.equal(db.getGovernanceGuild(guild.id).appeal_role_id, '', 'no global denial role for an appeal');
  assert(![...guild.roles.cache.values()].some((role) => role.name === '上訴中'));
  assert.equal(
    db.getGovernanceGuild(guild.id).court_chat_channel_id,
    db.getGovernanceGuild(guild.id).court_forum_id,
  );
  assert.deepEqual(getCivicPolicy(db.getActiveConstitution(guild.id)), observer);
  const installed=db.getGovernanceGuild(guild.id);
  const desks = [...guild.channels.cache.values()].filter(t=>t.parentId === installed.court_forum_id && t.name === '申立て');
  assert.equal(desks.length,1);
  assert.equal(desks[0].pinned,true);
  assert.equal((await desks[0].fetchStarterMessage()).components[0].toJSON().components[0].custom_id,'gov:challenge');
  const records=observerFixture.channels.get(installed.records_channel_id);
  const voting=observerFixture.channels.get(installed.procedure_channel_id);
  assert.equal(records.name,'記録');
  assert.equal(voting.name,'投票');
  assert.notEqual(records.id,voting.id);
  const hub=await records.messages.fetch(installed.procedure_message_id);
  assert.match(hub.content,/法案/);
  assert(hub.content.includes('<#'+voting.id+'>'));
  assert.equal((await voting.messages.fetch({limit:100})).size,0);
  const buttons=hub.components.flatMap(row=>row.toJSON().components);
  for(const label of ['法案・審議','投票','国会記録','運営変更','自分の事件'])assert(buttons.some(b=>b.label===label),label);
  const { ensureGovernanceUx } = await import('../src/governance/ux.js');
  const { createGovernanceSurfaces, ensureGovernanceEnforcementThread } = await import('../src/governance/discord.js');
  const restart = () => ensureGovernanceUx(guild, db.getGovernanceGuild(guild.id));
  const originalCount = guild.channels.cache.size;
  const saved = db.getGovernanceSetupSession(freshId).resources;
  const resumedSurfaces = await createGovernanceSurfaces(guild, { resources: saved });
  assert.equal(resumedSurfaces.recordsChannelId, records.id);
  assert.equal(resumedSurfaces.procedureChannelId, voting.id);
  assert.equal((await restart()).procedureMessage.id, hub.id);
  db.updateGovernanceGuild(guild.id, { procedure_message_id: '' });
  assert.equal((await restart()).procedureMessage.id, hub.id, 'recover guide after send before persistence');
  for (const threadId of [installed.operations_thread_id, installed.parliament_thread_id]) {
    assert.equal(guild.channels.cache.get(threadId).parentId, records.id);
  }
  const originalFetch = records.messages.fetch;
  for (const code of [50001, 50013, 'ETIMEDOUT']) {
    records.messages.fetch = async () => { throw Object.assign(new Error('fetch failed'), { code }); };
    await assert.rejects(restart(), /fetch failed/);
    records.messages.fetch = async arg => arg.message ? originalFetch('deleted') : Promise.reject(new Error('history failed'));
    await assert.rejects(restart(), /history failed/);
  }
  records.messages.fetch = originalFetch;
  for (const channel of [records, voting]) {
    const getChannel = guild.channels.fetch;
    for (const failure of [null, new Error('no access')]) {
      guild.channels.fetch = async (id, options) => {
        if (id !== channel.id) return getChannel(id, options);
        assert.equal(options.force, true);
        if (failure) throw failure;
        return null;
      };
      await assert.rejects(restart());
      await assert.rejects(createGovernanceSurfaces(guild, { resources: saved }));
    }
    guild.channels.fetch = getChannel;
    for (const [key, value] of [['name', '別用途'], ['guildId', anotherGuild.id], ['parentId', 'other'], ['type', ChannelType.GuildForum]]) {
      const old = channel[key];
      channel[key] = value;
      await assert.rejects(restart(), /チャンネルの設定/);
      assert.equal(channel[key], value);
      channel[key] = old;
    }
    const everyone = channel.permissionOverwrites.cache.get(guild.id);
    everyone.allow.remove(PermissionFlagsBits.ViewChannel);
    everyone.deny.add(PermissionFlagsBits.ViewChannel);
    await assert.rejects(restart(), /権限/);
    assert(everyone.deny.has(PermissionFlagsBits.ViewChannel));
    everyone.deny.remove(PermissionFlagsBits.ViewChannel);
    everyone.allow.add(PermissionFlagsBits.ViewChannel);
  }
  await assert.rejects(ensureGovernanceUx(guild, { ...installed, records_channel_id: voting.id }));
  await assert.rejects(ensureGovernanceUx(guild, { ...installed, records_channel_id: voting.id, procedure_channel_id: records.id }));
  const misplaced = guild.channels.cache.get(installed.operations_thread_id);
  misplaced.parentId = voting.id;
  await assert.rejects(restart(), /記録スレッド/);
  misplaced.parentId = records.id;
  await assert.rejects(ensureGovernanceUx(guild, { ...installed, operations_thread_id: installed.parliament_thread_id }), /記録スレッド/);
  assert.equal(guild.channels.cache.get(installed.parliament_thread_id).name, '国会記録');
  assert.equal(guild.channels.cache.size, originalCount);
  assert.equal((await records.messages.fetch({ limit: 50 })).size, 1);
  await hub.delete();
  const repaired = await restart();
  assert.notEqual(repaired.procedureMessage.id, hub.id);
  assert.equal((await restart()).procedureMessage.id, repaired.procedureMessage.id);
  assert.equal((await records.messages.fetch({ limit: 50 })).size, 1);
  assert.equal((await voting.messages.fetch({ limit: 50 })).size, 0);
  assert.equal((await ensureGovernanceEnforcementThread(guild, repaired.governance)).parentId, records.id);
  const forum = observerFixture.channels.get(db.getGovernanceGuild(guild.id).parliament_forum_id);
  const memberPermissions = forum.permissionOverwrites.cache.get(guild.id);
  assert(memberPermissions.deny.has(PermissionFlagsBits.SendMessages), 'only the bot opens topics');
  assert(
    memberPermissions.allow.has(PermissionFlagsBits.SendMessagesInThreads),
    'members can reply in parliament',
  );
  assert(memberPermissions.deny.has(PermissionFlagsBits.CreatePublicThreads));
  assert.equal(
    db.getActiveConstitution(guild.id).content,
    loadBootstrapDocuments({ serverName: guild.name }).constitution,
  );
  const allFixture = makeGuild('123456789012345690');
  const allPreview = await open(allFixture.guild, 'all', null);
  assert.match(allPreview.content, /従来の全体投票/);
  const allId = allPreview.components[0].components[0].data.custom_id.split(':')[2];
  const allSession = db.getGovernanceSetupSession(allId);
  db.updateGovernanceSetupSession(allId, { resources: civicSetupResources(allSession.resources, observer) });
  assert.match(
    (await confirm(allFixture.guild, allPreview.components[0].components[0].data.custom_id)).content,
    /確認後に初期憲法・法律が変更されました/,
  );
  assert.equal(db.getGovernanceGuild(allFixture.guild.id), null);
  const validAllPreview = await open(allFixture.guild, 'all', null);
  const allFinal = await confirm(allFixture.guild, validAllPreview.components[0].components[0].data.custom_id);
  assert.match(typeof allFinal === 'string' ? allFinal : allFinal.content, /記録のみの状態で導入しました/);
  assert.deepEqual(getCivicPolicy(db.getActiveConstitution(allFixture.guild.id)), all);
  assert.match((await open(allFixture.guild, null, null)).content, /Bot技術運用/);
  assert.match(
    (await open(allFixture.guild, 'observer', observerFixture.observerRole)).content,
    /governance-civic/,
  );
  console.log(
    'check-civic-setup: first choice, bound preview, expiry, role recheck, observer and all bootstrap passed',
  );
} finally {
  Date.now = originalNow;
  rmSync(directory, { recursive: true, force: true });
}
