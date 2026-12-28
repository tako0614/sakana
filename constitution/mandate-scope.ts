import { execFileSync } from 'node:child_process';
import { posix } from 'node:path';
import { stripCommentsPreservingStrings } from './closure.js';

/** Files whose edits can change the citizen mandate or the review that binds it. */
export const MANDATE_PROTECTED_PATHS: readonly string[] = [
  'laws/democracy/api.ts',
  'laws/democracy/ballot-agent.ts',
  'laws/democracy/ballot-evaluation.ts',
  'laws/democracy/ballot-math.ts',
  'laws/democracy/ballot.ts',
  'laws/democracy/index.ts',
  'laws/democracy/memory.ts',
  'laws/democracy/store.ts',
  'laws/society/archive/api.ts',
  'laws/society/archive/index.ts',
  'laws/governance/assessment-sources.ts',
  'laws/governance/court.ts',
  'laws/governance/court-intake.ts',
  'laws/governance/policy-context.ts',
  'laws/governance/petition-visibility.ts',
  'laws/governance/policy-store.ts',
  'laws/governance/society-records.ts',
  'laws/governance/submission-gate.ts',
  'laws/governance/brake.ts',
  'laws/governance/mandate.ts',
  'laws/governance/discussion-read.ts',
  'laws/governance/review-evidence.ts',
  'laws/index.ts',
  'laws/shared/discord.ts',
  'laws/shared/polity-utils.ts',
  'laws/shared/agent-loop.ts',
  'laws/shared/charter-text.ts',
  'laws/shared/investigate-tools.ts',
  'laws/shared/japan-law-tools.ts',
  'tests/check-activation-boundary.mjs',
  'tests/check-agentic-ballot.mjs',
  'tests/check-all-gaps-filled.mjs',
  'tests/check-assessment-correction.mjs',
  'tests/check-archive-evidence.mjs',
  'tests/check-constitution-and-watchdog.mjs',
  'tests/check-context-democracy-benchmark.mjs',
  'tests/check-candidate-freeze.mjs',
  'tests/check-conversation-memory.mjs',
  'tests/check-court-access.mjs',
  'tests/check-court-native.mjs',
  'tests/check-court-privacy.mjs',
  'tests/check-democracy-evidence.mjs',
  'tests/check-dev-env-and-tier3.mjs',
  'tests/check-history-coverage.mjs',
  'tests/check-impact-context.mjs',
  'tests/check-mandate-scope.mjs',
  'tests/check-mandate-review.mjs',
  'tests/check-mandate-replay.mjs',
  'tests/check-membership-boundary.mjs',
  'tests/check-memory-archive.mjs',
  'tests/check-policy-context.mjs',
  'tests/check-society-records.mjs',
  'tests/check-polity-complete.mjs',
  'tests/check-polity-e2e.mjs',
  'tests/check-resilience-and-hardening.mjs',
  'tests/check-review-electorate.mjs',
  'tests/check-rehearse-public-memory.mjs',
  'tests/check-review-tests.mjs',
  'tests/check-review-worker.mjs',
  'tests/check-security-and-rules.mjs',
  'tests/check-stability.mjs',
  'tests/trusted-watchdog.mjs',
  'tests/citizen-mandate.mjs',
  'tests/native-storage.mjs',
  'tests/public-memory.mjs',
];

// These roots feed the final ballot or the public-memory acquisition used by it.
// Following all governance imports would promote proposal presentation modules.
const DEPENDENCY_ROOTS = [
  'laws/democracy/index.ts',
  'laws/democracy/ballot.ts',
  'laws/democracy/ballot-evaluation.ts',
  'laws/democracy/store.ts',
  'laws/democracy/memory.ts',
  'laws/society/archive/index.ts',
  'laws/governance/court.ts',
] as const;

const IMPORT_PATTERN =
  /(?:^|[\s;])(?:import|export)\s+(?:[^'"`]*?\s+from\s+)?['"]([^'"\n]+)['"]|(?:import|require)\s*\(\s*(['"`])([^'"`]+)\2\s*\)/gm;
const NON_LITERAL_DYNAMIC_IMPORT = /\b(?:import|require)\s*\(\s*(?!['"`][^'"`$]*['"`]\s*\))[^)]*\)/g;

function git(repoDir: string, args: readonly string[]): string {
  return execFileSync('git', args, {
    cwd: repoDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
}

function resolveLocalImport(from: string, spec: string, files: ReadonlySet<string>): string | null {
  if (/[?#\\\u0000-\u001f]/.test(spec)) return null;
  const target = posix.normalize(posix.join(posix.dirname(from), spec));
  if (target === '..' || target.startsWith('../') || target.startsWith('/')) return null;
  const candidates = [target];
  if (/\.(?:m?js|jsx)$/.test(target)) {
    const stem = target.replace(/\.(?:m?js|jsx)$/, '');
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mjs`);
  } else if (!posix.extname(target)) {
    candidates.push(`${target}.ts`, `${target}.tsx`, `${target}.js`, `${target}.mjs`, `${target}/index.ts`, `${target}/index.js`);
  }
  return candidates.find((candidate) => files.has(candidate)) ?? null;
}

function dependenciesAt(repoDir: string, commit: string): Set<string> {
  const files = new Set(git(repoDir, ['ls-tree', '-r', '--name-only', '-z', commit]).split('\0').filter(Boolean));
  const reached = new Set<string>();
  const pending: string[] = DEPENDENCY_ROOTS.filter((file) => files.has(file));
  while (pending.length) {
    const path = pending.pop()!;
    if (reached.has(path)) continue;
    reached.add(path);
    // Most constitutional paths can be stopped at their existing Tier 3 rule.
    // Continue through archive engines, since their data-acquisition helpers
    // can in turn import a lower-tier law module.
    if (/^(?:constitution|host|scripts)\//.test(path) || path === 'config.ts') continue;
    const source = stripCommentsPreservingStrings(git(repoDir, ['show', `${commit}:${path}`]));
    // Engine loaders are already Tier 3; a computed driver name in one cannot
    // hide a lower-tier source dependency. Evaluator/court code must be static.
    if (!path.startsWith('engines/') && NON_LITERAL_DYNAMIC_IMPORT.test(source)) {
      throw new Error(`${path} uses a non-literal dynamic import/require at ${commit.slice(0, 12)}`);
    }
    NON_LITERAL_DYNAMIC_IMPORT.lastIndex = 0;
    IMPORT_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = IMPORT_PATTERN.exec(source)) !== null) {
      if (/\b(?:import|export)\s+type\b/.test(match[0])) continue;
      const spec = match[1] ?? match[3] ?? '';
      if (!spec.startsWith('.')) continue;
      const target = resolveLocalImport(path, spec, files);
      if (!target) throw new Error(`${path} has unresolved local import ${JSON.stringify(spec)} at ${commit.slice(0, 12)}`);
      pending.push(target);
    }
  }
  return reached;
}

/** Check both trees so removing or adding an evaluator dependency cannot lower the tier. */
export function checkMandateScope(
  repoDir: string,
  oldCommit: string,
  newCommit: string,
  changedFiles: readonly string[],
): { protected: boolean; invalid?: string } {
  const direct = changedFiles.some((file) => MANDATE_PROTECTED_PATHS.includes(file));
  try {
    const oldDeps = dependenciesAt(repoDir, oldCommit);
    const newDeps = dependenciesAt(repoDir, newCommit);
    return { protected: direct || changedFiles.some((file) => oldDeps.has(file) || newDeps.has(file)) };
  } catch (error) {
    return { protected: true, invalid: error instanceof Error ? error.message : String(error) };
  }
}
