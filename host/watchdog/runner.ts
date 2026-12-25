import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildChildConfigEnv, envOrConfig, POLITY_CONFIG, resolveConfigPath } from '../../config.js';
import { loadOrCreateSigningKey } from '../physics/signing.js';
import { readMirrorToken } from './git-ops.js';
import { PolityWatchdog } from './index.js';
import { WatchdogIpcServer } from './ipc.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function resolveRuntimeIds(): { uid?: number; gid?: number } {
  const user = envOrConfig('POLITY_RUNTIME_USER', POLITY_CONFIG.runtime.user);
  if (!user) return {};
  try {
    const uid = Number(execFileSync('id', ['-u', user], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
    const gid = Number(execFileSync('id', ['-g', user], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
    if (Number.isInteger(uid) && Number.isInteger(gid)) return { uid, gid };
  } catch (error) {
    // Only fatal if explicitly requested via env; gracefully skip on local dev machines without `polity-runtime` user.
    if (process.env.POLITY_RUNTIME_USER?.trim()) {
      console.error(`[watchdog:runner] FATAL: Failed to resolve POLITY_RUNTIME_USER "${user}": ${String(error)}`);
      process.exit(1);
    }
    return {};
  }
  return {};
}

function main(): void {
  const repoDir = resolveConfigPath(process.env.POLITY_REPO_DIR, POLITY_CONFIG.runtime.repoDir, REPO_ROOT);
  const runtimeRootDir = resolveConfigPath(
    process.env.POLITY_RUNTIME_ROOT,
    POLITY_CONFIG.runtime.runtimeRoot,
    resolve(REPO_ROOT, 'polity-runtime'),
  );
  const signingKeyPath = resolveConfigPath(
    process.env.POLITY_SIGNING_KEY_PATH,
    POLITY_CONFIG.runtime.signingKeyPath,
    join(runtimeRootDir, 'keys', 'signing.key'),
  );
  const signingKey = loadOrCreateSigningKey({ keyFilePath: signingKeyPath });
  const socketPath = process.env.POLITY_WATCHDOG_SOCK?.trim() || join(runtimeRootDir, 'watchdog.sock');

  const ids = resolveRuntimeIds();
  const explicitMirrorRemote = process.env.POLITY_PUBLIC_MIRROR_REMOTE?.trim();
  const mirrorRemote = explicitMirrorRemote || (readMirrorToken() ? POLITY_CONFIG.mirror.remote : undefined);

  const watchdog = new PolityWatchdog({
    repoDir,
    runtimeRootDir,
    signingKey,
    entryRelPath: 'host/boot.ts',
    publicMirrorRemote: mirrorRemote,
    publicMirrorBranch: envOrConfig('POLITY_PUBLIC_MIRROR_BRANCH', POLITY_CONFIG.mirror.branch) || 'main',
    autoDeployWorker: process.env.POLITY_AUTO_DEPLOY_WORKER === '1',
    childUid: ids.uid,
    childGid: ids.gid,
  });

  if (!watchdog.readState()) {
    const state = watchdog.initializeGenesis();
    console.log(`[watchdog:runner] Initialized Genesis slot=${state.activeSlot} version=${state.activeVersion ?? 'v1.0.0'} commit=${state.activeCommit}`);
  } else {
    const state = watchdog.readState()!;
    console.log(`[watchdog:runner] Resuming active slot=${state.activeSlot} version=${state.activeVersion ?? 'v1.0.0'} commit=${state.activeCommit}`);
    watchdog.retryPendingMirrorSync(true);
  }

  // Start Privileged IPC Signer & Enactment Server.
  // Watchdog stores verified Observer actions strictly in its own 0600 `verified-actions.jsonl`
  // inside `runtimeRootDir` and NEVER opens child-owned `polity.sqlite` as root!
  const ipcServer = new WatchdogIpcServer({
    socketPath,
    watchdog,
    storage: null,
    signingKey,
    applicationId: envOrConfig('DISCORD_CLIENT_ID', POLITY_CONFIG.discord.clientId),
    observerRoleId: envOrConfig('POLITY_OBSERVER_ROLE_ID', POLITY_CONFIG.discord.observerRoleId) || null,
    internalChannelId: envOrConfig('POLITY_INTERNAL_CHANNEL_ID', POLITY_CONFIG.discord.internalChannelId) || null,
    socketMode: 0o660,
    socketGid: ids.gid,
  });
  console.log(`[watchdog:runner] Privileged IPC socket listening at ${socketPath}`);

  if (ids.uid !== undefined && ids.gid !== undefined) {
    console.log(`[watchdog:runner] Dropping child slot privileges to uid=${ids.uid} gid=${ids.gid}`);
  }

  let forwardedOpenAiKey: string | undefined;
  if (ids.uid !== undefined && !process.env.OPENAI_API_KEY && process.env.CREDENTIALS_DIRECTORY) {
    try {
      forwardedOpenAiKey = readFileSync(join(process.env.CREDENTIALS_DIRECTORY, 'openai-api-key'), 'utf8').trim();
    } catch {
      // Ignore if credential is absent.
    }
  }

  watchdog.watchAndRunActiveProcess({
    pollIntervalMs: Number(process.env.POLITY_WATCHDOG_POLL_MS ?? POLITY_CONFIG.runtime.watchdogPollMs),
    crashGraceMs: Number(process.env.POLITY_WATCHDOG_CRASH_GRACE_MS ?? POLITY_CONFIG.runtime.watchdogCrashGraceMs),
    exitOnCrashLoop: true,
    childUid: ids.uid,
    childGid: ids.gid,
    stripSecretsFromChild: true,
    env: {
      ...buildChildConfigEnv(),
      POLITY_REPO_DIR: repoDir,
      POLITY_RUNTIME_ROOT: runtimeRootDir,
      POLITY_WATCHDOG_SOCK: socketPath,
      ...(forwardedOpenAiKey ? { OPENAI_API_KEY: forwardedOpenAiKey } : {}),
    },
    onTransition: (ev) => {
      console.log(`[watchdog:runner] Slot transition kind=${ev.kind} slot=${ev.slot} commit=${ev.commit}${ev.reason ? ` reason=${ev.reason}` : ''}`);
    },
  });

  const stop = (sig: string) => {
    console.log(`[watchdog:runner] ${sig} received; stopping active slot and IPC cleanly.`);
    void watchdog
      .stopAll(10_000)
      .then(() => ipcServer.close())
      .finally(() => {
        process.exit(0);
      });
  };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));
}

main();
