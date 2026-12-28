import './native-storage.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHostPolityStack, syncWebPortalMetadata } from '../host/boot.ts';
import { getLivePolityInspector, listPublicGitCommits, readPublicGitHeadInfo } from '../host/physics/public-code.ts';
import { ProposalSandboxSession } from '../host/watchdog/sandbox.ts';

const root = mkdtempSync(join(tmpdir(), 'sakana-active-source-'));
const gitRepoDir = join(root, 'repo');
const sourceDir = join(root, 'slot-b');
const git = (...args) => execFileSync('git', args, { cwd: gitRepoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const path = 'laws/governance/LAW.md';
let stack;
try {
  for (const dir of [sourceDir, gitRepoDir]) mkdirSync(join(dir, 'laws/governance'), { recursive: true });
  git('init');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  const save = message => {
    writeFileSync(join(gitRepoDir, path), message);
    git('add', path);
    git('commit', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const original = save('original');
  const active = save('active-rules');
  writeFileSync(join(sourceDir, path), readFileSync(join(gitRepoDir, path)));
  git('checkout', '--detach', original);
  process.env.POLITY_ACTIVE_COMMIT = active;
  process.env.POLITY_ACTIVE_SLOT = 'slot-b';
  stack = createHostPolityStack({ repoDir: gitRepoDir, sourceDir, discord: null, cloudflare: null, ipcClient: null });
  const { runtime, storage } = stack;
  assert.equal(runtime.host.activeCommit, active);
  assert.equal(runtime.host.repoDir, sourceDir);
  assert.equal(getLivePolityInspector().repoDir, sourceDir);
  assert.equal(readPublicGitHeadInfo(gitRepoDir).commit, active);
  assert.equal(listPublicGitCommits(gitRepoDir)[0].sha, active);
  const requests = [];
  const cloudflare = { isConfigured: () => true, async pushJson(route, payload) {
    requests.push({route, payload}); return { ok: true };
  }};
  await syncWebPortalMetadata({ guildId: 'fixture', runtime, storage, cloudflare });
  assert.equal(requests.find(r => r.payload.key === 'laws').payload.value.modules.find(m=>m.domain === 'governance').lawMd, 'active-rules');
  const snapshot = requests.find(r => r.route.endsWith('/code-snapshot')).payload;
  assert.equal(snapshot.commitSha, active);
  assert.equal(snapshot.files.find(f => f.path === path).content, 'active-rules');
  const session = new ProposalSandboxSession({ repoDir: runtime.host.gitRepoDir, baseCommit: active, proposalId: 'next' });
  try {
    assert.match(session.readFile(path).content, /active-rules/);
  } finally { session.close(); }
  assert.equal(git('rev-parse', 'HEAD'), original);
  console.log('[PASS] active source, public history, Web snapshot and next sandbox agree with slot B while Git HEAD stays on A');
} finally {
  if (stack) { await stack.runtime.shutdown(); stack.storage.close(); }
  rmSync(root, { recursive: true, force: true });
}
