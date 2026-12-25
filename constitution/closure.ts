import { execFileSync } from 'node:child_process';
import type { ConstitutionalGateCheck } from './types.js';

/**
 * Constitutional Closure Verifier (`constitution/closure.ts`).
 *
 * Enforces that every file under `constitution/**` ONLY imports `node:*` built-ins
 * or sibling `./*` files inside `constitution/`, with ZERO outward imports or
 * non-literal dynamic imports.
 */

const IMPORT_PATTERN =
  /(?:^|[\s;])(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|(?:import|require)\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/gm;
const DYNAMIC_NON_LITERAL_IMPORT_PATTERN = /\b(?:import|require)\s*\(\s*(?!['"`][^'"`${}]+['"`]\s*\))[^)]+\)/g;

/**
 * State-machine comment stripper preserving single/double/template string literals
 * so string values like `"/*"` or `'constitution/**'` never mask real imports.
 */
export function stripCommentsPreservingStrings(source: string): string {
  let out = '';
  let i = 0;
  const n = source.length;
  let state: 'code' | 'single' | 'double' | 'template' | 'line_comment' | 'block_comment' = 'code';

  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1] ?? '';
    if (state === 'code') {
      if (ch === '/' && next === '/') {
        state = 'line_comment';
        i += 2;
      } else if (ch === '/' && next === '*') {
        state = 'block_comment';
        i += 2;
      } else if (ch === "'") {
        state = 'single';
        out += ch;
        i += 1;
      } else if (ch === '"') {
        state = 'double';
        out += ch;
        i += 1;
      } else if (ch === '`') {
        state = 'template';
        out += ch;
        i += 1;
      } else {
        out += ch;
        i += 1;
      }
    } else if (state === 'line_comment') {
      if (ch === '\n') {
        state = 'code';
        out += '\n';
      }
      i += 1;
    } else if (state === 'block_comment') {
      if (ch === '*' && next === '/') {
        state = 'code';
        out += ' ';
        i += 2;
      } else {
        if (ch === '\n') out += '\n';
        i += 1;
      }
    } else if (state === 'single') {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += source[i + 1]!;
        i += 2;
      } else {
        if (ch === "'") state = 'code';
        i += 1;
      }
    } else if (state === 'double') {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += source[i + 1]!;
        i += 2;
      } else {
        if (ch === '"') state = 'code';
        i += 1;
      }
    } else {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += source[i + 1]!;
        i += 2;
      } else {
        if (ch === '`') state = 'code';
        i += 1;
      }
    }
  }
  return out;
}

function runGit(repoDir: string, args: readonly string[]): string {
  return execFileSync('git', args, {
    cwd: repoDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  }).trim();
}

/**
 * Pure closure check over an explicit list of `{ path, source }` constitutional files.
 * Shared by both committed-commit verification (`verifyConstitutionalClosure`) and
 * working-tree sandbox checks (`host/watchdog/dev-env.ts`).
 */
export function checkConstitutionalClosureSources(
  entries: readonly { readonly path: string; readonly source: string }[],
): { readonly ok: boolean; readonly detail: string } {
  const files = entries.map((e) => e.path);
  if (files.length === 0) {
    return { ok: false, detail: 'constitution/ contains no executable files' };
  }
  if (!files.includes('constitution/amendment.ts')) {
    return { ok: false, detail: 'constitution/amendment.ts cannot be deleted' };
  }

  const violations: string[] = [];
  for (const entry of entries) {
    const stripped = stripCommentsPreservingStrings(entry.source);
    IMPORT_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = IMPORT_PATTERN.exec(stripped)) !== null) {
      const spec = match[1] ?? match[2] ?? '';
      if (!spec) continue;
      if (spec.startsWith('node:')) continue;
      if (spec.startsWith('./') && !spec.includes('..')) continue;
      violations.push(`${entry.path} imports forbidden module "${spec}"`);
    }
    DYNAMIC_NON_LITERAL_IMPORT_PATTERN.lastIndex = 0;
    if (DYNAMIC_NON_LITERAL_IMPORT_PATTERN.test(stripped)) {
      violations.push(`${entry.path} uses non-literal dynamic import/require`);
    }
  }

  if (violations.length > 0) {
    return {
      ok: false,
      detail: `Closure violation: ${violations.slice(0, 5).join('; ')}`,
    };
  }
  return {
    ok: true,
    detail: `Verified ${files.length} constitutional files (zero outward or external imports)`,
  };
}

export function verifyConstitutionalClosure(repoDir: string, commit: string): ConstitutionalGateCheck {
  let filesRaw = '';
  try {
    filesRaw = runGit(repoDir, ['ls-tree', '-r', '--name-only', commit, 'constitution']);
  } catch (error) {
    return {
      name: 'constitutional_closure',
      passed: false,
      detail: `Failed to list constitution/ at ${commit}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const files = filesRaw.split('\n').map((s) => s.trim()).filter((f) => /\.(ts|js|mjs)$/.test(f));
  const entries = files.map((file) => ({ path: file, source: runGit(repoDir, ['show', `${commit}:${file}`]) }));
  const checked = checkConstitutionalClosureSources(entries);
  return {
    name: 'constitutional_closure',
    passed: checked.ok,
    detail: checked.detail,
  };
}
