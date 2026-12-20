import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'sakana-civic-all-'));
process.env.DATABASE_PATH = join(directory, 'main.sqlite');
process.env.ARCHIVE_DB_PATH = join(directory, 'archive.sqlite');
try {
  const { db } = await import('../src/db.js');
  await import('../src/governance/db.js');
  const { canonicalJson, sha256 } = await import('../src/governance/policy.js');
  const { PermissionFlagsBits } = await import('discord.js');
  const { ensureCivicAllVote, publishCivicAllResult } = await import(
    '../src/governance/civic-all-vote.js'
  );
  const now = Date.now();
  const duration = 30 * 60_000;
  const policy = {
    version: 1,
    voteMode: 'all',
    observerRoleId: null,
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
    policy: { schemaVersion: 3 },
    rulesHash: 'rules-hash',
    rules: {
      $schema: 'sakana.legal-system/v2',
      parliament: { civic: policy },
      votes: {
        law: {
          minimumBallots: 2,
          quorumRatio: 0.25,
          yesRatio: 0.5,
          comparison: 'gt',
          trustedVeto: { enabledForScope: 'all', noRatio: 2 / 3, denominator: 'decisive_cast_ballots' },
          earlyClose: 'all_ballots_cast',
        },
      },
      workflows: { law: { states: { voting: { handler: 'public_vote' } } } },
    },
  };
  const legalHash = sha256(canonicalJson({ guildId: 'g', ...snapshot }));
  db.prepare(
    'INSERT INTO governance_legal_snapshots(hash,guild_id,constitution_id,content_json,created_at) VALUES(?,?,?,?,?)',
  )
    .run(legalHash, 'g', 1, canonicalJson(snapshot), now);
  db.prepare(
    `INSERT INTO governance_constitutions(id,guild_id,version,content,policy_json,content_hash,policy_hash,status,enacted_by,enacted_at,rules_json,rules_hash) VALUES(1,'g',1,'constitution','{"schemaVersion":3}','constitution-hash','policy-hash','active','fixture',?,'{"$schema":"sakana.governance-rules/v1"}','rules-hash')`,
  ).run(now);
  db.prepare(
    `INSERT INTO governance_guilds(guild_id,trusted_role_id,appeal_role_id,parliament_forum_id,court_forum_id,court_chat_channel_id,procedure_channel_id,active_constitution_id,created_at,updated_at) VALUES('g','trusted','appeal','parliament','court','chat','procedure',1,?,?)`,
  ).run(now, now);
  const proposalBody = { title: '全体投票', summary: '要旨', text: '法文' };
  const proposalId = Number(
    db.prepare(
      `INSERT INTO governance_proposals(guild_id,kind,source,title,summary,body_json,status,constitution_id,vote_scope,forum_thread_id,created_at,updated_at) VALUES('g','law','fixture','全体投票','要旨',?,'voting',1,'all','forum',?,?)`,
    ).run(canonicalJson(proposalBody), now, now).lastInsertRowid,
  );
  db.prepare(
    `INSERT INTO governance_workflow_instances(guild_id,constitution_id,workflow_key,subject_type,subject_id,current_state,state_entered_at,context_json,created_at,updated_at,legal_snapshot_hash) VALUES('g',1,'law','proposal',?,'voting',?,'{}',?,?,?)`,
  ).run(String(proposalId), now, now, now, legalHash);
  db.prepare(
    `INSERT INTO governance_proposal_voters(proposal_id,user_id,eligible_general,trusted,snapshotted_at) VALUES(?,'u1',1,0,?)`,
  ).run(proposalId, now);
  const proposal = {
    id: proposalId,
    guild_id: 'g',
    kind: 'law',
    vote_scope: 'all',
    source: 'fixture',
    constitution_id: 1,
    revision: 1,
    title: '全体投票',
    summary: '要旨',
    body: proposalBody,
    forum_thread_id: 'forum',
  };
  const targetHash = sha256(canonicalJson(proposalBody));
  const member = (id, bot = false) => ({
    id,
    user: { id, bot, system: false },
    roles: { cache: new Map() },
  });
  const members = new Map([['u1', member('u1')], ['app', member('app', true)]]);
  const messages = new Map();
  let sequence = 1;
  let readable = true;
  let brokenRead = false;
  let sendCount = 0;
  let forcedReads = 0;
  const normalize = (rows) =>
    rows.map((row) => ({
      components: row.components.map((part) => ({
        customId: part.data.custom_id,
        disabled: part.data.disabled,
        url: part.data.url,
      })),
    }));
  const channel = {
    id: 'procedure',
    permissionsFor: () => ({
      has: (bit) =>
        readable &&
        [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.ReadMessageHistory,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.AttachFiles,
        ].includes(bit),
    }),
    messages: {
      fetch: async (input) => {
        if (brokenRead) throw new Error('Discord read failed');
        if (input?.message) {
          assert.equal(input.force, true);
          assert.equal(input.cache, false);
          forcedReads++;
          const found = messages.get(input.message);
          if (!found) throw { code: 10008, status: 404 };
          return found;
        }
        const all = [...messages.values()].reverse();
        return new Map(
          (input?.before ? all.filter((m) => Number(m.id) < Number(input.before)) : all)
            .slice(0, input?.limit ?? 100).map((m) => [m.id, m]),
        );
      },
    },
    send: async (payload) => {
      sendCount++;
      const message = {
        id: String(sequence++),
        content: payload.content,
        author: { id: 'app' },
        components: normalize(payload.components),
        attachments: new Map(
          payload.files.map((file, index) => [String(index), {
            name: file.name,
            size: file.attachment.byteLength,
            description: file.description,
          }]),
        ),
        payload,
        edit: async (update) => {
          if (update.content !== undefined) message.content = update.content;
          if (update.components !== undefined) {
            message.components = normalize(update.components);
          }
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
    roles: { everyone: { id: 'g' } },
    memberCount: 2,
    members: {
      me: members.get('app'),
      fetch: async (id) => id ? members.get(id) ?? null : members,
    },
    channels: { fetch: async (id) => id === 'procedure' ? channel : null },
  };
  const veto = null;
  const original = {
    state: 'voting',
    targetHash,
    openedAt: 0,
    deadline: 0,
    announced: false,
    veto,
  };
  const parallel = await Promise.all([
    ensureCivicAllVote(guild, proposal, original, duration, now),
    ensureCivicAllVote(guild, proposal, original, duration, now),
  ]);
  assert.equal(parallel[0].card.messageId, parallel[1].card.messageId);
  let vote = parallel[0];
  assert.equal(vote.announced, false);
  assert.equal(vote.openedAt, 0);
  assert.ok(vote.deadline - now >= duration);
  assert.equal(sendCount, 1);
  assert.match(messages.get(vote.card.messageId).content, /^\[civic-all:/);
  assert.match(messages.get(vote.card.messageId).content, /定足数は2票.*賛成が50%超/);
  assert.match(messages.get(vote.card.messageId).content, /trusted.*3分の2以上/);
  assert.match(messages.get(vote.card.messageId).content, /早期開票/);
  assert.deepEqual(
    messages.get(vote.card.messageId).components[0].components.map((x) => x.disabled).slice(0, 3),
    [true, true, true],
  );
  assert.equal(
    messages.get(vote.card.messageId).payload.files[0].description,
    sha256(messages.get(vote.card.messageId).payload.files[0].attachment),
  );
  const crashReplay = await ensureCivicAllVote(
    guild,
    proposal,
    original,
    duration,
    now + 10,
  );
  assert.equal(crashReplay.card.messageId, vote.card.messageId);
  assert.equal(sendCount, 1);
  vote = await ensureCivicAllVote(guild, proposal, vote, duration, now + 100);
  assert.equal(vote.announced, true);
  assert.ok(vote.deadline - vote.openedAt >= duration);
  assert.equal(sendCount, 1);
  assert.deepEqual(
    messages.get(vote.card.messageId).components[0].components.map((x) => x.disabled).slice(0, 3),
    [false, false, false],
  );
  assert.deepEqual(
    await ensureCivicAllVote(guild, proposal, vote, duration, now + 200),
    vote,
  );
  brokenRead = true;
  const interrupted = await ensureCivicAllVote(
    guild,
    proposal,
    vote,
    duration,
    now + 300,
  );
  assert.equal(interrupted.announced, false);
  assert.equal(interrupted.deadline, 0);
  assert.deepEqual(interrupted.card, vote.card);
  brokenRead = false;
  let recovered = await ensureCivicAllVote(
    guild,
    proposal,
    interrupted,
    duration,
    now + 400,
  );
  assert.equal(recovered.announced, false);
  assert.equal(recovered.card.epoch, vote.card.epoch);
  assert.notEqual(recovered.card.messageId, vote.card.messageId);
  assert.equal(sendCount, 2);
  recovered = await ensureCivicAllVote(
    guild,
    proposal,
    recovered,
    duration,
    now + 500,
  );
  assert.equal(recovered.announced, true);
  assert.ok(recovered.deadline - recovered.openedAt >= duration);
  const closed = {
    ...recovered,
    closed: true,
    result: { passed: true },
    summary: { yes: 1, no: 0, abstain: 0 },
  };
  await publishCivicAllResult(guild, proposal, closed);
  assert.match(messages.get(closed.card.messageId).content, /採決結果: 可決/);
  assert.equal(messages.get(closed.card.messageId).components.length, 0);
  await publishCivicAllResult(guild, proposal, closed);
  assert.ok(forcedReads > 0);
  readable = false;
  assert.equal(
    (await ensureCivicAllVote(guild, proposal, recovered, duration, now + 600))
      .announced,
    false,
  );
  readable = true;
  messages.delete(closed.card.messageId);
  await publishCivicAllResult(guild, proposal, closed);
  assert.equal(sendCount, 3);
  assert.match(messages.get('3').content, /採決結果: 可決/);
  await publishCivicAllResult(guild, proposal, closed);
  assert.equal(sendCount, 3);
  guild.memberCount = 3;
  assert.equal(
    (await ensureCivicAllVote(guild, proposal, recovered, duration, now + 700))
      .announced,
    false,
  );
  console.log('check-civic-all-vote: PASS');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
