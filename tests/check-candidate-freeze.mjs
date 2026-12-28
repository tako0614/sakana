import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { candidateDiff, candidateIdentity } from '../host/watchdog/candidate.ts';
import { ProposalSandboxSession } from '../host/watchdog/sandbox.ts';

const root = mkdtempSync(join(tmpdir(), 'candidate-freeze-'));
const repoDir = join(root, 'repo');
mkdirSync(join(repoDir, 'laws/demo'), { recursive: true });
mkdirSync(join(repoDir, 'tests'), { recursive: true });
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
try {
  git(repoDir, 'init');
  git(repoDir, 'config', 'user.name', 'Candidate Test');
  git(repoDir, 'config', 'user.email', 'candidate@example.invalid');
  writeFileSync(join(repoDir, '.gitignore'), 'node_modules/\n');
  writeFileSync(join(repoDir, 'laws/demo/base.ts'), 'export const value = 1;\n');
  writeFileSync(join(repoDir, 'tests/verify.mjs'), 'process.exit(0);\n');
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'base');
  const baseCommit = git(repoDir, 'rev-parse', 'HEAD');
  const session = new ProposalSandboxSession({ repoDir, baseCommit, proposalId: 'freeze-fixture' });
  try {
    const sandbox = session.sandboxDir;
    const verify = { cmd: 'node', args: ['-e', 'process.exit(0)'] };
    // New files and the worktree content over a stale staged version are included.
    writeFileSync(join(sandbox, 'laws/demo/new.ts'), 'export const added = 1;\n');
    git(sandbox, 'add', 'laws/demo/new.ts');
    writeFileSync(join(sandbox, 'laws/demo/new.ts'), 'export const added = 2;\n');
    assert.equal(session.runVerify(verify).ok, true);
    const first = session.freezeCandidate();
    assert.equal(first.baseCommit, baseCommit);
    assert.equal(git(sandbox, 'rev-parse', 'HEAD'), baseCommit);
    const reviewed = session.exportForReview(first);
    assert.equal(session.exportForReview(first).candidateCommit, reviewed.candidateCommit);
    assert.deepEqual(candidateIdentity(sandbox, baseCommit, reviewed.candidateCommit), first);
    assert.equal(candidateDiff(sandbox, baseCommit, reviewed.candidateCommit), reviewed.diffText);
    assert.match(reviewed.diffText, /added = 2/);
    assert.deepEqual(reviewed.changedFiles, ['laws/demo/new.ts']);
    assert.equal(git(sandbox, 'rev-parse', 'HEAD'), baseCommit);
    const bundle = join(root, 'review.bundle');
    writeFileSync(bundle, Buffer.from(reviewed.bundleBase64, 'base64'));
    assert.match(git(repoDir, 'bundle', 'list-heads', bundle), new RegExp(reviewed.candidateCommit));
    git(repoDir, 'bundle', 'verify', bundle);
    git(repoDir, 'fetch', '--force', bundle, 'HEAD:refs/heads/review-import-test');
    assert.equal(git(repoDir, 'rev-parse', 'refs/heads/review-import-test'), reviewed.candidateCommit);

    // A direct edit after freeze cannot inherit the previous verification.
    writeFileSync(join(sandbox, 'laws/demo/new.ts'), 'export const added = 3;\n');
    assert.equal(session.needsVerification(), true);
    assert.throws(() => session.freezeCandidate(), /changed after verification/);
    assert.equal(session.commitAndFinalize({ commitMessage: 'stale', expectedIdentity: first }).ok, false);
    assert.equal(git(sandbox, 'rev-parse', 'HEAD'), baseCommit);
    assert.equal(session.runVerify(verify).ok, true);
    const second = session.freezeCandidate();
    assert.notDeepEqual(second, first);
    assert.throws(() => session.exportForReview(first), /differs from reviewed candidate/);
    const revised = session.exportForReview(second);
    assert.notEqual(revised.candidateCommit, reviewed.candidateCommit);
    assert.equal(git(sandbox, 'rev-parse', 'HEAD'), baseCommit);

    // A passing command that edits its own candidate source is not evidence for the new tree.
    writeFileSync(join(sandbox, 'tests/verify.mjs'),
      "require('fs').writeFileSync('tests/verify.mjs', 'process.exit(0);\\n');\n");
    const rewriting = { cmd: 'node', args: ['tests/verify.mjs'] };
    assert.equal(session.runVerify(rewriting).ok, false);
    assert.throws(() => session.freezeCandidate(), /no passing verification/);
    writeFileSync(join(sandbox, 'laws/demo/new.ts'), 'export const added = 4;\n');
    assert.equal(session.runVerify(verify).ok, true);
    const third = session.freezeCandidate();
    assert.notDeepEqual(third, second);

    // Renames and deletions change the tree identity and canonical diff.
    git(sandbox, 'mv', 'laws/demo/base.ts', 'laws/demo/moved.ts');
    assert.equal(session.runVerify(verify).ok, true);
    const moved = session.freezeCandidate();
    assert.notDeepEqual(moved, third);
    assert.equal(session.exportForReview(moved).diffText.includes('deleted file mode'), true);
    rmSync(join(sandbox, 'laws/demo/moved.ts'));
    assert.equal(session.runVerify(verify).ok, true);
    assert.notDeepEqual(session.freezeCandidate(), moved);

    // The accepted snapshot is exactly the committed candidate.
    const accepted = session.freezeCandidate();
    const final = session.commitAndFinalize({ commitMessage: 'accepted', expectedIdentity: accepted });
    assert.equal(final.ok, true, final.error);
    assert.deepEqual(candidateIdentity(sandbox, baseCommit, final.candidateCommit), accepted);
    assert.equal(readFileSync(join(repoDir, 'laws/demo/base.ts'), 'utf8'), 'export const value = 1;\n');
  } finally {
    session.close();
  }
  assert.throws(() => candidateIdentity(repoDir, 'HEAD', baseCommit), /Invalid Git commit SHA/);
  console.log('[PASS] Candidate freeze, verification binding, review export and final commit identity');
} finally {
  rmSync(root, { recursive: true, force: true });
}
