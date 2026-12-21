import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { GateRequest, GateVerdict } from '../physics/types.js';

export interface IsolatedGateOptions {
  readonly request: GateRequest;
  readonly signingKey: string;
  readonly tsxBinPath?: string;
  readonly timeoutMs?: number;
}

function failClosed(reason: string): GateVerdict {
  return {
    approved: false,
    tier: 'forbidden',
    reason,
    changedFiles: [],
    tally: { approve: 0, reject: 0, voterIds: [] },
    checks: [{ name: 'isolated_gate_runner', passed: false, detail: reason }],
    requiresPostVetoWindowMs: 0,
  };
}

/**
 * Physically isolates and runs ONLY the currently active commit H_old's
 * `constitution/amendment.ts` to judge whether transition `H_old -> H_new`
 * is constitutionally legal.
 *
 * Security invariants:
 * - Neither `H_new` nor ANY file under `laws/` is extracted or importable in the gate process.
 * - `POLITY_SIGNING_KEY` is provided only to this isolated child process so it can
 *   verify physical gateway HMAC signatures on Observer actions.
 * - Fails closed on any crash, timeout, non-zero exit, or malformed output.
 */
export function runIsolatedConstitutionalGate(options: IsolatedGateOptions): GateVerdict {
  const { request, signingKey } = options;
  const repoDir = resolve(request.repoDir);
  const isolateDir = mkdtempSync(join(tmpdir(), 'polity-constitution-gate-'));

  try {
    // 1. Extract ONLY `constitution/` from H_old via git archive directly to disk (zero RAM buffer cap).
    //    No `laws/`, no `H_new`, no working tree files ever enter `isolateDir`.
    const tarPath = join(isolateDir, 'constitution.tar');
    execFileSync('git', ['archive', '--format=tar', `--output=${tarPath}`, request.oldCommit, 'constitution'], {
      cwd: repoDir,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    execFileSync('tar', ['-xf', tarPath, '-C', isolateDir]);
    rmSync(tarPath, { force: true });

    // Minimal package.json with `"type": "module"` so Node executes ESM .ts cleanly inside isolation.
    writeFileSync(
      join(isolateDir, 'package.json'),
      JSON.stringify({ name: 'polity-isolated-gate', private: true, type: 'module' }),
      'utf8',
    );

    const amendmentEntry = join(isolateDir, 'constitution', 'amendment.ts');
    if (!existsSync(amendmentEntry)) {
      return failClosed(`H_old (${request.oldCommit}) is missing constitution/amendment.ts`);
    }

    const requestPath = join(isolateDir, 'gate-request.json');
    writeFileSync(requestPath, JSON.stringify({ ...request, repoDir }), 'utf8');

    // Resolve tsx loader from host node_modules (zero dependency on candidate commit's packages).
    const tsxImport =
      options.tsxBinPath ??
      (existsSync(join(repoDir, 'node_modules', 'tsx', 'dist', 'loader.mjs'))
        ? join(repoDir, 'node_modules', 'tsx', 'dist', 'loader.mjs')
        : 'tsx');

    const child = spawnSync(
      process.execPath,
      ['--import', tsxImport, amendmentEntry, '--gate', requestPath],
      {
        cwd: isolateDir,
        encoding: 'utf8',
        timeout: options.timeoutMs ?? 30_000,
        maxBuffer: 8 * 1024 * 1024,
        env: {
          PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
          HOME: isolateDir,
          TMPDIR: isolateDir,
          NODE_ENV: 'production',
          POLITY_GATE_MODE: '1',
          POLITY_SIGNING_KEY: signingKey,
        },
      },
    );

    if (child.error) {
      return failClosed(`Gate process failed to start: ${child.error.message}`);
    }
    if (child.status !== 0) {
      const detail = (child.stderr || child.stdout || `exit code ${child.status}`).trim().slice(0, 600);
      return failClosed(`Gate process exited non-zero (${child.status}): ${detail}`);
    }

    const rawOut = (child.stdout ?? '').trim();
    const lastLine = rawOut.split('\n').filter(Boolean).at(-1) ?? '';
    let parsed: unknown;
    try {
      parsed = JSON.parse(lastLine);
    } catch {
      return failClosed(`Gate emitted invalid JSON: ${rawOut.slice(0, 400)}`);
    }

    if (!parsed || typeof parsed !== 'object' || typeof (parsed as GateVerdict).approved !== 'boolean') {
      return failClosed('Gate JSON missing boolean `approved` field');
    }

    return parsed as GateVerdict;
  } catch (error) {
    return failClosed(`Isolated gate error: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    rmSync(isolateDir, { recursive: true, force: true });
  }
}
