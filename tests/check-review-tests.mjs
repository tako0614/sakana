import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { verifyReviewTests } from '../host/watchdog/review-tests.ts';

const root = mkdtempSync(join(tmpdir(), 'review-tests-fixture-'));
const repo = join(root, 'repo');
mkdirSync(repo);
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (path, content) => { mkdirSync(join(repo, path, '..'), { recursive: true }); writeFileSync(join(repo, path), content); };
const testFiles = [
  'tests/check-constitution-and-watchdog.mjs',
  'tests/check-context-democracy-benchmark.mjs',
  'tests/check-security-and-rules.mjs',
];
try {
  git('init');
  git('config', 'user.name', 'Review Fixture');
  git('config', 'user.email', 'review@example.invalid');
  put('.gitignore', 'node_modules\n');
  put('tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'NodeNext', moduleResolution: 'NodeNext', noEmit: true, types: ['node'] }, include: ['constitution/*.ts', 'host/*.ts'] }));
  put('package.json', JSON.stringify({ type: 'module' }));
  put('host/boot.ts', "if (!process.argv.includes('--health-check')) process.exit(2);\n");
  put('constitution/guard.ts', 'export const safe = true;\n');
  for (const file of testFiles) put(file, "import assert from 'node:assert/strict'; import { safe } from '../constitution/guard.ts'; assert.equal(safe, true);\n");
  git('add', '.'); git('commit', '-m', 'old policy');
  const baseCommit = git('rev-parse', 'HEAD');
  symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(repo, 'node_modules'), 'dir');

  put('constitution/guard.ts', 'export const safe = true; // updated\n');
  git('add', '.'); git('commit', '-m', 'good candidate');
  const goodCommit = git('rev-parse', 'HEAD');
  const input = { repoDir: repo, baseCommit, candidateCommit: goodCommit, changedFiles: ['constitution/guard.ts'] };
  const good = verifyReviewTests(input);
  assert.equal(good.ok, true, good.summary);
  assert.match(good.summary, /H_old pinned tests\/check-constitution-and-watchdog/);

  assert.match(verifyReviewTests({ ...input, changedFiles: [] }).summary, /Changed files do not match/);
  const mutated = verifyReviewTests({ ...input, verifyCommand: { cmd: process.execPath, args: ['-e', "require('fs').writeFileSync('constitution/guard.ts', 'export const safe = false;\\n')"] } });
  assert.equal(mutated.ok, false);
  assert.match(mutated.summary, /Checkout tree changed/);
  const outside = join(root, 'private-archive.fixture');
  writeFileSync(outside, 'external test canary');
  const secret = verifyReviewTests({ ...input, verifyCommand: { cmd: process.execPath, args: ['-e', `
    const fs = require('node:fs');
    if (process.env.DISCORD_TOKEN || process.env.POLITY_SIGNING_KEY || process.env.POLITY_WATCHDOG_SOCK) process.exit(7);
    if (fs.existsSync(${JSON.stringify(outside)}) || fs.existsSync(${JSON.stringify(join(repo, '.git'))})) process.exit(8);
    if (!fs.existsSync('/run/sakana-candidate-jail')) process.exit(9);
    if (Object.keys(require('node:os').networkInterfaces()).some(i => i !== 'lo')) process.exit(10);
  `] } });
  assert.equal(secret.ok, true, secret.summary);

  git('checkout', '--detach', baseCommit);
  put('constitution/guard.ts', 'export const safe = false;\n');
  for (const file of testFiles) put(file, 'process.exit(0);\n');
  git('add', '.'); git('commit', '-m', 'candidate weakens tests');
  const badCommit = git('rev-parse', 'HEAD');
  const bad = verifyReviewTests({ repoDir: repo, baseCommit, candidateCommit: badCommit, changedFiles: ['constitution/guard.ts', ...testFiles] });
  assert.equal(bad.ok, false);
  assert.match(bad.summary, /H_old pinned/);

  git('checkout', '--detach', baseCommit);
  put('constitution/guard.ts', 'export const safe = true; // missing test\n');
  rmSync(join(repo, testFiles[0]));
  git('add', '.'); git('commit', '-m', 'candidate drops test');
  const missing = verifyReviewTests({ repoDir: repo, baseCommit, candidateCommit: git('rev-parse', 'HEAD'), changedFiles: ['constitution/guard.ts', testFiles[0]] });
  assert.equal(missing.ok, false);
  assert.match(missing.summary, /Required candidate test missing/);
  console.log('[PASS] isolated exact-candidate checks, H_old pinned tests, mutation and missing-test rejection');
} finally { rmSync(root, { recursive: true, force: true }); }
