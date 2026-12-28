import { runCandidate } from './isolation.js';
import { execFileSync } from 'node:child_process';
import { chownSync, closeSync, existsSync, fsyncSync, mkdtempSync, openSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildSanitizedSandboxEnv } from './dev-env.js';

/**
 * Watchdog Slot Verification, Atomic State Persistence & Worker Deploy (`host/watchdog/slot-ops.ts`).
 *
 * Isolates all slot-level verification and deployment side effects cleanly from the
 * core `PolityWatchdog` state coordinator and `WatchdogProcessSupervisor`.
 */

export function writeAtomicJsonFile(destPath: string, data: unknown): void {
  const tmp = `${destPath}.tmp.${process.pid}.${randomUUID()}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { flush: true });
    renameSync(tmp, destPath);
    const dirFd = openSync(dirname(destPath), 'r');
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  } finally {
    rmSync(tmp, { force: true });
  }
}

function maybeChownScratch(scratch: string, uid?: number, gid?: number): boolean {
  const dropPrivileges =
    uid !== undefined &&
    gid !== undefined &&
    typeof process.getuid === 'function' &&
    process.getuid() === 0;
  if (dropPrivileges) {
    try {
      chownSync(scratch, uid!, gid!);
      chownSync(join(scratch, 'tmp'), uid!, gid!);
      chownSync(join(scratch, 'home'), uid!, gid!);
    } catch {
      // Best-effort chown on temp scratch dir
    }
  }
  return dropPrivileges;
}

export function verifySlotTypecheck(options: {
  readonly repoDir: string;
  readonly slotDir: string;
  readonly changedFiles: readonly string[];
  readonly childUid?: number;
  readonly childGid?: number;
}): { ok: boolean; detail: string } {
  const { repoDir, slotDir, changedFiles, childUid, childGid } = options;
  const tscBin = join(repoDir, 'node_modules', '.bin', 'tsc');
  if (!existsSync(join(slotDir, 'tsconfig.json')) || !existsSync(tscBin)) {
    return { ok: true, detail: 'No tsconfig.json/tsc available in slot; skipped' };
  }
  const scratch = mkdtempSync(join(tmpdir(), 'polity-tsc-'));
  try {
    const env = buildSanitizedSandboxEnv(slotDir, scratch);
    const dropPrivileges = maybeChownScratch(scratch, childUid, childGid);
    runCandidate(tscBin, ['-p', 'tsconfig.json', '--noEmit'], {
      cwd: slotDir, readOnly: true, dependencyRoot: repoDir,
      encoding: 'utf8',
      timeout: 45_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
      ...(dropPrivileges ? { uid: childUid, gid: childGid } : {}),
    });
    if (affectsWorker(changedFiles) && existsSync(join(slotDir, 'worker', 'tsconfig.json'))) {
      const hostWorkerModules = join(repoDir, 'worker', 'node_modules');
      const slotWorkerModules = join(slotDir, 'worker', 'node_modules');
      if (existsSync(hostWorkerModules) && !existsSync(slotWorkerModules)) {
        symlinkSync(hostWorkerModules, slotWorkerModules, 'dir');
      }
      runCandidate(tscBin, ['-p', 'worker/tsconfig.json', '--noEmit'], {
        cwd: slotDir, readOnly: true, dependencyRoot: repoDir,
        encoding: 'utf8',
        timeout: 45_000,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
        ...(dropPrivileges ? { uid: childUid, gid: childGid } : {}),
      });
    }
    return { ok: true, detail: 'Slot TypeScript check passed' };
  } catch (error: unknown) {
    const e = error as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
    return {
      ok: false,
      detail: `${String(e.stdout ?? '')}\n${String(e.stderr ?? '')}\n${e.message ?? ''}`.trim().slice(0, 600),
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function verifySlotBootHealth(options: {
  readonly repoDir: string;
  readonly slotDir: string;
  readonly entryRelPath: string;
  readonly timeoutMs: number;
  readonly childUid?: number;
  readonly childGid?: number;
}): { ok: boolean; detail: string } {
  const { repoDir, slotDir, entryRelPath, timeoutMs, childUid, childGid } = options;
  const entry = join(slotDir, entryRelPath);
  if (!existsSync(entry)) return { ok: false, detail: `Missing runtime entry ${entryRelPath}` };
  const tsxImport = existsSync(join(repoDir, 'node_modules', 'tsx', 'dist', 'loader.mjs'))
    ? join(repoDir, 'node_modules', 'tsx', 'dist', 'loader.mjs')
    : 'tsx';
  const scratch = mkdtempSync(join(tmpdir(), 'polity-health-'));
  try {
    const env = { ...buildSanitizedSandboxEnv(slotDir, scratch), POLITY_HEALTH_CHECK: '1' };
    const dropPrivileges = maybeChownScratch(scratch, childUid, childGid);
    const out = runCandidate(process.execPath, ['--import', tsxImport, entry, '--health-check'], {
      cwd: slotDir, readOnly: true, dependencyRoot: repoDir,
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
      ...(dropPrivileges ? { uid: childUid, gid: childGid } : {}),
    });
    return { ok: true, detail: out.trim().slice(0, 400) || 'Health check passed' };
  } catch (error: unknown) {
    const e = error as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
    return { ok: false, detail: `${String(e.stderr ?? '')}\n${String(e.stdout ?? '')}\n${e.message ?? ''}`.trim().slice(0, 600) };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// The Worker imports the proposal state and the shared public projection.
export function affectsWorker(paths: readonly string[]): boolean {
  return paths.some(file => file.startsWith('worker/') || file === 'constitution/proposal-state.ts' ||
    file === 'laws/governance/approval-display.ts');
}

export function maybeDeployWorkerForSlot(options: {
  readonly repoDir: string;
  readonly slotDir: string;
  readonly changedFiles: readonly string[];
  readonly enabled: boolean;
}): { deployed: boolean; error?: string } {
  const { repoDir, slotDir, changedFiles, enabled } = options;
  if (!enabled || !affectsWorker(changedFiles)) return { deployed: false };
  const workerDir = join(slotDir, 'worker');
  if (!existsSync(join(workerDir, 'wrangler.jsonc'))) return { deployed: false };
  try {
    const hostWorkerModules = join(repoDir, 'worker', 'node_modules');
    const slotWorkerModules = join(workerDir, 'node_modules');
    if (existsSync(hostWorkerModules) && !existsSync(slotWorkerModules)) {
      symlinkSync(hostWorkerModules, slotWorkerModules, 'dir');
    }
    const localWrangler = join(workerDir, 'node_modules', '.bin', 'wrangler');
    const deployEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const secretKey of [
      'POLITY_SIGNING_KEY',
      'POLITY_SIGNING_KEY_PATH',
      'POLITY_PUBLIC_MIRROR_TOKEN',
      'CREDENTIALS_DIRECTORY',
      'DISCORD_TOKEN',
      'OPENAI_API_KEY',
      'DEEPSEEK_API_KEY',
      'OPENROUTER_API_KEY',
    ]) {
      delete deployEnv[secretKey];
    }
    execFileSync(existsSync(localWrangler) ? localWrangler : 'npx', existsSync(localWrangler) ? ['deploy', '--keep-vars'] : ['wrangler', 'deploy', '--keep-vars'], {
      cwd: workerDir,
      encoding: 'utf8',
      timeout: 90_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: deployEnv,
    });
    console.log(`[watchdog] Auto-deployed Cloudflare Worker from ${workerDir}`);
    return { deployed: true };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(`[watchdog] Cloudflare Worker auto-deploy failed: ${msg}`);
    return { deployed: false, error: msg.slice(0, 400) };
  }
}
