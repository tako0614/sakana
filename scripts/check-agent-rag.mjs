import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (process.argv[2] === 'child') {
  const { getAgentRagState } = await import('../laws/society/vex-bot/agent/rag.ts');
  assert.deepEqual(getAgentRagState('guild-one'), { enabled: false, revision: 'guild:3' }, 'the override survives a fresh process');
  assert.equal(getAgentRagState('guild-two').enabled, true, 'a different guild keeps its own env-default state');
  process.exit(0);
}

const directory = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'sakana-agent-rag-'));
const databasePath = join(directory, 'main.sqlite');
process.env.DATABASE_PATH = databasePath;
process.env.ARCHIVE_DB_PATH = join(directory, 'archive.sqlite');
delete process.env.AGENT_RAG_ENABLED;

const { assertAgentRagCurrent, getAgentRagState, ragExecutionId, setAgentRagEnabled } = await import('../laws/society/vex-bot/agent/rag.ts');
const inherited = getAgentRagState('guild-one');
assert.deepEqual(inherited, { enabled: true, revision: 'env:on' }, 'unset env keeps legacy RAG enabled');
assert.deepEqual(getAgentRagState('guild-two'), inherited);

const off = setAgentRagEnabled('guild-one', false, 'admin-one');
const on = setAgentRagEnabled('guild-one', true, 'admin-two');
const offAgain = setAgentRagEnabled('guild-one', false, 'admin-three');
assert.deepEqual([off.revision, on.revision, offAgain.revision], ['guild:1', 'guild:2', 'guild:3'], 'revisions increase across ON/OFF/ON');
assert.throws(() => assertAgentRagCurrent('guild-one', inherited), (error) => error.code === 'AGENT_CONTEXT_INVALIDATED');
assert.throws(() => assertAgentRagCurrent('guild-one', on), (error) => error.code === 'AGENT_CONTEXT_INVALIDATED', 'ON/OFF/ON invalidates an earlier ON context');
assert.doesNotThrow(() => assertAgentRagCurrent('guild-one', offAgain));
assert.notEqual(ragExecutionId('run', on), ragExecutionId('run', offAgain), 'checkpoint identity changes after a switch');
assert.equal(getAgentRagState('guild-two').enabled, true, 'guild override does not affect another guild');

const child = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/check-agent-rag.mjs', 'child'], {
  cwd: process.cwd(),
  env: { ...process.env, DATABASE_PATH: databasePath },
  encoding: 'utf8'
});
assert.equal(child.status, 0, `fresh-process persistence check failed: ${child.stderr}`);

process.env.AGENT_RAG_ENABLED = 'off';
assert.deepEqual(getAgentRagState('guild-three'), { enabled: false, revision: 'env:off' }, 'strict env fallback affects unconfigured guilds');
process.env.AGENT_RAG_ENABLED = 'sometimes';
assert.throws(() => getAgentRagState('guild-three'), /Invalid AGENT_RAG_ENABLED/);
delete process.env.AGENT_RAG_ENABLED;

const { MessageFlags, PermissionsBitField } = await import('discord.js');
const { agentCommands } = await import('../laws/society/vex-bot/agent/commands.ts');
const command = agentCommands.find((item) => item.data.name === 'agentrag');
assert.ok(command, '/agentrag is registered');
assert.deepEqual(command.data.options.map((option) => option.name), ['on', 'off', 'status']);

async function invoke(subcommand, permissions) {
  let response;
  const interaction = {
    guildId: 'command-guild',
    user: { id: 'caller' },
    options: { getSubcommand: () => subcommand },
    inCachedGuild: () => true,
    member: { user: { id: 'caller' }, permissions },
    reply: async (value) => { response = value; }
  };
  await command.execute(interaction);
  return response;
}

const before = getAgentRagState('command-guild');
const denied = await invoke('off', new PermissionsBitField());
assert.ok(denied.flags & MessageFlags.Ephemeral, 'unauthorized writes reply ephemerally');
assert.deepEqual(getAgentRagState('command-guild'), before, 'unauthorized writes do not change RAG state');
const status = await invoke('status', new PermissionsBitField());
assert.ok(status.flags & MessageFlags.Ephemeral, 'status replies ephemerally');
assert.match(status.content, /ON/);
await invoke('off', new PermissionsBitField(PermissionsBitField.Flags.ManageGuild));
assert.equal(getAgentRagState('command-guild').enabled, false, 'authorized writes update the guild override');

console.log('agent rag ok (env fallback / guild isolation / persistent monotonic revisions / context invalidation / checkpoint isolation / command authorization)');
