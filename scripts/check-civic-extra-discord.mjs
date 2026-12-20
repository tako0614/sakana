import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const scratch = mkdtempSync(join(tmpdir(), 'sakana-extra-discord-'));
process.env.DATABASE_PATH = join(scratch, 'main.sqlite');
process.env.ARCHIVE_DB_PATH = join(scratch, 'archive.sqlite');

try {
  const {
    handleCivicExtraApproval,
    handleCivicExtraCommand,
  } = await import('../src/governance/civic-extra-discord.ts');

  const guild = {
    id: 'guild-1',
    channels: {
      fetch: async (id) => {
        assert.equal(id, 'vote-channel');
        return channel;
      },
    },
  };
  const sentMessages = new Map();
  let sends = 0;
  let payloadSent;
  const channel = {
    id: 'vote-channel',
    isSendable: () => true,
    messages: { fetch: async () => new Map(sentMessages) },
    send: async (payload) => {
      sends += 1;
      payloadSent = payload;
      const message = {
        id: String(sends),
        url: 'https://discord.invalid/channels/guild-1/vote-channel/1',
        components: payload.components.map((row) => ({
          components: row.components.map((component) => ({ customId: component.data.custom_id })),
        })),
      };
      sentMessages.set(message.id, message);
      return message;
    },
  };
  const request = {
    id: 'e8be0b9a-45f7-4acf-a29e-c9a3e4a0f007',
    status: 'pending',
    approvals: 1,
    expiresAt: Date.now() + 60 * 60_000,
  };
  let created = 0;
  const dependencies = {
    getGovernance: (guildId) => {
      assert.equal(guildId, 'guild-1');
      return { procedure_channel_id: 'vote-channel' };
    },
    createRequest: async (_guild, requesterId) => {
      assert.equal(requesterId, 'observer-1');
      created += 1;
      return request;
    },
    approve: async (_guild, id, approverId, now, onClaim) => {
      await onClaim();
      assert.match(edited.content, /審議中/);
      assert.equal(edited.components[0].components[0].data.disabled, true);
      assert.equal(id, request.id);
      assert.equal(approverId, 'observer-2');
      return { status: 'completed', approvals: 2, expiresAt: request.expiresAt, sessionId: 9 };
    },
  };
  let reply;
  const command = {
    guild,
    user: { id: 'observer-1' },
    deferReply: async (options) => assert.ok(options.flags),
    editReply: async (payload) => { reply = payload; },
  };

  await handleCivicExtraCommand(command, dependencies);
  assert.equal(sends, 1);
  assert.match(payloadSent.content, /臨時国会を開きますか/);
  assert.match(payloadSent.content, /あと1人のobserverの同意で開会します/);
  assert.equal(payloadSent.allowedMentions.parse.length, 0);
  assert.equal(payloadSent.nonce, request.id.replaceAll('-', '').slice(0, 24));
  assert.equal(payloadSent.enforceNonce, true);
  assert.equal(payloadSent.components[0].components[0].data.label, '同意する');
  assert.match(reply.content, /共有投票チャンネルに依頼を出しました/);

  // Reusing the same pending request reuses its public card instead of posting duplicate noise.
  await handleCivicExtraCommand(command, dependencies);
  assert.equal(created, 2);
  assert.equal(sends, 1);

  let edited;
  let deferred = false;
  let privateReply;
  const approval = {
    customId: `gov:civic-extra:approve:${request.id}`,
    guild,
    guildId: 'guild-1',
    channelId: 'vote-channel',
    user: { id: 'observer-2' },
    client: { user: { id: 'bot-1' } },
    inGuild: () => true,
    message: {
      author: { id: 'bot-1' },
      edit: async (payload) => { edited = payload; },
    },
    deferReply: async (options) => { assert.ok(options.flags); deferred = true; },
    editReply: async (payload) => { privateReply = payload; },
  };
  await handleCivicExtraApproval(approval, dependencies);
  assert.ok(deferred);
  assert.match(privateReply.content, /二人のobserverが同意/);
  assert.match(edited.content, /臨時国会を開会しました/);
  assert.equal(edited.components[0].components[0].data.disabled, true);

  const late = {...approval,createdTimestamp:Date.now(),deferReply:async()=>{throw {code:10062}}};
  await handleCivicExtraApproval(late, dependencies);
  assert.match(edited.content,/開会しました/);
  await assert.rejects(handleCivicExtraApproval({...late,createdTimestamp:Date.now()-60000}, dependencies));
  await handleCivicExtraApproval(approval, {...dependencies,approve:async (...args)=>{
    await args[4]();
    return {status:'pending',claimed:false,approvals:1};
  }});
  assert.equal(edited.components[0].components[0].data.disabled,false);
  let approvalCalls = 0;
  await assert.rejects(() => handleCivicExtraApproval({
    ...approval,
    channelId: 'other-channel',
  }, { ...dependencies, approve: async () => { approvalCalls += 1; throw new Error('must not approve'); } }), /現在の投票チャンネル/);
  await assert.rejects(() => handleCivicExtraApproval({
    ...approval,
    message: { author: { id: 'someone-else' }, edit: async () => { throw new Error('must not edit'); } },
  }, { ...dependencies, approve: async () => { approvalCalls += 1; throw new Error('must not approve'); } }), /現在の投票チャンネル/);
  assert.equal(approvalCalls, 0);
  console.log('check-civic-extra-discord passed (request, dedupe, approval, channel binding)');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

