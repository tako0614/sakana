import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'sakana-civic-'));
process.env.DATABASE_PATH = process.env.CIVIC_TEST_MEMORY === '1' ? ':memory:' : join(directory, 'main.sqlite');
process.env.ARCHIVE_DB_PATH = join(directory, 'archive.sqlite');

try {
  const { db } = await import('../src/db.js');
  await import('../src/governance/db.js');
  const { canonicalJson, sha256 } = await import('../src/governance/policy.js');
  const { PermissionFlagsBits } = await import('discord.js');
  const ballot = await import('../src/governance/civic-ballots.js');
  const discord = await import('../src/governance/civic-ballot-discord.js');
  const { AKAGUMI_ADMIN_CATEGORY_ID, AKAGUMI_OBSERVER_ROLE_ID, AKAGUMI_STUDIO_GUILD_ID } =
    await import('../src/governance/civic-role-manifest.js');
  const now = Date.now();
  const roleId = '12345678901234567';
  const policy = {
    version: 1,
    voteMode: 'observer',
    observerRoleId: roleId,
    recentDays: 7,
    discussionHours: 24,
    reviewHours: 48,
    proposalsPerDay: 3,
    ballotHours: 12,
    maxBallots: 5,
    hourJst: 9,
  };
  const snapshot = {
    constitutionId: 1,
    constitutionHash: 'constitution-hash',
    policy: {},
    rulesHash: 'rules-hash',
    rules: {
      $schema: 'sakana.legal-system/v2',
      parliament: { civic: policy },
      workflows: {
        law: {
          states: {
            voting: { handler: 'public_vote' },
            enacting: { handler: 'law_enactment' },
          },
        },
      },
    },
  };
  const legalHash = sha256(canonicalJson({ guildId: 'g', ...snapshot }));
  db.prepare(
    `INSERT INTO governance_legal_snapshots(hash,guild_id,constitution_id,content_json,created_at) VALUES(?,?,?,?,?)`,
  )
    .run(legalHash, 'g', 1, canonicalJson(snapshot), now);
  db.prepare(
    `INSERT INTO governance_constitutions(id,guild_id,version,content,policy_json,content_hash,policy_hash,status,enacted_by,enacted_at,rules_json,rules_hash) VALUES(1,'g',1,'constitution','{"schemaVersion":3}','constitution-hash','policy-hash','active','fixture',?,'{"$schema":"sakana.governance-rules/v1"}','rules-hash')`,
  ).run(now);
  db.prepare(`INSERT INTO governance_guilds(
    guild_id,trusted_role_id,appeal_role_id,parliament_forum_id,court_forum_id,court_chat_channel_id,
    procedure_channel_id,active_constitution_id,created_at,updated_at
  ) VALUES('g','trusted','appeal','parliament','court','chat','procedure',1,?,?)`)
    .run(now, now);

  const member = (id, roles = [], bot = false) => ({
    id,
    user: { id, bot, system: false },
    roles: { cache: new Map(roles.map((role) => [role, {}])) },
  });
  const members = new Map([
    ['u1', member('u1', [roleId])],
    ['u2', member('u2')],
    ['bot', member('bot', [roleId], true)],
    ['app', member('app', [], true)],
  ]);
  const messages = new Map();
  let messageSequence = 1;
  let changeProcedureOnFreshFetch = false;
  let visible = true;
  let historyVisible = true;
  const normalizeComponents = (rows) =>
    rows.map((row) => ({
      components: row.components.map((button) => ({
        customId: button.data.custom_id,
        disabled: button.data.disabled,
      })),
    }));
  const channel = {
    id: 'procedure',
    permissionsFor: () => ({
      has: (permission) =>
        visible &&
        (permission !== PermissionFlagsBits.ReadMessageHistory ||
          historyVisible),
    }),
    messages: {
      fetch: async (input) => {
        if (input?.message) {
          assert.equal(input.force, true);
          assert.equal(input.cache, false);
          if (changeProcedureOnFreshFetch) {
            changeProcedureOnFreshFetch = false;
            db.prepare(`UPDATE governance_guilds SET procedure_channel_id='moved' WHERE guild_id='g'`).run();
          }
          return messages.get(input.message) ?? null;
        }
        return messages;
      },
    },
    send: async (payload) => {
      const message = {
        id: String(messageSequence++),
        content: payload.content,
        author: { id: 'app' },
        attachments: new Map(
          payload.files.map((file, index) => [String(index), {
            name: file.name,
            size: file.attachment.byteLength,
            description: file.description,
          }]),
        ),
        components: normalizeComponents(payload.components),
        payload,
        edit: async (update) => {
          if (update.content !== undefined) message.content = update.content;
          if (update.components !== undefined) {
            message.components = normalizeComponents(update.components);
          }
          message.payload = { ...message.payload, ...update };
          return message;
        },
      };
      messages.set(message.id, message);
      return message;
    },
  };
  const guild = {
    id: 'g',
    client: { user: { id: 'app' } },
    memberCount: 4,
    roles: {
      everyone: { id: 'g' },
      fetch: async (id, options) => {
        assert.equal(options?.force, true);
        assert.equal(options?.cache, true);
        return id === roleId ? { id } : null;
      },
    },
    members: {
      me: members.get('app'),
      fetch: async (input) => {
        if (!input) return members;
        assert.equal(input.force, true);
        assert.equal(input.cache, false);
        return members.get(input.user) ?? null;
      },
    },
    channels: { fetch: async (id) => id === 'procedure' ? channel : null },
  };
  const privateRole = { id: AKAGUMI_OBSERVER_ROLE_ID };
  const privateVoter = {
    id: 'private-voter',
    user: { id: 'private-voter', bot: false, system: false },
    pending: false,
    roles: { cache: new Map([[privateRole.id, privateRole]]) },
  };
  const privateMembers = new Map([[privateVoter.id, privateVoter]]);
  const privateGuild = {
    ...guild,
    id: AKAGUMI_STUDIO_GUILD_ID,
    memberCount: 1,
    roles: {
      ...guild.roles,
      everyone: { id: AKAGUMI_STUDIO_GUILD_ID },
      cache: new Map([[privateRole.id, privateRole]]),
      fetch: async (id) => id === privateRole.id ? privateRole : null,
    },
    members: { ...guild.members, fetch: async (input) => input?.user ? privateMembers.get(input.user) : privateMembers },
  };
  const privateChannel = {
    ...channel,
    id: 'private-procedure',
    guildId: AKAGUMI_STUDIO_GUILD_ID,
    parentId: AKAGUMI_ADMIN_CATEGORY_ID,
    permissionsFor: (subject) => ({
      has: (permission) => subject !== privateGuild.roles.everyone &&
        (subject === privateRole || subject === privateGuild.members.me ||
          subject.roles?.cache?.has?.(privateRole.id)) &&
        [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory,
          PermissionFlagsBits.SendMessages, PermissionFlagsBits.AttachFiles].includes(permission),
    }),
  };
  assert.equal(
    discord.civicObserverBallotAccess(privateGuild, privateChannel, AKAGUMI_OBSERVER_ROLE_ID),
    true,
    'the configured Observer can use the private procedure channel while @everyone cannot read it',
  );
  assert.deepEqual(
    await discord.roster(privateGuild, { ...policy, observerRoleId: AKAGUMI_OBSERVER_ROLE_ID }, privateChannel),
    ['private-voter'],
    'private ballots still freeze only readable, active Observer members',
  );
  assert.equal(
    discord.civicObserverBallotAccess(privateGuild, privateChannel, roleId),
    false,
    'private ballot access is limited to the configured Observer role',
  );
  assert.equal(
    discord.civicObserverBallotAccess({ ...privateGuild, id: 'other-guild' }, privateChannel, AKAGUMI_OBSERVER_ROLE_ID),
    false,
    'private ballot access does not extend to another guild',
  );
  assert.equal(
    discord.civicObserverBallotAccess(privateGuild, { ...privateChannel, parentId: 'other-category' }, AKAGUMI_OBSERVER_ROLE_ID),
    false,
    'private ballot access does not extend outside the configured category',
  );
  const publiclyVisiblePrivateChannel = {
    ...privateChannel,
    permissionsFor: (subject) => ({
      has: (permission) => (subject === privateGuild.roles.everyone || subject === privateRole ||
        subject === privateGuild.members.me) &&
        [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory,
          PermissionFlagsBits.SendMessages, PermissionFlagsBits.AttachFiles].includes(permission),
    }),
  };
  assert.equal(
    discord.civicObserverBallotAccess(privateGuild, publiclyVisiblePrivateChannel, AKAGUMI_OBSERVER_ROLE_ID),
    false,
    'the configured guild never falls back to a public ballot when @everyone can read',
  );
  function proposal(title) {
    const body = {
      title,
      summary: '要旨',
      text: '条文',
      provisions: { articles: [{ text: '第一条' }] },
    };
    const id = Number(
      db.prepare(`INSERT INTO governance_proposals(
      guild_id,kind,source,title,summary,body_json,status,constitution_id,forum_thread_id,created_at,updated_at
    ) VALUES('g','law','fixture',?,?,?,'voting',1,'forum',?,?)`)
        .run(title, '要旨', JSON.stringify(body), now, now).lastInsertRowid,
    );
    db.prepare(`INSERT INTO governance_workflow_instances(
      guild_id,constitution_id,workflow_key,subject_type,subject_id,current_state,
      state_entered_at,context_json,created_at,updated_at,legal_snapshot_hash
    ) VALUES('g',1,'law','proposal',?,'voting',?,'{}',?,?,?)`)
      .run(String(id), now, now, now, legalHash);
    return {
      id,
      guild_id: 'g',
      kind: 'law',
      title,
      summary: '要旨',
      revision: 1,
      body,
      forum_thread_id: 'forum',
    };
  }
  const args = (item) => ({
    guild,
    proposal: item,
    policy,
    legalHash,
    targetHash: sha256(canonicalJson(item.body)),
    now,
  });
  const enactArgs = (item, at) => ({
    guildId: 'g',
    proposalId: item.id,
    legalHash,
    targetHash: args(item).targetHash,
    policy,
    now: at,
  });
  const enacting = (item) => {
    db.prepare(
      `UPDATE governance_workflow_instances SET current_state='enacting' WHERE subject_type='proposal' AND subject_id=?`,
    ).run(String(item.id));
    db.prepare(`UPDATE governance_proposals SET status='enacting' WHERE id=?`)
      .run(item.id);
  };
  const cast = (
    state,
    userId,
    choice,
    operationId,
    at = Math.max(now + 1, state.openedAt + 1),
    epoch = 1,
    messageId = String(messageSequence - 1),
  ) =>
    ballot.castCivicVote({
      ballotId: state.ballotId,
      epoch,
      guildId: 'g',
      channelId: 'procedure',
      messageId,
      userId,
      choice,
      operationId,
      now: at,
    });

  const first = proposal('票の変更');
  let state = await discord.advanceCivicBallot(args(first));
  assert.equal(state.status, 'waiting');
  assert.ok(state.openedAt >= now);
  assert.ok(state.deadline - state.openedAt >= 12 * 3_600_000);
  assert.match(messages.get('1').content, /締切: <t:/);
  assert.deepEqual(ballot.civicElectorIds(state.ballotId), ['u1']);
  assert.equal(messages.get('1').payload.files.length, 1);
  assert.equal(
    (await discord.advanceCivicBallot({ ...args(first), now: now + 100 }))
      .ballotId,
    state.ballotId,
  );
  assert.equal(messages.size, 1);
  assert.throws(() => cast(state, 'u2', 'no', '100000000000000001'), /名簿/);
  members.get('u2').roles.cache.set(roleId, {});
  assert.throws(() => cast(state, 'u2', 'no', '100000000000000001'), /名簿/);
  members.get('u2').roles.cache.delete(roleId);
  assert.equal(cast(state, 'u1', 'no', '100000000000000002'), 'accepted');
  assert.equal(cast(state, 'u1', 'no', '100000000000000002'), 'duplicate');
  assert.equal(cast(state, 'u1', 'yes', '100000000000000003'), 'accepted');
  assert.equal(cast(state, 'u1', 'no', '100000000000000001'), 'stale');
  assert.equal(ballot.civicTally(state.ballotId).result, 'approved');
  assert.equal(
    (await discord.advanceCivicBallot({
      ...args(first),
      now: state.deadline - 1,
    })).status,
    'waiting',
  );
  assert.equal(
    cast(state, 'u1', 'abstain', '100000000000000004', state.deadline - 1),
    'accepted',
  );
  assert.throws(
    () => cast(state, 'u1', 'yes', '100000000000000005', state.deadline),
    /受付中/,
  );
  assert.equal(
    (await discord.advanceCivicBallot({ ...args(first), now: state.deadline }))
      .summary.result,
    'no_veto',
  );
  enacting(first);
  assert.equal(
    ballot.assertCivicBallotEnactable(enactArgs(first, state.deadline)).result,
    'no_veto',
  );
  assert.throws(
    () =>
      ballot.assertCivicBallotEnactable({
        ...enactArgs(first, state.deadline),
        policy: { ...policy, ballotHours: 13 },
      }),
    /設定/,
  );
  db.prepare(`UPDATE governance_civic_ballots SET policy_json=? WHERE id=?`)
    .run('{}', state.ballotId);
  assert.throws(
    () => ballot.assertCivicBallotEnactable(enactArgs(first, state.deadline)),
    /設定/,
  );
  db.prepare(`UPDATE governance_civic_ballots SET policy_json=? WHERE id=?`)
    .run(canonicalJson(policy), state.ballotId);
  db.prepare(
    `UPDATE governance_legal_snapshots SET content_json=? WHERE hash=?`,
  ).run('{}', legalHash);
  assert.throws(
    () => ballot.assertCivicBallotEnactable(enactArgs(first, state.deadline)),
    /固定記録|hash/,
  );
  db.prepare(
    `UPDATE governance_legal_snapshots SET content_json=? WHERE hash=?`,
  ).run(canonicalJson(snapshot), legalHash);
  db.prepare(`UPDATE governance_proposals SET status='voting' WHERE id=?`).run(
    first.id,
  );
  assert.throws(
    () => ballot.assertCivicBallotEnactable(enactArgs(first, state.deadline)),
    /版|段階/,
  );
  db.prepare(`UPDATE governance_proposals SET status='enacting' WHERE id=?`)
    .run(first.id);

  const empty = proposal('無投票');
  state = await discord.advanceCivicBallot(args(empty));
  assert.equal(
    (await discord.advanceCivicBallot({ ...args(empty), now: state.deadline }))
      .summary.result,
    'no_veto',
  );

  const veto = proposal('拒否');
  state = await discord.advanceCivicBallot(args(veto));
  cast(state, 'u1', 'no', '100000000000000010');
  const vetoCard = messages.get(String(messageSequence - 1));
  const editVeto = vetoCard.edit;
  vetoCard.edit = async () => {
    throw new Error('Discord unavailable');
  };
  assert.equal(
    (await discord.advanceCivicBallot({ ...args(veto), now: state.deadline }))
      .status,
    'waiting',
  );
  vetoCard.edit = editVeto;
  messages.delete(vetoCard.id);
  assert.equal(
    (await discord.advanceCivicBallot({
      ...args(veto),
      now: state.deadline + 1,
    })).status,
    'rejected',
  );
  const restoredResult = ballot.civicResultMessage(state.ballotId);
  assert.notEqual(restoredResult, vetoCard.id);
  assert.match(messages.get(restoredResult).content, /締切結果: 拒否/);
  assert.equal(messages.get(restoredResult).components.length, 0);
  const countBeforeRetry = messages.size;
  assert.equal((await discord.advanceCivicBallot({ ...args(veto), now: state.deadline + 2 })).status, 'rejected');
  assert.equal(messages.size, countBeforeRetry);
  assert.equal(ballot.getCivicBallot(state.ballotId).message_id, vetoCard.id);
  enacting(veto);
  assert.throws(
    () => ballot.assertCivicBallotEnactable(enactArgs(veto, state.deadline + 1)),
    /拒否/,
  );

  const recovery = proposal('復旧');
  state = await discord.advanceCivicBallot(args(recovery));
  const oldMessage = String(messageSequence - 1);
  cast(state, 'u1', 'yes', '100000000000000020');
  visible = false;
  assert.equal(
    (await discord.advanceCivicBallot({ ...args(recovery), now: now + 100 }))
      .status,
    'waiting',
  );
  assert.equal(ballot.getCivicBallot(state.ballotId).status, 'blocked');
  visible = true;
  const recovered = await discord.advanceCivicBallot({
    ...args(recovery),
    now: now + 200,
  });
  assert.ok(recovered.deadline - recovered.openedAt >= 12 * 3_600_000);
  assert.equal(ballot.civicTally(state.ballotId).yes, 1);
  assert.throws(
    () => cast(state, 'u1', 'no', '100000000000000021', now + 300, 1, oldMessage),
    /受付中/,
  );
  const originalFetch = guild.members.fetch;
  guild.members.fetch = async (id) =>
    id === undefined ? Promise.reject(new Error('Discord read failed')) : originalFetch(id);
  assert.equal(
    (await discord.advanceCivicBallot({ ...args(recovery), now: now + 300 }))
      .status,
    'waiting',
  );
  assert.equal(ballot.getCivicBallot(state.ballotId).status, 'blocked');
  guild.members.fetch = originalFetch;
  await discord.advanceCivicBallot({ ...args(recovery), now: now + 400 });
  assert.equal(ballot.civicTally(state.ballotId).yes, 1);

  historyVisible = false;
  assert.equal(
    (await discord.advanceCivicBallot({ ...args(recovery), now: now + 500 }))
      .status,
    'waiting',
  );
  assert.equal(ballot.getCivicBallot(state.ballotId).status, 'blocked');
  historyVisible = true;
  await discord.advanceCivicBallot({ ...args(recovery), now: now + 600 });

  const currentCard = messages.get(String(messageSequence - 1));
  const storedAttachments = currentCard.attachments;
  currentCard.attachments = new Map();
  assert.equal(
    (await discord.advanceCivicBallot({ ...args(recovery), now: now + 700 }))
      .status,
    'waiting',
  );
  assert.equal(ballot.getCivicBallot(state.ballotId).status, 'blocked');
  currentCard.attachments = storedAttachments;
  await discord.advanceCivicBallot({ ...args(recovery), now: now + 800 });
  assert.equal(ballot.civicTally(state.ballotId).yes, 1);

  const caseId = Number(
    db.prepare(
      `INSERT INTO governance_cases(guild_id,kind,reporter_id,summary,status,created_at,updated_at) VALUES('g','criminal','fixture','legacy case','final',?,?)`,
    ).run(now, now).lastInsertRowid,
  );
  db.prepare(
    `INSERT INTO governance_detentions(case_id,guild_id,user_id,reason,duration_seconds,started_at,ends_at,status,created_at) VALUES(?,'g','u1','legacy',3600,? ,?,'active',?)`,
  ).run(caseId, now, now + 3_600_000, now);
  const current = ballot.getCivicBallot(state.ballotId);
  assert.throws(
    () =>
      cast(
        state,
        'u1',
        'no',
        '100000000000000025',
        now + 900,
        current.epoch,
        current.message_id,
      ),
    /投票権/,
  );
  assert.equal(
    (await discord.advanceCivicBallot({ ...args(recovery), now: now + 900 }))
      .status,
    'waiting',
  );
  assert.equal(ballot.getCivicBallot(state.ballotId).status, 'blocked');
  db.prepare(
    `UPDATE governance_detentions SET status='released' WHERE case_id=?`,
  ).run(caseId);
  await discord.advanceCivicBallot({ ...args(recovery), now: now + 1000 });
  assert.equal(ballot.civicTally(state.ballotId).yes, 1);
  const observer = members.get('u1');
  members.delete('u1');
  guild.memberCount = 3;
  assert.equal(
    (await discord.advanceCivicBallot({ ...args(recovery), now: now + 1100 }))
      .status,
    'waiting',
  );
  assert.equal(ballot.getCivicBallot(state.ballotId).status, 'blocked');
  members.set('u1', observer);
  guild.memberCount = 4;
  await discord.advanceCivicBallot({ ...args(recovery), now: now + 1200 });
  assert.equal(ballot.civicTally(state.ballotId).yes, 1);
  ballot.retireCivicBallot('g', recovery.id, '改稿');
  assert.equal(ballot.getCivicBallot(state.ballotId).status, 'retired');

  observer.roles.cache.delete(roleId);
  const emptyRoster = proposal('名簿ゼロ');
  const emptyState = await discord.advanceCivicBallot(args(emptyRoster));
  assert.equal(emptyState.status, 'waiting');
  assert.equal(
    ballot.getCivicBallotForProposal(
      'g',
      emptyRoster.id,
      args(emptyRoster).targetHash,
      legalHash,
    ),
    null,
  );
  observer.roles.cache.set(roleId, {});

  const delayed = proposal('遅延した公示');
  const delayedRow = ballot.reserveCivicBallot({
    guildId: 'g',
    proposalId: delayed.id,
    targetHash: args(delayed).targetHash,
    legalHash,
    policy,
    channelId: 'procedure',
    electorate: ['u1'],
    now,
  });
  ballot.claimCivicNotice(delayedRow.id, now);
  const plannedDeadline = now + 12 * 3_600_000 + 5 * 60_000;
  ballot.openCivicBallot(
    delayedRow.id,
    1,
    'procedure',
    'delayed-message',
    plannedDeadline,
    now,
  );
  assert.throws(
    () => ballot.confirmCivicBallot(delayedRow.id, 1, now + 5 * 60_000 + 1),
    /12時間/,
  );
  ballot.retireCivicBallot('g', delayed.id, '公示遅延');

  const all = { ...policy, voteMode: 'all', observerRoleId: null };
  const forbidden = proposal('旧方式');
  await assert.rejects(
    () => discord.advanceCivicBallot({ ...args(forbidden), policy: all }),
    /設定|observer/,
  );
  assert.throws(
    () =>
      ballot.reserveCivicBallot({
        guildId: 'g',
        proposalId: forbidden.id,
        targetHash: args(forbidden).targetHash,
        legalHash,
        policy: all,
        channelId: 'procedure',
        electorate: ['u1'],
        now,
      }),
    /設定|observer/,
  );

  const interactionCase = proposal('本人確認');
  state = await discord.advanceCivicBallot(args(interactionCase));
  const interaction = {
    customId: `gov:civic-vote:${state.ballotId}:1:no`,
    guild,
    guildId: 'g',
    channelId: 'procedure',
    user: { id: 'u1', bot: false, system: false },
    message: { id: String(messageSequence - 1), author: { id: 'app' } },
    client: { user: { id: 'app' } },
    id: '100000000000000030',
    deferReply: async () => {},
    editReply: async (text) => {
      interaction.reply = text;
    },
  };
  assert.equal(await discord.handleCivicBallotInteraction(interaction), true);
  assert.match(interaction.reply, /受け付けました/);
  const memberFetch = guild.members.fetch;
  guild.members.fetch = async (input) =>
    input?.user === 'u1' ? Promise.reject({ code: 10007, status: 404 }) : memberFetch(input);
  const departedInteraction = {
    ...interaction,
    id: '100000000000000034',
    editReply: async (text) => {
      departedInteraction.reply = text;
    },
  };
  await discord.handleCivicBallotInteraction(departedInteraction);
  assert.match(departedInteraction.reply, /在籍を確認できません/);
  assert.equal(ballot.getCivicBallot(state.ballotId).status, 'open');
  assert.equal(ballot.civicTally(state.ballotId).no, 1);
  guild.members.fetch = memberFetch;
  const botInteraction = {
    ...interaction,
    user: { id: 'bot', bot: true, system: false },
    id: '100000000000000031',
    editReply: async (text) => {
      botInteraction.reply = text;
    },
  };
  await discord.handleCivicBallotInteraction(botInteraction);
  assert.match(botInteraction.reply, /受け付けられません/);
  assert.equal(ballot.civicTally(state.ballotId).no, 1);
  db.prepare(`UPDATE governance_guilds SET status='paused' WHERE guild_id='g'`)
    .run();
  assert.throws(
    () =>
      cast(
        state,
        'u1',
        'yes',
        '100000000000000032',
        state.openedAt + 1,
        1,
        interaction.message.id,
      ),
    /一時停止/,
  );
  assert.equal(
    (await discord.advanceCivicBallot({
      ...args(interactionCase),
      now: now + 1300,
    })).status,
    'waiting',
  );
  assert.equal(ballot.getCivicBallot(state.ballotId).status, 'blocked');
  db.prepare(`UPDATE governance_guilds SET status='active' WHERE guild_id='g'`)
    .run();
  await discord.advanceCivicBallot({
    ...args(interactionCase),
    now: now + 1400,
  });
  assert.equal(ballot.civicTally(state.ballotId).no, 1);

  const fetchBeforeReceipt = guild.members.fetch;
  guild.members.fetch = async (id) =>
    (typeof id === 'object' ? id.user : id) === 'u1'
      ? Promise.reject(new Error('member API outage'))
      : fetchBeforeReceipt(id);
  const latest = ballot.getCivicBallot(state.ballotId);
  const failedInteraction = {
    ...interaction,
    customId: `gov:civic-vote:${latest.id}:${latest.epoch}:yes`,
    message: { id: latest.message_id, author: { id: 'app' } },
    id: '100000000000000033',
    editReply: async (text) => {
      failedInteraction.reply = text;
    },
  };
  await discord.handleCivicBallotInteraction(failedInteraction);
  assert.match(failedInteraction.reply, /受け付けられません/);
  assert.equal(ballot.getCivicBallot(state.ballotId).status, 'blocked');
  guild.members.fetch = fetchBeforeReceipt;
  await discord.advanceCivicBallot({
    ...args(interactionCase),
    now: now + 1500,
  });
  assert.equal(ballot.civicTally(state.ballotId).no, 1);

  db.prepare(`UPDATE governance_constitutions SET rules_json=? WHERE id=1`)
    .run(
      JSON.stringify({
        $schema: 'sakana.governance-rules/v1',
        recovery: { cause: 'fixture' },
      }),
    );
  assert.equal(
    (await discord.advanceCivicBallot({
      ...args(interactionCase),
      now: now + 1600,
    })).status,
    'waiting',
  );
  assert.equal(ballot.getCivicBallot(state.ballotId).status, 'blocked');
  db.prepare(`UPDATE governance_constitutions SET rules_json=? WHERE id=1`)
    .run(JSON.stringify({ $schema: 'sakana.governance-rules/v1' }));
  await discord.advanceCivicBallot({
    ...args(interactionCase),
    now: now + 1700,
  });
  assert.equal(ballot.civicTally(state.ballotId).no, 1);

  const restarted = proposal('再起動後の公示復旧');
  const restartedTargetHash = args(restarted).targetHash;
  const posting = ballot.reserveCivicBallot({
    guildId: 'g',
    proposalId: restarted.id,
    targetHash: restartedTargetHash,
    legalHash,
    policy,
    channelId: 'procedure',
    electorate: ['u1'],
    now,
  });
  ballot.claimCivicNotice(posting.id, now);
  const restartPostedAt = Math.max(now, Date.now());
  const restartDeadline = Math.ceil((restartPostedAt + policy.ballotHours * 3_600_000 + 5 * 60_000) / 1000) * 1000;
  const restartBody = Buffer.from(JSON.stringify({
    proposalId: restarted.id,
    revision: restarted.revision,
    targetHash: restartedTargetHash,
    legalHash,
    body: restarted.body,
  }, null, 2));
  const restartFilename = `civic-${restarted.id}-${restartedTargetHash}.json`;
  const restartMarker = `[civic-ballot:${posting.id}:${posting.epoch}]`;
  const restartNotice = [
    restartMarker,
    `## ${restarted.title}`,
    restarted.summary,
    '投票できる人は、この案の公示時に確定した専用observerです。',
    `締切: <t:${Math.floor(restartDeadline / 1000)}:F>`,
    '反対が賛成を上回る場合だけ拒否します。同数・無投票は拒否なしで進みます。',
    '全文と実行定義は添付を確認してください。投票は任意で、締切まで変更できます。',
    `議会の記録: https://discord.com/channels/g/forum`,
  ].join('\n');
  await channel.send({
    content: restartNotice,
    components: [{ components: ['yes', 'no', 'abstain'].map((choice) => ({
      data: { custom_id: `gov:civic-vote:${posting.id}:${posting.epoch}:${choice}`, disabled: true },
    })) }],
    files: [{
      name: restartFilename,
      attachment: restartBody,
      description: sha256(restartBody),
    }],
    allowedMentions: { parse: [] },
  });
  const messageCountBeforeRestartRecovery = messages.size;
  const afterRestart = await discord.advanceCivicBallot({
    ...args(restarted),
    now: now + 300_001,
  });
  assert.equal(afterRestart.status, 'waiting');
  assert.equal(ballot.getCivicBallot(posting.id).status, 'open');
  assert.ok(ballot.getCivicBallot(posting.id).opened_at);
  assert.equal(messages.size, messageCountBeforeRestartRecovery);
  ballot.retireCivicBallot('g', restarted.id, '再起動復旧テスト完了');

  for (let index = 0; index < 4; index++) {
    const item = proposal(`枠${index}`);
    const result = await discord.advanceCivicBallot(args(item));
    assert.equal(result.status, 'waiting');
    assert.ok(result.openedAt);
  }
  const sixth = proposal('六件目');
  const full = await discord.advanceCivicBallot(args(sixth));
  assert.equal(full.status, 'waiting');
  assert.match(full.reason, /枠/);
  assert.equal(
    db.prepare(
      `SELECT COUNT(*) AS n FROM governance_civic_ballots WHERE status='open'`,
    ).get().n,
    5,
  );

  let activeBallot = ballot.getCivicBallot(state.ballotId);
  const originalTargetEpoch = activeBallot.epoch;
  const tallyBeforeTargetChange = ballot.civicTally(state.ballotId);
  db.prepare(`UPDATE governance_guilds SET procedure_channel_id='moved' WHERE guild_id='g'`).run();
  const movedTarget = {
    ...interaction,
    customId: `gov:civic-vote:${activeBallot.id}:${activeBallot.epoch}:yes`,
    channelId: activeBallot.channel_id,
    message: { id: activeBallot.message_id, author: { id: 'app' } },
    id: '100000000000000040',
    editReply: async (text) => { movedTarget.reply = text; },
  };
  await discord.handleCivicBallotInteraction(movedTarget);
  assert.match(movedTarget.reply, /投票先チャンネルが変更/);
  activeBallot = ballot.getCivicBallot(state.ballotId);
  assert.equal(activeBallot.status, 'blocked');
  assert.equal(activeBallot.epoch, originalTargetEpoch + 1);
  assert.deepEqual(ballot.civicTally(state.ballotId), tallyBeforeTargetChange);
  db.prepare(`UPDATE governance_guilds SET procedure_channel_id='procedure' WHERE guild_id='g'`).run();
  await discord.advanceCivicBallot({ ...args(interactionCase), now: now + 1800 });
  activeBallot = ballot.getCivicBallot(state.ballotId);
  assert.equal(activeBallot.status, 'open');
  assert.equal(activeBallot.channel_id, 'procedure');
  assert.ok(activeBallot.epoch > originalTargetEpoch);
  assert.deepEqual(ballot.civicTally(state.ballotId), tallyBeforeTargetChange);

  const tallyBeforePermissionChange = ballot.civicTally(state.ballotId);
  visible = false;
  const inaccessibleTarget = {
    ...interaction,
    customId: `gov:civic-vote:${activeBallot.id}:${activeBallot.epoch}:yes`,
    channelId: activeBallot.channel_id,
    message: { id: activeBallot.message_id, author: { id: 'app' } },
    id: '100000000000000041',
    editReply: async (text) => { inaccessibleTarget.reply = text; },
  };
  await discord.handleCivicBallotInteraction(inaccessibleTarget);
  assert.match(inaccessibleTarget.reply, /権限/);
  assert.equal(ballot.getCivicBallot(state.ballotId).status, 'blocked');
  assert.deepEqual(ballot.civicTally(state.ballotId), tallyBeforePermissionChange);
  visible = true;
  await discord.advanceCivicBallot({ ...args(interactionCase), now: now + 1900 });
  assert.equal(ballot.getCivicBallot(state.ballotId).status, 'open');
  assert.deepEqual(ballot.civicTally(state.ballotId), tallyBeforePermissionChange);

  activeBallot = ballot.getCivicBallot(state.ballotId);
  const tallyBeforeRacingTargetChange = ballot.civicTally(state.ballotId);
  changeProcedureOnFreshFetch = true;
  const racingTarget = {
    ...interaction,
    customId: `gov:civic-vote:${activeBallot.id}:${activeBallot.epoch}:yes`,
    channelId: activeBallot.channel_id,
    message: { id: activeBallot.message_id, author: { id: 'app' } },
    id: '100000000000000042',
    editReply: async (text) => { racingTarget.reply = text; },
  };
  await discord.handleCivicBallotInteraction(racingTarget);
  assert.match(racingTarget.reply, /投票先チャンネルが変更/);
  assert.equal(ballot.getCivicBallot(state.ballotId).status, 'blocked');
  assert.deepEqual(ballot.civicTally(state.ballotId), tallyBeforeRacingTargetChange);
  db.prepare(`UPDATE governance_guilds SET procedure_channel_id='procedure' WHERE guild_id='g'`).run();
  await discord.advanceCivicBallot({ ...args(interactionCase), now: now + 2000 });
  assert.equal(ballot.getCivicBallot(state.ballotId).status, 'open');

  const tallyBeforeTallyRace = ballot.civicTally(state.ballotId);
  changeProcedureOnFreshFetch = true;
  assert.equal(
    (await discord.advanceCivicBallot({ ...args(interactionCase), now: now + 2100 })).status,
    'waiting',
  );
  assert.equal(ballot.getCivicBallot(state.ballotId).status, 'blocked');
  assert.deepEqual(ballot.civicTally(state.ballotId), tallyBeforeTallyRace);
  db.prepare(`UPDATE governance_guilds SET procedure_channel_id='procedure' WHERE guild_id='g'`).run();
  await discord.advanceCivicBallot({ ...args(interactionCase), now: now + 2200 });
  assert.equal(ballot.getCivicBallot(state.ballotId).status, 'open');

  console.log(
    'check-civic-ballots: ok (observer only, pinned policy and state, timing, recovery, identity, cap, target and permission changes)',
  );
} finally {
  rmSync(directory, { recursive: true, force: true });
}
