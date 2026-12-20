import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'sakana-civic-pardon-'));
process.env.DATABASE_PATH = join(root, 'governance.sqlite');
process.env.ARCHIVE_DB_PATH = join(root, 'archive.sqlite');
process.env.OPENROUTER_API_KEY = 'check';
try {
  const { db } = await import('../src/db.js');
  const { loadBootstrapDocuments } = await import('../src/governance/config.js');
  const { createCivicAdoptionDraft, CIVIC_LIMITS } = await import('../src/governance/civic-policy.js');
  const { bootstrapGovernanceGuild } = await import('../src/governance/db.js');
  const { civicJudgment } = await import('../src/governance/civic-justice.js');
  const { proposePardon, getPardon, consentPardon, openPardons, expirePardons } = await import(
    '../src/governance/civic-pardon.js'
  );
  const guild = '123456789012345679';
  const owner = '123456789012345680';
  const docs = loadBootstrapDocuments({ serverName: 'Pardon test' });
  const policy = { version: 1, voteMode: 'observer', observerRoleId: '123456789012345678', ...CIVIC_LIMITS };
  bootstrapGovernanceGuild({
    guildId: guild,
    enactedBy: owner,
    trustedRoleId: '123456789012345681',
    enforcementMode: 'live',
    constitution: docs.constitution,
    policy: docs.policy,
    laws: [createCivicAdoptionDraft(docs.laws[0], policy), ...docs.laws.slice(1)],
    appealRoleId: '123456789012345682',
    judiciaryRoleId: '123456789012345683',
    categoryId: 'category',
    parliamentForumId: 'forum',
    courtForumId: 'court',
    courtChatChannelId: 'court',
    procedureChannelId: 'procedure',
  });

  const start = Date.now();
  const end = start + 86_400_000;
  const seed = db.prepare(`INSERT INTO governance_civic_judgments
    (case_id,guild_id,user_id,law_id,law_hash,offense_code,panels_json,state,started_at,ends_at,live)
    VALUES(?,?,'subject',1,'hash','O1',?,?,?, ?,1)`);
  const proofs = (kind) =>
    JSON.stringify(Array(4).fill({ sentence: { kind, reviewSeconds: null, approvals: 0 } }));
  for (const id of [1, 2, 3, 4]) seed.run(id, guild, proofs('life'), 'active', start, null);
  seed.run(5, guild, proofs('prison'), 'active', start, null);
  seed.run(6, guild, proofs('life'), 'active', start, end);
  seed.run(7, guild, proofs('life'), 'revoked', start, null);
  seed.run(8, 'other', proofs('life'), 'active', start, null);
  const roster = ['a', 'b', 'c', 'a'];
  const propose = (id) => proposePardon(guild, id, owner, roster, '理由', start);
  for (const id of [5, 6, 7, 8, 9]) assert.throws(() => propose(id), /終身刑/);
  assert.throws(() => proposePardon(guild, 1, owner, [], '理由', start), /名簿/);
  const first = propose(1);
  assert.equal(first.eligible, 3);
  assert.equal(first.reason, '理由');
  assert.equal(first.closes_at, end);
  assert.throws(() => propose(1), /既に/);
  assert.equal(first.yes, 0);
  assert.throws(() => proposePardon(guild, 2, 'a', ['a', 'a'], '理由', start), /2人/);
  assert.throws(() => consentPardon('other', first.id, 'a', start));
  assert.throws(() => consentPardon(guild, first.id, 'newcomer', start));
  assert.throws(() => consentPardon(guild, first.id, 'a', start - 1));
  assert.equal(consentPardon(guild, first.id, 'a', start).yes, 1);
  assert.throws(() => consentPardon(guild, first.id, 'a', start));
  assert.throws(() => consentPardon(guild, first.id, 'b', end));
  db.exec(
    "CREATE TRIGGER prevent_release BEFORE UPDATE ON governance_civic_judgments BEGIN SELECT RAISE(ABORT,'rollback'); END",
  );
  assert.throws(() => consentPardon(guild, first.id, 'b', start), /rollback/);
  assert.equal(getPardon(guild, first.id).yes, 1);
  db.exec('DROP TRIGGER prevent_release');
  assert.equal(consentPardon(guild, first.id, 'b', end - 1).state, 'passed');
  assert.equal(civicJudgment(1).state, 'pardoned');
  assert.throws(() => consentPardon(guild, first.id, 'c', end - 1));
  const one = proposePardon(guild, 3, 'a', roster, '理由', start);
  assert.equal(one.yes, 1);
  assert.throws(() => consentPardon(guild, one.id, 'a', start));
  const empty = propose(4);
  expirePardons(guild, end - 1);
  assert.equal(openPardons(guild).length, 2);
  expirePardons(guild, end);
  for (const p of [one, empty]) {
    assert.equal(getPardon(guild, p.id).state, 'failed');
    assert.equal(civicJudgment(p.case_id).state, 'active');
  }
  const renewed = proposePardon(guild, 4, 'a', roster, '理由', end);
  assert.equal(consentPardon(guild, renewed.id, 'b', end).state, 'passed');
  const { pardonCommand, handlePardon, maintainPardons } = await import(
    '../src/governance/civic-pardon-discord.js'
  );
  const members = new Map();
  const channel = {
    id: 'procedure',
    guildId: guild,
    permissionsFor: () => ({ has: () => true }),
    isSendable: () => true,
    isTextBased: () => true,
    messages: {
      fetch: async () => msg,
      edit: async (id, payload) => {
        assert.equal(id, msg.id);
        Object.assign(msg, payload);
      },
    },
    send: async (payload) => {
      Object.assign(msg, payload);
      return msg;
    },
  };
  const msg = {
    edit: async (payload) => Object.assign(msg, payload),
    id: '123456789012345692',
    author: { id: 'bot' },
    channelId: channel.id, guildId: guild,
    url: 'fixture',
  };
  const g = {
    id: guild,
    ownerId: owner,
    memberCount: 4,
    client: { user: { id: 'bot' } },
    channels: { fetch: async () => channel },
    roles: { everyone: {}, fetch: async (id) => ({ id, managed: false, permissions: { has: () => false } }) },
    members: { me: {}, fetch: async (opts) => opts ? members.get(opts.user) : members },
  };
  for (const id of ['admin', 'regular', 'observer', 'bot']) {
    members.set(id, {
      id,
      guild: g,
      pending: false,
      user: { id, bot: id === 'bot' },
      permissions: { has: () => id === 'admin' },
      roles: { cache: new Set(['observer', 'bot'].includes(id) ? [policy.observerRoleId] : []) },
    });
  }
  const interaction = (id) => ({
    user: members.get(id).user,
    guild: g,
    deferReply: async () => {},
    editReply: async () => {},
    client: g.client,
    message: msg,
    channelId: channel.id,
    options: { getInteger: () => 2, getString: () => '更生を確認' },
  });
  await assert.rejects(() => pardonCommand.execute(interaction('regular')), /管理者/);
  await assert.rejects(() => pardonCommand.execute(interaction('bot')));
  await assert.rejects(() => pardonCommand.execute(interaction('admin')), /2人/);
  members.get('regular').roles.cache.add(policy.observerRoleId);
  channel.id = 'unrelated';
  await assert.rejects(() => pardonCommand.execute(interaction('admin')), /投票チャンネル/);
  assert.equal(openPardons(guild).length, 0);
  channel.id = 'procedure';
  const attempts = await Promise.allSettled(['admin', 'admin'].map((id) => pardonCommand.execute(interaction(id))));
  assert.equal(attempts.filter((a) => a.status === 'fulfilled').length, 1);
  assert.match(attempts.find((a) => a.status === 'rejected').reason.message, /既に/);
  assert.equal(openPardons(guild).length, 1);
  const ballot = openPardons(guild)[0];
  assert.equal(ballot.eligible, 2);
  const click = (id) => handlePardon({ ...interaction(id), customId: 'gov:pardon:' + ballot.id + ':consent' });
  await assert.rejects(() => click('admin'), /observer/);
  await assert.rejects(() => click('bot'));
  members.get('admin').roles.cache.add(policy.observerRoleId);
  await assert.rejects(() => click('admin'), /名簿/);
  members.get('regular').roles.cache.delete(policy.observerRoleId);
  await assert.rejects(() => click('regular'), /observer/);
  members.get('regular').roles.cache.add(policy.observerRoleId);
  await assert.rejects(() => handlePardon({ ...interaction('regular'), customId: 'gov:pardon:' + ballot.id + ':no' }));
  assert.equal(getPardon(guild, ballot.id).yes, 0);
  const originalAccess = channel.permissionsFor;
  channel.permissionsFor = () => ({ has: () => false });
  await assert.rejects(() => click('regular'), /閲覧/);
  channel.permissionsFor = originalAccess;
  const fetchMessage = channel.messages.fetch;
  channel.messages.fetch = async () => ({ ...msg, author: { id: 'other' } });
  await assert.rejects(() => click('regular'), /提案/);
  channel.messages.fetch = fetchMessage;
  assert.equal(getPardon(guild, ballot.id).yes, 0);
  const edit = channel.messages.edit;
  const failures = [];
  const log = console.error;
  console.error = (...args) => failures.push(args);
  try {
    channel.messages.edit = async () => { throw Error('transient edit failure'); };
    const duplicate = await Promise.allSettled([click('observer'), click('observer')]);
    assert.equal(duplicate.filter((a) => a.status === 'fulfilled').length, 1);
    assert.match(duplicate.find((a) => a.status === 'rejected').reason.message, /同意済み/);
    assert.equal(failures.length, 1);
    assert.match(msg.content, /0\/2/);
    channel.messages.edit = edit;
    await maintainPardons(g);
  } finally {
    console.error = log;
  }
  assert.equal(getPardon(guild, ballot.id).yes, 1);
  assert.match(msg.content, /1\/2/);
  assert.equal(msg.components[0].components.length, 1);
  await assert.rejects(() => click('observer'));
  await assert.rejects(() => handlePardon({
    ...interaction('regular'),
    customId: 'gov:pardon:' + ballot.id + ':consent',
    editReply: async () => { throw Error('ephemeral reply failed'); },
  }), /ephemeral reply failed/);
  assert.equal(civicJudgment(2).state, 'pardoned');
  assert.equal(msg.components.length, 0);
  assert.match(msg.content, /成立/);
  // Hold the first public edit until the second consent commits.
  members.get('admin').roles.cache.delete(policy.observerRoleId);
  const submit = (caseId, id = 'admin') => pardonCommand.execute({
    ...interaction(id), options: { getInteger: () => caseId, getString: () => '更生を確認' },
  });
  msg.id = '123456789012345693';
  await submit(3);
  const concurrent = openPardons(guild)[0];
  const button = (id) => ({ ...interaction(id), customId: 'gov:pardon:' + concurrent.id + ':consent' });
  const editing = Promise.withResolvers(), resume = Promise.withResolvers(), committed = Promise.withResolvers();
  channel.messages.edit = async (id, payload) => {
    if (payload.components.length) {
      editing.resolve();
      await resume.promise;
    }
    await edit(id, payload);
  };
  const firstClick = handlePardon(button('observer'));
  await editing.promise;
  const secondClick = handlePardon({ ...button('regular'), editReply: async () => committed.resolve() });
  await committed.promise;
  assert.equal(getPardon(guild, concurrent.id).state, 'passed');
  resume.resolve();
  await Promise.all([firstClick, secondClick]);
  assert.match(msg.content, /成立.*2\/2/);
  assert.equal(msg.components.length, 0);

  // An inaccessible expired card must not starve other cards or prevent a new proposal.
  const oldCards = new Map();
  for (const caseId of [10, 11]) {
    seed.run(caseId, guild, proofs('life'), 'active', start, null);
    msg.id = String(123456789012345700n + BigInt(caseId));
    await submit(caseId, 'observer');
    assert.match(msg.content, /1\/2/);
    oldCards.set(msg.id, { ...msg });
  }
  const [expired, other] = openPardons(guild);
  const [blocked, available] = [...oldCards.keys()];
  const clock = Date.now;
  const edits = [];
  channel.messages.edit = async (id, payload) => {
    edits.push(id);
    if (id === blocked && edits.filter((i) => i === id).length === 1) throw Error('retry later');
    Object.assign(oldCards.get(id), payload);
  };
  try {
    Date.now = () => other.closes_at;
    console.error = (...args) => failures.push(args);
    await maintainPardons(g);
    assert.equal(getPardon(guild, expired.id).state, 'failed');
    assert.equal(failures.length, 2);
    assert.match(oldCards.get(available).content, /失効/);
    assert.equal(oldCards.get(available).components.length, 0);
    msg.id = '123456789012345720';
    await submit(10);
    await maintainPardons(g);
    await maintainPardons(g);
    assert.match(oldCards.get(blocked).content, /失効/);
    assert.equal(edits.filter((id) => id === blocked).length, 2);
    assert.equal(edits.filter((id) => id === available).length, 1);
    assert.equal(openPardons(guild).length, 1);
    assert.equal(openPardons(guild)[0].yes, 0);
    assert.equal(civicJudgment(10).state, 'active');
  } finally {
    Date.now = clock;
    console.error = log;
  }
  // Restart with a transient failure first, then a confirmed deletion.
  const surviving = openPardons(guild)[0];
  const retry = async (code, status) => {
    channel.messages.fetch = async () => { throw Object.assign(Error('lookup'), { code, status }); };
    await maintainPardons(g);
  };
  try {
    console.error = (...args) => failures.push(args);
    Date.now = () => surviving.opened_at + 120_001;
    await retry(10008, 503);
    assert.equal(getPardon(guild, surviving.id).state, 'open');
    Date.now = () => surviving.opened_at + 240_002;
    await retry(10008, 404);
    assert.equal(getPardon(guild, surviving.id).state, 'cancelled');
    assert.equal(civicJudgment(10).state, 'active');
    channel.messages.fetch = fetchMessage;
    msg.id = '123456789012345721';
    await submit(10);
    const replacement = openPardons(guild)[0];
    db.prepare("UPDATE governance_civic_judgments SET state='revoked' WHERE case_id=10").run();
    channel.messages.edit = edit;
    await maintainPardons(g);
    assert.equal(getPardon(guild, replacement.id).state, 'cancelled');
    assert.equal(msg.components.length, 0);
    assert.match(msg.content, /取消/);
    msg.id = '123456789012345722';
    await submit(11);
    const moved = openPardons(guild)[0];
    db.prepare("UPDATE governance_guilds SET procedure_channel_id='new' WHERE guild_id=?").run(guild);
    let writes = 0;
    channel.messages.edit = async () => { writes++; };
    await maintainPardons(g);
    assert.equal(getPardon(guild, moved.id).state, 'cancelled');
    assert.equal(writes, 0);
    assert.equal(civicJudgment(11).state, 'active');
  } finally {
    Date.now = clock;
    console.error = log;
  }
  console.log('civic pardon fixture ok');
} finally {
  rmSync(root, { recursive: true, force: true });
}
