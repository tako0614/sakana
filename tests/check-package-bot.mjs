import { tmpdir as systemTemp } from 'node:os';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempBase = systemTemp();
const tempDir = mkdtempSync(path.join(tempBase, 'check-package-bot-'));
const output = path.join(tempDir, 'lexernel-bot.zip');
const script = path.join(root, 'scripts/package-bot.mjs');
try {
  execFileSync(process.execPath, [script, '--output', output], {
    cwd: root,
    env: { ...process.env, TMPDIR: tempBase },
    stdio: 'pipe',
  });
  const archiveListing = execFileSync('python3', ['-c', [
    'import sys, zipfile',
    'with zipfile.ZipFile(sys.argv[1]) as z:',
    '  print("\\n".join(z.namelist()))',
  ].join('\n'), output], { encoding: 'utf8' });
  const entries = new Set(archiveListing.trim().split('\n'));
  for (const required of [
    'lexernel-bot/README.md', 'lexernel-bot/.env.example', 'lexernel-bot/package.json',
    'lexernel-bot/package-lock.json', 'lexernel-bot/tsconfig.json',
    'lexernel-bot/scripts/package-bot.mjs', 'lexernel-bot/tests/check-package-bot.mjs',
    'lexernel-bot/docs/context-democracy-implementation.md', 'lexernel-bot/worker/src/index.js',
    'lexernel-bot/worker/package-lock.json', 'lexernel-bot/worker/src/polity/styles/tokens.ts',
    'lexernel-bot/LICENSE', 'lexernel-bot/requirements.txt', 'lexernel-bot/docs/operations.md',
    'lexernel-bot/scripts/setup-bot.mjs', 'lexernel-bot/scripts/doctor-bot.mjs', 'lexernel-bot/scripts/health.mjs',
    'lexernel-bot/host/watchdog/enactments.ts', 'lexernel-bot/host/physics/enactment-history.ts',
  ]) assert(entries.has(required), `missing archive entry: ${required}`);
  for (const forbidden of [
    'lexernel-bot/.env', 'lexernel-bot/archive.sqlite', 'lexernel-bot/database.sqlite',
    'lexernel-bot/worker/wrangler.jsonc', 'lexernel-bot/deploy/sakana-watchdog.service',
    'lexernel-bot/node_modules/',
  ]) assert(!entries.has(forbidden), `forbidden archive entry: ${forbidden}`);
  for (const entry of entries) {
    assert(entry.startsWith('lexernel-bot/'), `entry escaped package root: ${entry}`);
    assert(!entry.includes('/node_modules/') && !entry.includes('/.wrangler/'), `generated content included: ${entry}`);
  }
  const bytes = readFileSync(output);
  const actual = createHash('sha256').update(bytes).digest('hex');
  const sidecar = readFileSync(`${output}.sha256`, 'utf8').trim();
  assert.equal(sidecar, `${actual}  ${path.basename(output)}`);

  let refused = false;
  try {
    execFileSync(process.execPath, [script, '--output', output], { cwd: root, env: { ...process.env, TMPDIR: tempBase }, stdio: 'pipe' });
  } catch {
    refused = true;
  }
  assert(refused, 'existing output should not be overwritten');
  console.log(`package:bot archive check passed (${entries.size} entries)`);
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
