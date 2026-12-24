import { chmodSync, chownSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { createConnection, createServer, type Server } from 'node:net';
import { dirname } from 'node:path';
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
 * which is the ONLY process on the host that holds `signing.key` and write access to slots/state.json.
 * The unprivileged slot child (`polity-runtime`) NEVER holds `signing.key` in env or disk permissions.
 */
export class WatchdogIpcServer {
  readonly socketPath: string;
  private readonly server: Server;
  private readonly watchdog: PolityWatchdog;
  private readonly storage: PolityStorage;
  private readonly signingKey: string;
  private readonly discordToken: string;
  private readonly roleFetcher: LiveDiscordRoleFetcher;
  private readonly now: () => number;

  constructor(options: {
    readonly socketPath: string;
    readonly watchdog: PolityWatchdog;
    readonly storage: PolityStorage;
    readonly signingKey: string;
    readonly discordToken?: string;
    readonly roleFetcher?: LiveDiscordRoleFetcher;
    readonly now?: () => number;
    readonly socketMode?: number;
    readonly socketGid?: number;
  }) {
    this.socketPath = options.socketPath;
    this.watchdog = options.watchdog;
    this.storage = options.storage;
    this.signingKey = options.signingKey;
    this.discordToken = options.discordToken ?? process.env.DISCORD_TOKEN?.trim() ?? '';
    this.roleFetcher =
      options.roleFetcher ?? ((guildId, userId) => fetchDiscordMemberRolesRest(guildId, userId, this.discordToken));
    this.now = options.now ?? (() => Date.now());

    mkdirSync(dirname(this.socketPath), { recursive: true });
    if (existsSync(this.socketPath)) {
      unlinkSync(this.socketPath);
    }

    const MAX_IPC_FRAME_BYTES = 16 * 1024 * 1024;
    this.server = createServer((socket) => {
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
            if (!socket.destroyed) {
              socket.write(`${JSON.stringify(resp)}\n`);
            }
          });
        }
      });
    });

    this.server.listen(this.socketPath, () => {
      try {
        if (options.socketGid !== undefined) {
          chownSync(this.socketPath, 0, options.socketGid);
        }
        chmodSync(this.socketPath, options.socketMode ?? 0o660);
      } catch {
        // Ignore on unsupported filesystems.
      }
    });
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
          // Independent host-side Discord REST verification of live GuildMember roles!
          // Untrusted child claims about `actorRoleIds` are NEVER trusted for Observer actions.
          const isObserverKind =
            raw.kind === 'observer_vote_approve' ||
            raw.kind === 'observer_vote_reject' ||
            raw.kind === 'observer_rollback' ||
            raw.kind === 'observer_executive_approve' ||
            raw.kind === 'observer_executive_veto';
          let verifiedRoles: string[] = [];
          if (isObserverKind) {
            const fetched = await this.roleFetcher(raw.guildId, raw.actorUserId);
            if (fetched === null) {
              return { id, ok: false, error: 'Failed to independently verify Discord member roles via Discord REST API' };
            }
            verifiedRoles = fetched;
          }
          const sealed = signHumanAction(
            {
              actionId: raw.actionId,
              kind: raw.kind,
              guildId: raw.guildId,
              actorUserId: raw.actorUserId,
              actorRoleIds: verifiedRoles,
              targetId: raw.targetId,
              source: 'discord',
              timestampMs: Number(raw.timestampMs || Date.now()),
              data: raw.data && typeof raw.data === 'object' ? raw.data : {},
            },
            this.signingKey,
          );
          this.storage.appendSignedHumanAction(sealed);
          return { id, ok: true, result: sealed };
        }

        case 'verify_web_action': {
          const candidate = req.payload.action as SignedHumanAction | undefined;
          if (!candidate || !verifyHumanAction(candidate, this.signingKey)) {
            return { id, ok: false, error: 'Invalid HMAC signature on Web action' };
          }
          let finalAction: SignedHumanAction = candidate;
          const isObserverKind =
            candidate.kind === 'observer_vote_approve' ||
            candidate.kind === 'observer_vote_reject' ||
            candidate.kind === 'observer_rollback' ||
            candidate.kind === 'observer_executive_approve' ||
            candidate.kind === 'observer_executive_veto';
          if (isObserverKind) {
            const fetched = await this.roleFetcher(candidate.guildId, candidate.actorUserId);
            if (fetched === null) {
              // Strictly fail-closed: Observer actions NEVER bypass live Discord REST role verification!
              return { id, ok: false, error: 'Failed to independently verify Observer roles via Discord REST API' };
            }
            finalAction = signHumanAction(
              {
                actionId: `${candidate.actionId}:verified`,
                kind: candidate.kind,
                guildId: candidate.guildId,
                actorUserId: candidate.actorUserId,
                actorRoleIds: fetched,
                targetId: candidate.targetId,
                source: 'web_oauth',
                timestampMs: candidate.timestampMs,
                data: { ...candidate.data, liveDiscordRoleVerified: true },
              },
              this.signingKey,
            );
          }
          this.storage.appendSignedHumanAction(finalAction);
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
          // Enforce Watchdog-authoritative clock & proposal registration time so an untrusted child
          // slot can NEVER backdate `proposedAtMs` or spoof `evaluatedAtMs` to bypass Tier 2/3 windows!
          const nowMs = this.now();
          const currentState = this.watchdog.readState();
          const recordedFirstSeen =
            this.watchdog.getProposalFirstSeenAtMs(evidence.proposalId, newCommit) ??
            this.watchdog.recordProposalSeen(evidence.proposalId, currentState?.activeCommit ?? newCommit, newCommit, nowMs);
          const clampedProposedAtMs = Math.max(
            recordedFirstSeen,
            Math.min(Number(evidence.proposedAtMs || recordedFirstSeen), nowMs),
          );
          // Merge strictly host-verified physical actions from storage (never rely solely on child-sent array).
          const hostActions = this.storage.listSignedHumanActions(evidence.guildId, evidence.proposalId);
          const mergedEvidence: GateEvidence = {
            ...evidence,
            proposedAtMs: clampedProposedAtMs,
            evaluatedAtMs: nowMs,
            signedActions: hostActions,
          };
          const result = this.watchdog.activateProposal(newCommit, mergedEvidence);
          return { id, ok: true, result };
        }

        case 'evaluate_post_veto': {
          const evidence = req.payload.evidence as GateEvidence | undefined;
          if (!evidence) return { id, ok: false, error: 'Missing evidence' };
          const hostActions = this.storage.listSignedHumanActions(evidence.guildId, evidence.proposalId);
          const mergedEvidence: GateEvidence = {
            ...evidence,
            evaluatedAtMs: this.now(),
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
