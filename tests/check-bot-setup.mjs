import { makeMinimalEnv, parseBotEnv } from '../scripts/bot-config.mjs';
import { tmpdir as systemTemp } from 'node:os';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, chmod, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runSetup } from '../scripts/setup-bot.mjs';
import { runDoctor } from '../scripts/doctor-bot.mjs';

const scratchRoot = process.env.TMPDIR || systemTemp();
const root = await mkdtemp(join(scratchRoot, 'sakana-bot-setup-'));
const validGuild = '123456789012345678';
const validClient = '987654321098765432';
const lines = [];
const output = { write(value) { lines.push(String(value)); return true; } };
const doctor = directory => runDoctor({ directory, output, configModule: awaitableConfig });
const awaitableConfig = await import('../config.ts');

try {
  const router = parseBotEnv(makeMinimalEnv({ aiProvider: 'openrouter', aiKey: 'test-only' }));
  assert.equal(router.OPENROUTER_API_KEY, 'test-only');
  assert.equal(router.OPENAI_API_KEY, undefined);
  const fresh = join(root, 'fresh');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(fresh);
  assert.equal(await runSetup({ directory: fresh, isTTY: false, output }), 0);
  const initial = await readFile(join(fresh, '.env'), 'utf8');
  assert.match(initial, /DISCORD_TOKEN=""/);
  assert.match(initial, /DISCORD_GUILD_ID=""/);
  assert.equal((await stat(join(fresh, '.env'))).mode & 0o777, 0o600);
  assert.equal(await runSetup({ directory: fresh, isTTY: false, output }), 0);
  assert.equal(await readFile(join(fresh, '.env'), 'utf8'), initial, 'setup must not overwrite existing .env');

  const ready = join(root, 'ready');
  await mkdir(ready);
  const secret = 'private-token-test-value';
  await writeFile(join(ready, '.env'), `DISCORD_TOKEN=${secret}\nDISCORD_GUILD_ID=${validGuild}\nDISCORD_CLIENT_ID=${validClient}\nPOLITY_POLICE_DRY_RUN=1\nOPENAI_API_KEY=private-ai-key\n`);
  await chmod(join(ready, '.env'), 0o600);
  lines.length = 0;
  assert.equal(await doctor(ready), 0);
  assert.doesNotMatch(lines.join(''), /private-token-test-value|private-ai-key/);
  assert.match(lines.join(''), /通常起動/);
  assert.match(lines.join(''), /Watchdog/);

  const noAi = join(root, 'no-ai');
  await mkdir(noAi);
  await writeFile(join(noAi, '.env'), `DISCORD_TOKEN=x\nDISCORD_GUILD_ID=${validGuild}\n`);
  assert.equal(await doctor(noAi), 0, 'AI key is optional for basic setup');

  const brokenGuild = join(root, 'broken-guild');
  await mkdir(brokenGuild);
  await writeFile(join(brokenGuild, '.env'), 'DISCORD_TOKEN=x\nDISCORD_GUILD_ID=not-an-id\n');
  assert.equal(await doctor(brokenGuild), 1);

  const missing = join(root, 'missing');
  await mkdir(missing);
  assert.equal(await doctor(missing), 1);

  const wide = join(root, 'wide-mode');
  await mkdir(wide);
  await writeFile(join(wide, '.env'), `DISCORD_TOKEN=x\nDISCORD_GUILD_ID=${validGuild}\n`);
  await chmod(join(wide, '.env'), 0o644);
  lines.length = 0;
  assert.equal(await doctor(wide), 0);
  assert.match(lines.join(''), /権限が広く/);

  console.log('PASS bot setup and doctor checks');
} finally {
  await rm(root, { recursive: true, force: true });
}
