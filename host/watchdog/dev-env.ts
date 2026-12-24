import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { scanUnifiedDiffForSecurity, type PatchSecurityScanResult } from './security-scan.js';

/**
 * Isolated, Secret-Stripped Agent Development Environment (`host/watchdog/dev-env.ts`).
 *
 * Provides the Legislator coding agent with a real, reproducible engineering toolchain
 * inside a disposable Git worktree:
 *  - Physically strips ALL production secrets/tokens from `process.env` before running code
 *  - Granular allowlisted dev checks (`typecheck`, `typecheck_worker`, `health_check`,
 *    `closure_check`, `security_scan`, domain test suites, and smart `full_verify`)
 *  - Direct TDD test runner (`runSandboxTestFile`) for running newly authored `tests/*.mjs`
 *  - Zero arbitrary shell execution (`execFileSync` only)
 */

export type SandboxDevCheckName =
  | 'typecheck'
  | 'typecheck_worker'
  | 'health_check'
  | 'closure_check'
  | 'security_scan'
  | 'test_constitution'
  | 'test_security'
  | 'test_democracy'
  | 'test_e2e'
  | 'test_complete'
  | 'test_gaps'
  | 'test_lawsite'
  | 'test_wiki'
  | 'test_agent'
  | 'full_verify';

export const SANDBOX_DEV_CHECK_NAMES: readonly SandboxDevCheckName[] = [
  'typecheck',
  'typecheck_worker',
  'health_check',
  'closure_check',
  'security_scan',
  'test_constitution',
  'test_security',
  'test_democracy',
  'test_e2e',
  'test_complete',
  'test_gaps',
  'test_lawsite',
  'test_wiki',
  'test_agent',
  'full_verify',
];

export interface DevCheckResult {
  readonly check: string;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly exitCode: number;
  readonly output: string;
}

export interface SmartFullVerifyResult {
  readonly ok: boolean;
  readonly summary: string;
  readonly checksRun: readonly DevCheckResult[];
}

export interface SandboxDevEnvInfo {
  readonly nodeVersion: string;
  readonly hasTsc: boolean;
  readonly hasWorkerTsc: boolean;
  readonly hasTsx: boolean;
  readonly secretIsolation: true;
  readonly availableChecks: readonly SandboxDevCheckName[];
  readonly editableRoots: readonly string[];
  readonly forbiddenRoots: readonly string[];
}

const SAFE_ENV_ALLOWLIST = ['LANG', 'LC_ALL', 'TERM', 'TZ', 'CI', 'COLOR', 'NO_COLOR'] as const;

const IMPORT_PATTERN =
  /(?:^|[\s;])(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/gm;

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
}

/**
 * Builds a strictly sanitized environment for executing candidate code/tests in the sandbox.
 * Physically guarantees ZERO production API keys, Discord tokens, signing keys, or Cloudflare tokens leak!
 */
export function buildSanitizedSandboxEnv(sandboxDir: string, scratchRoot: string): NodeJS.ProcessEnv {
  const tmpDir = join(scratchRoot, 'tmp');
  const homeDir = join(scratchRoot, 'home');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  const env: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENV_ALLOWLIST) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }

  const binPaths = [
    join(sandboxDir, 'node_modules', '.bin'),
    join(sandboxDir, 'worker', 'node_modules', '.bin'),
    process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
  ].filter(Boolean);

  env.PATH = binPaths.join(':');
  env.HOME = homeDir;
  env.TMPDIR = tmpDir;
  env.TEMP = tmpDir;
  env.TMP = tmpDir;
  env.NODE_ENV = 'test';
  env.POLITY_SANDBOX_DEV = '1';
  env.POLITY_DB_PATH = join(tmpDir, 'polity.sqlite');
  return env;
}

/**
 * Verifies Constitutional Closure directly on the sandbox working tree BEFORE commit:
 * every file under `constitution/**` may only import `node:*` or sibling `./*` modules.
 */
export function checkWorkingTreeConstitutionalClosure(sandboxDir: string): { readonly ok: boolean; readonly detail: string } {
  const constDir = join(sandboxDir, 'constitution');
  if (!existsSync(constDir)) {
    return { ok: false, detail: 'constitution/ directory is missing' };
  }

  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === '.git' || entry === 'node_modules') continue;
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (/\.(ts|js|mjs)$/.test(entry)) {
        files.push(relative(sandboxDir, full).replace(/\\/g, '/'));
      }
    }
  };
  walk(constDir);
  files.sort();

  if (files.length === 0) {
    return { ok: false, detail: 'constitution/ contains no executable files' };
  }
  if (!files.includes('constitution/amendment.ts')) {
    return { ok: false, detail: 'constitution/amendment.ts cannot be deleted' };
  }

  const violations: string[] = [];
  for (const rel of files) {
    const src = readFileSync(join(sandboxDir, rel), 'utf8');
    const stripped = stripComments(src);
    IMPORT_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = IMPORT_PATTERN.exec(stripped)) !== null) {
      const spec = match[1] ?? match[2] ?? '';
      if (!spec) continue;
      if (spec.startsWith('node:')) continue;
      if (spec.startsWith('./') && !spec.includes('..')) continue;
      violations.push(`${rel} imports forbidden module "${spec}"`);
    }
  }

  if (violations.length > 0) {
    return { ok: false, detail: `Closure violation: ${violations.slice(0, 5).join('; ')}` };
  }
  return { ok: true, detail: `Verified ${files.length} constitutional files (zero outward/external imports)` };
}

function resolveTsxLoaderPath(sandboxDir: string): string {
  return join(sandboxDir, 'node_modules', 'tsx', 'dist', 'loader.mjs');
}

function resolveTscPath(sandboxDir: string, preferWorker = false): string | null {
  const candidates = preferWorker
    ? [
        join(sandboxDir, 'worker', 'node_modules', '.bin', 'tsc'),
        join(sandboxDir, 'node_modules', '.bin', 'tsc'),
      ]
    : [
        join(sandboxDir, 'node_modules', '.bin', 'tsc'),
        join(sandboxDir, 'worker', 'node_modules', '.bin', 'tsc'),
      ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

function execSafeDevProcess(
  sandboxDir: string,
  scratchRoot: string,
  checkName: string,
  cmd: string,
  args: readonly string[],
  timeoutMs = 120_000,
): DevCheckResult {
  const started = Date.now();
  const env = buildSanitizedSandboxEnv(sandboxDir, scratchRoot);
  try {
    const stdout = execFileSync(cmd, args, {
      cwd: sandboxDir,
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    });
    return {
      check: checkName,
      ok: true,
      durationMs: Date.now() - started,
      exitCode: 0,
      output: stdout.trim().slice(-1600) || 'PASS',
    };
  } catch (err: unknown) {
    const e = err as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
    const combined = `${String(e.stdout ?? '')}\n${String(e.stderr ?? '')}\n${e.message ?? ''}`.trim();
    return {
      check: checkName,
      ok: false,
      durationMs: Date.now() - started,
      exitCode: typeof e.status === 'number' ? e.status : 1,
      output: combined.slice(-2400) || 'Check failed',
    };
  }
}

export function getSandboxDevEnvInfo(sandboxDir: string): SandboxDevEnvInfo {
  return {
    nodeVersion: process.version,
    hasTsc: Boolean(resolveTscPath(sandboxDir, false)),
    hasWorkerTsc: Boolean(existsSync(join(sandboxDir, 'worker', 'tsconfig.json')) && resolveTscPath(sandboxDir, true)),
    hasTsx: existsSync(resolveTsxLoaderPath(sandboxDir)),
    secretIsolation: true,
    availableChecks: SANDBOX_DEV_CHECK_NAMES,
    editableRoots: ['constitution/', 'laws/', 'worker/src/polity/', 'tests/'],
    forbiddenRoots: ['host/', '.git/', '.env', 'worker/wrangler.jsonc', 'worker/.dev.vars'],
  };
}

const SCRIPT_CHECK_MAP: Readonly<Record<string, string>> = {
  test_constitution: 'tests/check-constitution-and-watchdog.mjs',
  test_security: 'tests/check-security-and-rules.mjs',
  test_democracy: 'tests/check-context-democracy-benchmark.mjs',
  test_e2e: 'tests/check-polity-e2e.mjs',
  test_complete: 'tests/check-polity-complete.mjs',
  test_gaps: 'tests/check-all-gaps-filled.mjs',
  test_lawsite: 'scripts/check-lawsite.mjs',
  test_wiki: 'scripts/check-wiki.mjs',
  test_agent: 'scripts/check-agent-runtime.mjs',
};

/**
 * Runs a single test file inside `tests/` or `scripts/` using the secret-stripped sandbox env.
 * Enables true TDD: the agent can author a new regression test in `tests/` and execute it directly.
 */
export function runSandboxTestFile(
  sandboxDir: string,
  scratchRoot: string,
  relPath: string,
  timeoutMs = 120_000,
): DevCheckResult {
  const started = Date.now();
  const clean = String(relPath ?? '').trim().replace(/^\/+/, '').replace(/\\/g, '/');
  if (!clean || isAbsolute(clean) || clean.includes('\0') || clean.includes('..')) {
    return { check: `test_file:${clean}`, ok: false, durationMs: 0, exitCode: 1, output: 'Invalid test file path' };
  }
  const abs = resolve(sandboxDir, clean);
  const rel = relative(sandboxDir, abs).replace(/\\/g, '/');
  if (!(rel.startsWith('tests/') || rel.startsWith('scripts/')) || !/\.(mjs|ts|js)$/.test(rel)) {
    return {
      check: `test_file:${rel}`,
      ok: false,
      durationMs: 0,
      exitCode: 1,
      output: 'Test runner only executes .mjs / .ts / .js files under tests/ or scripts/',
    };
  }
  if (!existsSync(abs)) {
    return { check: `test_file:${rel}`, ok: false, durationMs: 0, exitCode: 1, output: `Test file not found: ${rel}` };
  }

  const tsxLoader = resolveTsxLoaderPath(sandboxDir);
  if (existsSync(tsxLoader)) {
    return execSafeDevProcess(sandboxDir, scratchRoot, `test_file:${rel}`, process.execPath, ['--import', tsxLoader, abs], timeoutMs);
  }
  if (rel.endsWith('.ts')) {
    return { check: `test_file:${rel}`, ok: false, durationMs: Date.now() - started, exitCode: 1, output: 'tsx loader unavailable in sandbox' };
  }
  return execSafeDevProcess(sandboxDir, scratchRoot, `test_file:${rel}`, process.execPath, [abs], timeoutMs);
}

/**
 * Runs one allowlisted named check in the sandbox dev environment.
 */
export function runNamedSandboxCheck(options: {
  readonly sandboxDir: string;
  readonly scratchRoot: string;
  readonly checkName: SandboxDevCheckName;
  readonly getLiveDiff: () => string;
  readonly getChangedFiles: () => readonly string[];
}): DevCheckResult {
  const { sandboxDir, scratchRoot, checkName } = options;
  const started = Date.now();

  if (checkName === 'closure_check') {
    const res = checkWorkingTreeConstitutionalClosure(sandboxDir);
    return { check: checkName, ok: res.ok, durationMs: Date.now() - started, exitCode: res.ok ? 0 : 1, output: res.detail };
  }

  if (checkName === 'security_scan') {
    const diff = options.getLiveDiff();
    const scan: PatchSecurityScanResult = scanUnifiedDiffForSecurity(diff);
    const detail = scan.ok
      ? 'Static security scan passed (zero forbidden primitives, secret refs, or Trojan Source chars)'
      : scan.findings.slice(0, 8).map((f) => `${f.file}:${f.line} [${f.ruleId}] ${f.detail}`).join('\n');
    return { check: checkName, ok: scan.ok, durationMs: Date.now() - started, exitCode: scan.ok ? 0 : 1, output: detail };
  }

  if (checkName === 'typecheck') {
    const tsc = resolveTscPath(sandboxDir, false);
    if (!tsc || !existsSync(join(sandboxDir, 'tsconfig.json'))) {
      return { check: checkName, ok: true, durationMs: 0, exitCode: 0, output: 'Skipped (tsconfig.json/tsc not present in minimal sandbox)' };
    }
    return execSafeDevProcess(sandboxDir, scratchRoot, checkName, tsc, ['-p', 'tsconfig.json', '--noEmit'], 120_000);
  }

  if (checkName === 'typecheck_worker') {
    const tsc = resolveTscPath(sandboxDir, true);
    if (!tsc || !existsSync(join(sandboxDir, 'worker', 'tsconfig.json'))) {
      return { check: checkName, ok: true, durationMs: 0, exitCode: 0, output: 'Skipped (worker/tsconfig.json not present)' };
    }
    return execSafeDevProcess(sandboxDir, scratchRoot, checkName, tsc, ['-p', 'worker/tsconfig.json', '--noEmit'], 120_000);
  }

  if (checkName === 'health_check') {
    const bootPath = join(sandboxDir, 'host', 'boot.ts');
    const tsxLoader = resolveTsxLoaderPath(sandboxDir);
    if (!existsSync(bootPath) || !existsSync(tsxLoader)) {
      return { check: checkName, ok: true, durationMs: 0, exitCode: 0, output: 'Skipped (host/boot.ts or tsx not present)' };
    }
    return execSafeDevProcess(sandboxDir, scratchRoot, checkName, process.execPath, ['--import', tsxLoader, bootPath, '--health-check'], 60_000);
  }

  if (checkName === 'full_verify') {
    const full = runSmartFullVerify({
      sandboxDir,
      scratchRoot,
      changedFiles: options.getChangedFiles(),
      getLiveDiff: options.getLiveDiff,
    });
    return {
      check: 'full_verify',
      ok: full.ok,
      durationMs: full.checksRun.reduce((sum, r) => sum + r.durationMs, 0),
      exitCode: full.ok ? 0 : 1,
      output: full.summary,
    };
  }

  const scriptRel = SCRIPT_CHECK_MAP[checkName];
  if (scriptRel) {
    if (!existsSync(join(sandboxDir, scriptRel))) {
      return { check: checkName, ok: false, durationMs: 0, exitCode: 1, output: `Test suite not found: ${scriptRel}` };
    }
    return runSandboxTestFile(sandboxDir, scratchRoot, scriptRel, 150_000);
  }

  return { check: String(checkName), ok: false, durationMs: 0, exitCode: 1, output: `Unknown check: ${String(checkName)}` };
}

/**
 * Plans the smart adaptive verification suite based on which areas of the repo were modified.
 */
export function planSmartVerifyChecks(
  sandboxDir: string,
  changedFiles: readonly string[],
): { readonly namedChecks: SandboxDevCheckName[]; readonly extraTestFiles: string[] } {
  const named = new Set<SandboxDevCheckName>(['security_scan']);

  if (existsSync(join(sandboxDir, 'tsconfig.json'))) {
    named.add('typecheck');
  }
  if (changedFiles.some((f) => f.startsWith('constitution/'))) {
    named.add('closure_check');
  }
  if (existsSync(join(sandboxDir, 'host', 'boot.ts'))) {
    named.add('health_check');
  }
  if (existsSync(join(sandboxDir, 'tests', 'check-constitution-and-watchdog.mjs'))) {
    named.add('test_constitution');
  }

  const touchesWorker = changedFiles.some((f) => f.startsWith('worker/'));
  if (touchesWorker) {
    if (existsSync(join(sandboxDir, 'worker', 'tsconfig.json'))) named.add('typecheck_worker');
    if (existsSync(join(sandboxDir, 'scripts', 'check-lawsite.mjs'))) named.add('test_lawsite');
    if (existsSync(join(sandboxDir, 'tests', 'check-security-and-rules.mjs'))) named.add('test_security');
    if (changedFiles.some((f) => f.startsWith('worker/src/wiki/')) && existsSync(join(sandboxDir, 'scripts', 'check-wiki.mjs'))) {
      named.add('test_wiki');
    }
  }

  if (
    changedFiles.some((f) => f.startsWith('laws/democracy/') || f.startsWith('laws/police/')) &&
    existsSync(join(sandboxDir, 'tests', 'check-context-democracy-benchmark.mjs'))
  ) {
    named.add('test_democracy');
  }

  if (
    changedFiles.some((f) => f.startsWith('laws/society/vex-bot/') || f.startsWith('laws/society/shared/')) &&
    existsSync(join(sandboxDir, 'scripts', 'check-agent-runtime.mjs'))
  ) {
    named.add('test_agent');
  }

  if (
    changedFiles.some((f) => f.startsWith('laws/society/memory-wiki/')) &&
    existsSync(join(sandboxDir, 'scripts', 'check-wiki.mjs'))
  ) {
    named.add('test_wiki');
  }

  const alreadyScheduledScripts = new Set([...named].map((c) => SCRIPT_CHECK_MAP[c]).filter(Boolean));
  const extraTestFiles = changedFiles.filter(
    (f) => f.startsWith('tests/') && /\.(mjs|ts|js)$/.test(f) && !alreadyScheduledScripts.has(f) && existsSync(join(sandboxDir, f)),
  );

  return { namedChecks: [...named], extraTestFiles };
}

/**
 * Runs the full adaptive verification gate inside the secret-stripped sandbox.
 * Stops on first failure so the Legislator agent can read the exact diagnostic and self-heal.
 */
export function runSmartFullVerify(options: {
  readonly sandboxDir: string;
  readonly scratchRoot: string;
  readonly changedFiles: readonly string[];
  readonly getLiveDiff: () => string;
}): SmartFullVerifyResult {
  const plan = planSmartVerifyChecks(options.sandboxDir, options.changedFiles);
  const results: DevCheckResult[] = [];
  let allPassed = true;

  for (const checkName of plan.namedChecks) {
    const res = runNamedSandboxCheck({
      sandboxDir: options.sandboxDir,
      scratchRoot: options.scratchRoot,
      checkName,
      getLiveDiff: options.getLiveDiff,
      getChangedFiles: () => options.changedFiles,
    });
    results.push(res);
    if (!res.ok) {
      allPassed = false;
      break;
    }
  }

  if (allPassed) {
    for (const testRel of plan.extraTestFiles) {
      const res = runSandboxTestFile(options.sandboxDir, options.scratchRoot, testRel);
      results.push(res);
      if (!res.ok) {
        allPassed = false;
        break;
      }
    }
  }

  const summaryLines = results.map(
    (r) => `[${r.ok ? 'PASS' : 'FAIL'}] ${r.check} (${r.durationMs}ms)${r.ok ? '' : `\n${r.output}`}`,
  );
  return {
    ok: allPassed,
    summary: summaryLines.join('\n').slice(-2400),
    checksRun: results,
  };
}
