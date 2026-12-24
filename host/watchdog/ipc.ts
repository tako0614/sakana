import { appendFileSync, chmodSync, chownSync, existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { createConnection, createServer, type Server } from 'node:net';
import { dirname, join } from 'node:path';
import { signHumanAction, verifyHumanAction } from '../physics/signing.js';
import type { PolityStorage } from '../physics/storage.js';
import type { GateEvidence, HumanActionPayload, SignedHumanAction } from '../physics/types.js';
import type { PolityWatchdog } from './index.js';

export interface IpcRpcRequest {
  readonly id: string;
  readonly op:
    | 'ping'
    | 'seal_discord_action'
    | 'verify_web_action'
    | 'import_proposal_bundle'
    | 'activate_proposal'
    | 'evaluate_post_veto';
  readonly payload: Record<string, unknown>;
}

export interface IpcRpcResponse {
  readonly id: string;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
}

export type LiveDiscordRoleFetcher = (guildId: string, userId: string) => Promise<string[] | null>;

const OBSERVER_ACTION_KINDS = new Set([
  'observer_vote_approve',
  'observer_vote_reject',
  'observer_rollback',
  'observer_executive_approve',
  'observer_executive_veto',
]);

async function fetchDiscordMemberRolesRest(guildId: string, userId: string, discordToken: string): Promise<string[] | null> {
  if (!discordToken) return null;
  try {
    const res = await fetch(`https://discord.com/api/v10/guilds/${encodeURIComponent(guildId)}/members/${encodeURIComponent(userId)}`, {
      method: 'GET',
      signal: AbortSignal.timeout(8_000),
      headers: { authorization: `Bot ${discordToken}` },
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { roles?: unknown };
    return Array.isArray(body.roles) ? body.roles.map(String) : [];
  } catch {
    return null;
  }
}

/**
 * Privileged Watchdog IPC Server over a Unix Domain Socket.
 * Runs EXCLUSIVELY inside the privileged Watchdog parent process (`root` / `polity-watchdog`),
 * which is the ONLY process on the host that holds `signing.key`, write access to slots/state.json,
 * and the Watchdog-only `verified-actions.jsonl` store (mode 0600, unreachable by `polity-runtime`).
 */
export class WatchdogIpcServer {
  readonly socketPath: string;
  readonly verifiedActionsPath: string;
  private readonly server: Server;
  private readonly watchdog: PolityWatchdog;
  private readonly storage: PolityStorage | null;
  private readonly signingKey: string;
  private readonly discordToken: string;
  private readonly observerRoleId: string | null;
  private readonly roleFetcher: LiveDiscordRoleFetcher;
  private readonly now: () => number;

  constructor(options: {
    readonly socketPath: string;
    readonly watchdog: PolityWatchdog;
    readonly storage?: PolityStorage | null;
    readonly signingKey: string;
    readonly discordToken?: string;
    readonly observerRoleId?: string | null;
    readonly roleFetcher?: LiveDiscordRoleFetcher;
    readonly now?: () => number;
    readonly socketMode?: number;
    readonly socketGid?: number;
  }) {
    this.socketPath = options.socketPath;
    this.watchdog = options.watchdog;
    this.storage = options.storage ?? null;
    this.signingKey = options.signingKey;
    this.discordToken = options.discordToken ?? process.env.DISCORD_TOKEN?.trim() ?? '';
    this.observerRoleId =
      options.observerRoleId !== undefined
        ? options.observerRoleId
        : (process.env.POLITY_OBSERVER_ROLE_ID ?? process.env.GOVERNANCE_OBSERVER_ROLE_ID ?? '').trim() || null;
    this.roleFetcher =
      options.roleFetcher ?? ((guildId, userId) => fetchDiscordMemberRolesRest(guildId, userId, this.discordToken));
    this.now = options.now ?? (() => Date.now());
    this.verifiedActionsPath = join(this.watchdog.runtimeRootDir, 'verified-actions.jsonl');

    mkdirSync(dirname(this.socketPath), { recursive: true });
    if (existsSync(this.socketPath)) {
      unlinkSync(this.socketPath);
    }

    const MAX_IPC_FRAME_BYTES = 16 * 1024 * 1024;
    this.server = createServer((socket) => {
      socket.on('error', () => {
        // Ignore EPIPE / ECONNRESET if client times out or disconnects mid-call.
      });
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        if (Buffer.byteLength(buffer, 'utf8') > MAX_IPC_FRAME_BYTES) {
          socket.destroy();
          return;
        }
        let idx: number;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          void this.handleLine(line).then((resp) => {
            if (!socket.destroyed && socket.writable) {
              try {
                socket.write(`${JSON.stringify(resp)}\n`);
              } catch {
                // Socket closed concurrently.
              }
            }
          });
        }
      });
    });

    this.server.on('error', (err) => {
      console.error('[watchdog:ipc] server error:', err);
    });

    this.server.listen(this.socketPath, () => {
      if (options.socketGid !== undefined) {
        try {
          const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
          chownSync(this.socketPath, uid, options.socketGid);
        } catch {
          // Ignore on non-root / unsupported filesystems.
        }
      }
      try {
        chmodSync(this.socketPath, options.socketMode ?? 0o660);
      } catch {
        // Ignore on unsupported filesystems.
      }
    });
  }

  private appendPrivilegedAction(action: SignedHumanAction): void {
    mkdirSync(dirname(this.verifiedActionsPath), { recursive: true });
    appendFileSync(this.verifiedActionsPath, `${JSON.stringify(action)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(this.verifiedActionsPath, 0o600);
    } catch {
      // Ignore on unsupported filesystems.
    }
    try {
      this.storage?.appendSignedHumanAction(action);
    } catch {
      // Shared polity.sqlite mirror is best-effort; Watchdog's 0600 file is authoritative!
    }
  }

  private listPrivilegedActions(guildId: string, targetId?: string): SignedHumanAction[] {
    const byId = new Map<string, SignedHumanAction>();
    if (existsSync(this.verifiedActionsPath)) {
      try {
        const raw = readFileSync(this.verifiedActionsPath, 'utf8');
        for (const line of raw.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const parsed = JSON.parse(trimmed) as SignedHumanAction;
            if (!parsed?.actionId || parsed.guildId !== guildId) continue;
            if (targetId && parsed.targetId !== targetId) continue;
            if (!verifyHumanAction(parsed, this.signingKey)) continue;
            byId.set(parsed.actionId, parsed);
          } catch {
            // Skip malformed line
          }
        }
      } catch {
        // Ignore read error
      }
    }
    return [...byId.values()].sort((a, b) => a.timestampMs - b.timestampMs);
  }

  private resolveAuthoritativeObserverRoleId(): string | null {
    return (
      this.observerRoleId ??
      ((process.env.POLITY_OBSERVER_ROLE_ID ?? process.env.GOVERNANCE_OBSERVER_ROLE_ID ?? '').trim() || null)
    );
  }

  private async handleLine(line: string): Promise<IpcRpcResponse> {
    let req: IpcRpcRequest;
    try {
      req = JSON.parse(line) as IpcRpcRequest;
    } catch {
      return { id: 'invalid', ok: false, error: 'Malformed JSON request' };
    }
    const id = String(req.id ?? '');
    try {
      switch (req.op) {
        case 'ping':
          return { id, ok: true, result: { pong: true, state: this.watchdog.readState() } };

        case 'seal_discord_action': {
          const raw = req.payload as unknown as Omit<HumanActionPayload, 'source'>;
          if (!raw?.actionId || !raw.guildId || !raw.actorUserId || !raw.targetId || !raw.kind) {
            return { id, ok: false, error: 'Missing required fields for seal_discord_action' };
          }
          // Security Invariant: Observer voting/veto/rollback MUST come exclusively from cryptographically
          // signed Cloudflare Web OAuth (`verify_web_action`), NEVER unsigned child IPC requests!
          if (OBSERVER_ACTION_KINDS.has(raw.kind)) {
            return {
              id,
              ok: false,
              error: 'Observer actions cannot be sealed via unsigned child IPC; use signed Web OAuth (verify_web_action)',
            };
          }
          const sealed = signHumanAction(
            {
              actionId: raw.actionId,
              kind: raw.kind,
              guildId: raw.guildId,
              actorUserId: raw.actorUserId,
              actorRoleIds: [],
              targetId: raw.targetId,
              source: 'discord',
              timestampMs: this.now(),
              data: raw.data && typeof raw.data === 'object' ? raw.data : {},
            },
            this.signingKey,
          );
          this.appendPrivilegedAction(sealed);
          return { id, ok: true, result: sealed };
        }

        case 'verify_web_action': {
          const candidate = req.payload.action as SignedHumanAction | undefined;
          if (!candidate || !verifyHumanAction(candidate, this.signingKey)) {
            return { id, ok: false, error: 'Invalid HMAC signature on Web action' };
          }
          let finalAction: SignedHumanAction = candidate;
          if (OBSERVER_ACTION_KINDS.has(candidate.kind)) {
            const fetched = await this.roleFetcher(candidate.guildId, candidate.actorUserId);
            if (fetched === null) {
              // Strictly fail-closed: Observer actions NEVER bypass live Discord REST role verification!
              return { id, ok: false, error: 'Failed to independently verify Observer roles via Discord REST API' };
            }
            const safeTs =
              typeof candidate.timestampMs === 'number' && Number.isFinite(candidate.timestampMs) && candidate.timestampMs > 0
                ? Math.min(candidate.timestampMs, this.now())
                : this.now();
            finalAction = signHumanAction(
              {
                actionId: `${candidate.actionId}:verified`,
                kind: candidate.kind,
                guildId: candidate.guildId,
                actorUserId: candidate.actorUserId,
                actorRoleIds: fetched,
                targetId: candidate.targetId,
                source: 'web_oauth',
                timestampMs: safeTs,
                data: { ...candidate.data, liveDiscordRoleVerified: true },
              },
              this.signingKey,
            );
          }
          this.appendPrivilegedAction(finalAction);
          return { id, ok: true, result: finalAction };
        }

        case 'import_proposal_bundle': {
          const proposalId = String(req.payload.proposalId ?? '');
          const baseCommit = String(req.payload.baseCommit ?? '');
          const candidateCommit = String(req.payload.candidateCommit ?? '');
          const bundleBase64 = String(req.payload.bundleBase64 ?? '');
          if (!proposalId || !baseCommit || !candidateCommit || !bundleBase64) {
            return { id, ok: false, error: 'Missing required fields for import_proposal_bundle' };
          }
          const imported = this.watchdog.importProposalBundle({
            proposalId,
            baseCommit,
            candidateCommit,
            bundleBase64,
            nowMs: this.now(),
          });
          return { id, ok: true, result: imported };
        }

        case 'activate_proposal': {
          const newCommit = String(req.payload.newCommit ?? '');
          const evidence = req.payload.evidence as GateEvidence | undefined;
          if (!newCommit || !evidence) return { id, ok: false, error: 'Missing newCommit or evidence' };
          // Enforce Watchdog-authoritative clock, proposal registration time, Observer Role ID,
          // and Watchdog-only verified action store (blocks NaN/null bypass, role spoofing & DB deletion!).
          const nowMs = this.now();
          const currentState = this.watchdog.readState();
          const recordedFirstSeen =
            this.watchdog.getProposalFirstSeenAtMs(evidence.proposalId, newCommit) ??
            this.watchdog.recordProposalSeen(evidence.proposalId, currentState?.activeCommit ?? newCommit, newCommit, nowMs);
          const rawProposed =
            typeof evidence.proposedAtMs === 'number' && Number.isFinite(evidence.proposedAtMs) && evidence.proposedAtMs > 0
              ? evidence.proposedAtMs
              : recordedFirstSeen;
          const clampedProposedAtMs = Math.max(recordedFirstSeen, Math.min(rawProposed, nowMs));
          const hostActions = this.listPrivilegedActions(evidence.guildId, evidence.proposalId);
          const authoritativeObserverRole = this.resolveAuthoritativeObserverRoleId();
          const mergedEvidence: GateEvidence = {
            ...evidence,
            proposedAtMs: clampedProposedAtMs,
            evaluatedAtMs: nowMs,
            observerRoleId: authoritativeObserverRole ?? evidence.observerRoleId ?? null,
            signedActions: hostActions,
          };
          const result = this.watchdog.activateProposal(newCommit, mergedEvidence);
          return { id, ok: true, result };
        }

        case 'evaluate_post_veto': {
          const evidence = req.payload.evidence as GateEvidence | undefined;
          if (!evidence) return { id, ok: false, error: 'Missing evidence' };
          const hostActions = this.listPrivilegedActions(evidence.guildId, evidence.proposalId);
          const authoritativeObserverRole = this.resolveAuthoritativeObserverRoleId();
          const currentState = this.watchdog.readState();
          const mergedEvidence: GateEvidence = {
            ...evidence,
            evaluatedAtMs: this.now(),
            observerRoleId: authoritativeObserverRole ?? evidence.observerRoleId ?? null,
            ...(currentState?.postVetoDeadlineMs ? { postVetoDeadlineMs: currentState.postVetoDeadlineMs } : {}),
            signedActions: hostActions,
            mode: 'post_veto_check',
          };
          const result = this.watchdog.evaluatePostVetoAndMaybeRollback(mergedEvidence);
          return { id, ok: true, result };
        }

        default:
          return { id, ok: false, error: `Unknown IPC op: ${String(req.op)}` };
      }
    } catch (error) {
      return { id, ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  close(): Promise<void> {
    return new Promise((resolveClose) => {
      this.server.close(() => {
        try {
          if (existsSync(this.socketPath)) unlinkSync(this.socketPath);
        } catch {
          // ignore
        }
        resolveClose();
      });
    });
  }
}

/**
 * Unprivileged Child IPC Client.
 * Used by `slot-a`/`slot-b` (`host/boot.ts`) when running without `POLITY_SIGNING_KEY`.
 */
export class WatchdogIpcClient {
  readonly socketPath: string;
  private seq = 0;

  constructor(socketPath: string) {
    this.socketPath = socketPath;
  }

  call<T = unknown>(op: IpcRpcRequest['op'], payload: Record<string, unknown>, timeoutMs = 30_000): Promise<T> {
    const id = `ipc-${process.pid}-${++this.seq}-${Date.now()}`;
    return new Promise<T>((resolveCall, rejectCall) => {
      const socket = createConnection(this.socketPath);
      let buffer = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          socket.destroy();
          rejectCall(new Error(`Watchdog IPC timeout (${timeoutMs}ms) for ${op}`));
        }
      }, timeoutMs);
      timer.unref?.();

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.end();
        fn();
      };

      socket.on('error', (err) => finish(() => rejectCall(err)));
      socket.on('close', () => finish(() => rejectCall(new Error(`Watchdog IPC connection closed prematurely for ${op}`))));
      socket.on('connect', () => {
        const req: IpcRpcRequest = { id, op, payload };
        socket.write(`${JSON.stringify(req)}\n`);
      });
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        const idx = buffer.indexOf('\n');
        if (idx < 0) return;
        const line = buffer.slice(0, idx).trim();
        try {
          const resp = JSON.parse(line) as IpcRpcResponse;
          if (resp.ok) finish(() => resolveCall(resp.result as T));
          else finish(() => rejectCall(new Error(resp.error ?? `IPC ${op} failed`)));
        } catch (err) {
          finish(() => rejectCall(err instanceof Error ? err : new Error(String(err))));
        }
      });
    });
  }
}
