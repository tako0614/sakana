import assert from 'node:assert/strict';
import { reviewTestPlan } from '../host/watchdog/review-tests.ts';

const sets = [
  ['laws/conduct/index.ts', ['complaint', 'conduct-time', 'trial-safety', 'patrol-coverage']],
  ['laws/police/investigation.ts', ['complaint', 'conduct-time', 'investigation-evidence', 'archive-evidence', 'case-evidence']],
  ['laws/governance/planner-tools.ts', ['outcomes', 'governance-continuation', 'policy-discord', 'will-slice-audit']],
  ['engines/vex-bot/agent/tools.ts', ['vex-evidence', 'vex-capacity-audit']],
  ['host/watchdog/review-archive.ts', ['archive-evidence', 'investigation-evidence']],
];
const path = name => 'tests/check-' + name + '.mjs';
const old = new Set([...sets.flatMap(([, names]) => names), 'constitution-and-watchdog', 'context-democracy-benchmark', 'security-and-rules'].map(path));
for (const [file, names] of sets) {
  const checks = reviewTestPlan([file], old, old);
  for (const name of names) {
    assert.ok(checks.pinned.includes(path(name)), 'missing prior test for ' + file + ' ' + name);
    assert.ok(checks.scripts.includes(path(name)), 'missing candidate test for ' + file + ' ' + name);
  }
}
const missing = new Set(old);
missing.delete(path('conduct-time'));
assert.throws(() => reviewTestPlan(['laws/police/index.ts'], missing, old), /Required candidate test missing/);
const firstInstall = reviewTestPlan(['laws/police/index.ts', path('conduct-time')], old, missing);
assert.ok(firstInstall.scripts.includes(path('conduct-time')));
assert.ok(!firstInstall.pinned.includes(path('conduct-time')));
console.log('[PASS] law-only amendments run relevant current and candidate tests, including complaint and timing safeguards');
