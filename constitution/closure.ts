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
  if (files.length === 0) {
    return { name: 'constitutional_closure', passed: false, detail: `Commit ${commit} has no constitution/ files` };
  }
  if (!files.includes('constitution/amendment.ts')) {
    return { name: 'constitutional_closure', passed: false, detail: `Commit ${commit} deleted constitution/amendment.ts` };
  }

  const violations: string[] = [];
  for (const file of files) {
    const src = runGit(repoDir, ['show', `${commit}:${file}`]);
    const stripped = stripCommentsPreservingStrings(src);
    IMPORT_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = IMPORT_PATTERN.exec(stripped)) !== null) {
      const spec = match[1] ?? match[2] ?? '';
      if (!spec) continue;
      if (spec.startsWith('node:')) continue;
      if (spec.startsWith('./') && !spec.includes('..')) continue;
      violations.push(`${file} imports forbidden module "${spec}"`);
    }
    DYNAMIC_NON_LITERAL_IMPORT_PATTERN.lastIndex = 0;
    if (DYNAMIC_NON_LITERAL_IMPORT_PATTERN.test(stripped)) {
      violations.push(`${file} uses non-literal dynamic import/require`);
    }
  }

  if (violations.length > 0) {
    return {
      name: 'constitutional_closure',
      passed: false,
      detail: `Closure violation: ${violations.slice(0, 5).join('; ')}`,
    };
  }
  return {
    name: 'constitutional_closure',
    passed: true,
    detail: `Verified ${files.length} constitutional files (zero outward or external imports)`,
  };
}
