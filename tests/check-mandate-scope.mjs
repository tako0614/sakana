import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { checkMandateScope, MANDATE_PROTECTED_PATHS } from '../constitution/mandate-scope.ts';

function git(dir, ...args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function put(dir, path, source) {
  const target = join(dir, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, source);
}

function commit(dir, message) {
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', message);
  return git(dir, 'rev-parse', 'HEAD');
}

const dir = mkdtempSync(join(tmpdir(), 'mandate-scope-'));
try {
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.name', 'Mandate Scope Test');
  git(dir, 'config', 'user.email', 'mandate-scope@sakana.local');
  put(dir, 'laws/democracy/index.ts', "import { score } from './ballot.js'; export const evaluate = score;\n");
  put(dir, 'laws/democracy/ballot.ts', "import { score } from '../shared/score.js'; export { score };\n");
  put(dir, 'laws/shared/score.ts', 'export const score = 50;\n');
  put(dir, 'laws/shared/archive-filter.ts', 'export const visible = true;\n');
  put(dir, 'laws/society/archive/index.ts', "export { visible } from '../../../engines/archive/indexer.js';\n");
  put(dir, 'engines/archive/indexer.ts', "import { visible } from '../../laws/shared/archive-filter.js'; export { visible };\n");
  put(dir, 'laws/governance/channels.ts', 'export const label = "proposal";\n');
  put(dir, 'laws/governance/court.ts', "import type { label } from './channels.js'; import { judge } from './review-helper.js'; export { judge };\n");
  put(dir, 'laws/governance/review-helper.ts', 'export const judge = true;\n');
  put(dir, 'laws/governance/proposal-panel.ts', 'export const label = "proposal";\n');
  put(dir, 'laws/society/demo/index.ts', 'export const fixture = true;\n');
  const base = commit(dir, 'base');

  for (const path of [
    'laws/democracy/index.ts', 'laws/democracy/ballot.ts',
    'laws/democracy/store.ts', 'laws/democracy/memory.ts',
    'laws/democracy/ballot-evaluation.ts', 'laws/democracy/ballot-agent.ts', 'laws/index.ts',
    'laws/society/archive/index.ts', 'laws/governance/court.ts',
    'laws/governance/discussion-read.ts', 'laws/governance/court-intake.ts', 'laws/governance/mandate.ts',
    'laws/governance/submission-gate.ts', 'tests/check-mandate-scope.mjs',
    'laws/governance/assessment-sources.ts', 'laws/governance/policy-store.ts', 'laws/governance/petition-visibility.ts',
    'laws/governance/society-records.ts', 'tests/check-rehearse-public-memory.mjs', 'tests/check-society-records.mjs',
    'tests/check-mandate-review.mjs', 'tests/check-agentic-ballot.mjs', 'tests/check-review-tests.mjs',
    'tests/check-review-electorate.mjs', 'tests/check-review-worker.mjs',
    'tests/check-candidate-freeze.mjs', 'tests/check-mandate-replay.mjs',
    'tests/check-assessment-correction.mjs', 'tests/trusted-watchdog.mjs',
  ]) {
    assert.ok(MANDATE_PROTECTED_PATHS.includes(path), `${path} must be directly protected`);
  }
  for (const path of ['laws/governance/channels.ts', 'laws/governance/proposal-panel.ts', 'laws/society/demo/index.ts']) {
    assert.ok(!MANDATE_PROTECTED_PATHS.includes(path), `${path} is not a direct mandate path`);
    assert.deepEqual(checkMandateScope(dir, base, base, [path]), { protected: false });
  }
  assert.deepEqual(checkMandateScope(dir, base, base, ['laws/democracy/index.ts']), { protected: true });
  assert.deepEqual(checkMandateScope(dir, base, base, ['laws/governance/review-helper.ts']), { protected: true });
  assert.deepEqual(checkMandateScope(dir, base, base, ['laws/shared/archive-filter.ts']), { protected: true });

  put(dir, 'laws/shared/score.ts', 'export const score = 70;\n');
  const changedDependency = commit(dir, 'change existing transitive dependency');
  assert.deepEqual(checkMandateScope(dir, base, changedDependency, ['laws/shared/score.ts']), { protected: true });

  put(dir, 'laws/shared/new-score.ts', 'export const adjust = 5;\n');
  put(dir, 'laws/democracy/ballot.ts', "import { score } from '../shared/score.js'; import { adjust } from '../shared/new-score.js'; export const total = score + adjust;\n");
  const introducedDependency = commit(dir, 'introduce evaluator dependency');
  assert.deepEqual(checkMandateScope(dir, changedDependency, introducedDependency, ['laws/shared/new-score.ts']), { protected: true });

  put(dir, 'laws/shared/eval-delegate.ts', 'export const delegate = true;\n');
  put(dir, 'laws/democracy/index.ts', "import { score } from './ballot.js'; import { delegate } from '../shared/eval-delegate.js'; export { score, delegate };\n");
  const delegatedEvaluation = commit(dir, 'delegate evaluation from law index');
  assert.deepEqual(checkMandateScope(dir, introducedDependency, delegatedEvaluation, ['laws/shared/eval-delegate.ts']), { protected: true });

  put(dir, 'laws/democracy/ballot.ts', 'export const total = 50;\n');
  put(dir, 'laws/shared/new-score.ts', 'export const adjust = 100;\n');
  const removedDependency = commit(dir, 'remove evaluator dependency and edit old dependency');
  assert.deepEqual(checkMandateScope(dir, delegatedEvaluation, removedDependency, ['laws/shared/new-score.ts']), { protected: true });

  put(dir, 'laws/governance/channels.ts', 'export const label = "revised proposal";\n');
  const uiOnly = commit(dir, 'change proposal presentation');
  assert.deepEqual(checkMandateScope(dir, removedDependency, uiOnly, ['laws/governance/channels.ts']), { protected: false });

  git(dir, 'checkout', '-q', '-b', 'dynamic', base);
  put(dir, 'laws/democracy/ballot.ts', 'export async function load(name: string) { return import(name); }\n');
  const dynamic = commit(dir, 'unknown evaluator import');
  assert.match(checkMandateScope(dir, base, dynamic, ['laws/democracy/ballot.ts']).invalid ?? '', /non-literal dynamic import/);

  git(dir, 'checkout', '-q', '-b', 'missing', base);
  put(dir, 'laws/democracy/ballot.ts', "import { score } from '../shared/missing.js'; export { score };\n");
  const missing = commit(dir, 'missing evaluator import');
  const invalid = checkMandateScope(dir, base, missing, ['laws/democracy/ballot.ts']);
  assert.equal(invalid.protected, true);
  assert.match(invalid.invalid ?? '', /unresolved local import/);
  const unreadable = checkMandateScope(dir, '0'.repeat(40), base, ['laws/governance/channels.ts']);
  assert.equal(unreadable.protected, true);
  assert.ok(unreadable.invalid);

  console.log('[PASS] mandate direct paths, old and new dependency closure, UI scope, and fail-safe imports');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
