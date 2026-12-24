import { appendFileSync, chmodSync, chownSync, existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { createConnection, createServer, type Server } from 'node:net';
import { dirname, join } from 'node:path';
import { POLITY_CONFIG } from '../../config.js';
import { signHumanAction, verifyHumanAction } from '../physics/signing.js';
import type { PolityStorage } from '../physics/storage.js';
import type { GateEvidence, HumanActionPayload, SignedHumanAction } from '../physics/types.js';
import type { PolityWatchdog } from './index.js';

export type WatchdogIpcOp =
  | 'ping'
  | 'seal_discord_action'
  | 'verify_discord_observer_vote'
  | 'verify_web_action'
  | 'import_proposal_bundle'
  | 'activate_proposal'
  | 'evaluate_post_veto';

export interface IpcRpcRequest {
  readonly id: string;
  readonly op: WatchdogIpcOp;
  readonly payload: Record<string, unknown>;
}

export interface IpcRpcResponse {
  readonly id: string;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
}

/**
 * Single unified privileged Watchdog transport contract used by BOTH production
 * Unix-socket IPC (`WatchdogIpcClient`) and in-process test bridges (`createInProcessWatchdogIpc`).
 */
export interface WatchdogIpcTransport {
  call<T = unknown>(op: WatchdogIpcOp, payload?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
}

export type LiveDiscordRoleFetcher = (guildId: string, userId: string) => Promise<string[] | null>;
export type LiveDiscordInteractionVerifier = (
  interactionId: string,
  interactionToken: string,
  applicationId: string,
) => Promise<{ readonly userId: string; readonly messageId?: string } | null>;
export type LiveDiscordInteractionResponder = (
  applicationId: string,
  interactionToken: string,
  content: string,
) => Promise<void>;

export interface WatchdogIpcCoreOptions {
  readonly watchdog?: PolityWatchdog | null;
  readonly storage?: PolityStorage | null;
  readonly signingKey: string;
  readonly verifiedActionsPath?: string;
  readonly discordToken?: string;
  readonly applicationId?: string;
  readonly observerRoleId?: string | null;
  readonly roleFetcher?: LiveDiscordRoleFetcher;
  readonly interactionVerifier?: LiveDiscordInteractionVerifier;
  readonly interactionResponder?: LiveDiscordInteractionResponder;
  readonly now?: () => number;
}

const OBSERVER_ACTION_KINDS = new Set([
  'observer_vote_approve',
  'observer_vote_reject',
  'observer_rollback',
  'observer_executive_approve',
  'observer_executive_veto',
]);

const DISCORD_VOTE_ACTION_KINDS = new Set(['observer_vote_approve', 'observer_vote_reject', 'observer_rollback']);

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

async function verifyDiscordInteractionRest(
  interactionId: string,
  interactionToken: string,
  applicationId: string,
  discordToken: string,
): Promise<{ readonly userId: string; readonly messageId?: string } | null> {
  if (!discordToken || !applicationId || !interactionId || !interactionToken) return null;
  try {
    // Ephemerally acknowledge the button directly from Watchdog using `with_response=true`
    // so Discord itself proves the interaction token is real and returns the true clicking userId.
    const cbRes = await fetch(
      `https://discord.com/api/v10/interactions/${encodeURIComponent(interactionId)}/${encodeURIComponent(interactionToken)}/callback?with_response=true`,
      {
        method: 'POST',
        signal: AbortSignal.timeout(8_000),
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 5, data: { flags: 64 } }),
      },
    );
    if (cbRes.ok) {
      const body = (await cbRes.json().catch(() => ({}))) as {
        resource?: {
          message?: {
            id?: string;
            interaction_metadata?: { user?: { id?: string }; interacted_message_id?: string };
          };
        };
      };
      const meta = body.resource?.message?.interaction_metadata;
      if (meta?.user?.id) {
        return { userId: String(meta.user.id), messageId: meta.interacted_message_id ? String(meta.interacted_message_id) : undefined };
      }
    }
    // Fallback: fetch the original deferred message directly from Discord webhooks endpoint
    const origRes = await fetch(
      `https://discord.com/api/v10/webhooks/${encodeURIComponent(applicationId)}/${encodeURIComponent(interactionToken)}/messages/@original`,
      {
        method: 'GET',
        signal: AbortSignal.timeout(8_000),
      },
    );
    if (!origRes.ok) return null;
    const orig = (await origRes.json()) as {
      interaction_metadata?: { user?: { id?: string }; interacted_message_id?: string };
    };
    const uid = orig.interaction_metadata?.user?.id;
    if (!uid) return null;
    return {
      userId: String(uid),
      messageId: orig.interaction_metadata?.interacted_message_id ? String(orig.interaction_metadata.interacted_message_id) : undefined,
    };
  } catch {
    return null;
  }
}

async function editDiscordInteractionReplyRest(applicationId: string, interactionToken: string, content: string): Promise<void> {
  if (!applicationId || !interactionToken) return;
  await fetch(
    `https://discord.com/api/v10/webhooks/${encodeURIComponent(applicationId)}/${encodeURIComponent(interactionToken)}/messages/@original`,
    {
      method: 'PATCH',
      signal: AbortSignal.timeout(8_000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: content.slice(0, 1900), allowed_mentions: { parse: [] } }),
    },
  ).catch(() => {});
}

/**
 * Core Privileged Watchdog RPC Handler (`WatchdogIpcDispatcher`).
 * Owns `signingKey`, live Discord REST role verification, Watchdog-only `0600`
 * `verified-actions.jsonl`, anti-backdating proposal timestamps, and A/B enactment.
 */
export class WatchdogIpcDispatcher {
  readonly verifiedActionsPath: string | null;
  private readonly watchdog: PolityWatchdog | null;
  private readonly storage: PolityStorage | null;
  private readonly signingKey: string;
  private readonly discordToken: string;
  private readonly applicationId: string;
  private readonly observerRoleId: string | null;
  private readonly roleFetcher: LiveDiscordRoleFetcher;
  private readonly interactionVerifier: LiveDiscordInteractionVerifier;
  private readonly interactionResponder: LiveDiscordInteractionResponder;
  private readonly now: () => number;
  private readonly memoryActions: SignedHumanAction[] = [];

  constructor(options: WatchdogIpcCoreOptions) {
    this.watchdog = options.watchdog ?? null;
    this.storage = options.storage ?? null;
    this.signingKey = options.signingKey;
    this.discordToken = options.discordToken ?? process.env.DISCORD_TOKEN?.trim() ?? '';
    this.applicationId = options.applicationId ?? (process.env.DISCORD_CLIENT_ID?.trim() || POLITY_CONFIG.discord.clientId);
    this.observerRoleId =
      options.observerRoleId !== undefined
        ? options.observerRoleId
        : (process.env.POLITY_OBSERVER_ROLE_ID ?? process.env.GOVERNANCE_OBSERVER_ROLE_ID ?? '').trim() || null;
    this.roleFetcher =
      options.roleFetcher ?? ((guildId, userId) => fetchDiscordMemberRolesRest(guildId, userId, this.discordToken));
    this.interactionVerifier =
      options.interactionVerifier ??
      ((interactionId, interactionToken, appId) =>
        verifyDiscordInteractionRest(interactionId, interactionToken, appId, this.discordToken));
    this.interactionResponder =
      options.interactionResponder ?? ((appId, token, content) => editDiscordInteractionReplyRest(appId, token, content));
    this.now = options.now ?? (() => Date.now());
    this.verifiedActionsPath =
      options.verifiedActionsPath ?? (this.watchdog ? join(this.watchdog.runtimeRootDir, 'verified-actions.jsonl') : null);
  }

  private appendPrivilegedAction(action: SignedHumanAction): void {
    this.memoryActions.push(action);
    if (this.verifiedActionsPath) {
      mkdirSync(dirname(this.verifiedActionsPath), { recursive: true });
      appendFileSync(this.verifiedActionsPath, `${JSON.stringify(action)}\n`, { encoding: 'utf8', mode: 0o600 });
      try {
        chmodSync(this.verifiedActionsPath, 0o600);
      } catch {
        // Ignore on unsupported filesystems.
      }
    }
    try {
      this.storage?.appendSignedHumanAction(action);
    } catch {
      // Shared polity.sqlite mirror is best-effort; Watchdog's 0600 file is authoritative!
    }
  }

  private listPrivilegedActions(guildId: string, targetId?: string): SignedHumanAction[] {
    const byId = new Map<string, SignedHumanAction>();
    if (this.verifiedActionsPath && existsSync(this.verifiedActionsPath)) {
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
    } else {
      for (const action of this.memoryActions) {
        if (action.guildId !== guildId) continue;
        if (targetId && action.targetId !== targetId) continue;
        if (!verifyHumanAction(action, this.signingKey)) continue;
        byId.set(action.actionId, action);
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

  async dispatch(req: IpcRpcRequest): Promise<IpcRpcResponse> {
    const id = String(req.id ?? '');
    const payload = req.payload ?? {};
    try {
      switch (req.op) {
        case 'ping':
          return { id, ok: true, result: { pong: true, state: this.watchdog?.readState() ?? null } };

        case 'seal_discord_action': {
          const raw = payload as unknown as Omit<HumanActionPayload, 'source'>;
          if (!raw?.actionId || !raw.guildId || !raw.actorUserId || !raw.targetId || !raw.kind) {
            return { id, ok: false, error: 'Missing required fields for seal_discord_action' };
          }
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

        case 'verify_discord_observer_vote': {
          const interactionId = String(payload.interactionId ?? '').trim();
          const interactionToken = String(payload.interactionToken ?? '').trim();
          const guildId = String(payload.guildId ?? '').trim();
          const proposalId = String(payload.proposalId ?? '').trim();
          const kind = String(payload.kind ?? '').trim() as HumanActionPayload['kind'];
          if (!interactionId || !interactionToken || !guildId || !proposalId || !DISCORD_VOTE_ACTION_KINDS.has(kind)) {
            return { id, ok: false, error: 'Missing or invalid fields for verify_discord_observer_vote' };
          }
          const verifiedIx = await this.interactionVerifier(interactionId, interactionToken, this.applicationId);
          if (!verifiedIx?.userId) {
            return { id, ok: false, error: 'Failed to independently verify Discord interaction via Discord REST API' };
          }
          const fetchedRoles = await this.roleFetcher(guildId, verifiedIx.userId);
          if (fetchedRoles === null) {
            await this.interactionResponder(
              this.applicationId,
              interactionToken,
              'Discord API から Observer ロールを確認できなかったため投票を保留しました。時間をおいて再度お試しください。',
            );
            return { id, ok: false, error: 'Failed to independently verify Observer roles via Discord REST API' };
          }
          const requiredRole = this.resolveAuthoritativeObserverRoleId();
          if (requiredRole && !fetchedRoles.includes(requiredRole)) {
            await this.interactionResponder(
              this.applicationId,
              interactionToken,
              'Observer ロールを持つメンバーのみ投票できます。',
            );
            return { id, ok: false, error: 'User does not hold required Observer role' };
          }
          const sealed = signHumanAction(
            {
              actionId: `discord-vote:${interactionId}`,
              kind,
              guildId,
              actorUserId: verifiedIx.userId,
              actorRoleIds: fetchedRoles,
              targetId: proposalId,
              source: 'discord',
              timestampMs: this.now(),
              data: {
                liveDiscordRoleVerified: true,
                liveDiscordInteractionVerified: true,
                interactionId,
                ...(verifiedIx.messageId ? { messageId: verifiedIx.messageId } : {}),
              },
            },
            this.signingKey,
          );
          this.appendPrivilegedAction(sealed);
          const label =
            kind === 'observer_vote_approve'
              ? '✅ 【賛成】'
              : kind === 'observer_rollback'
                ? '↩️ 【拒否・ロールバック】'
                : '❌ 【反対（拒否）】';
          await this.interactionResponder(
            this.applicationId,
            interactionToken,
            `${label}としてあなたの Observer 票を署名記録しました（改正案: \`${proposalId}\`）。集計と議案状態へ即時反映されます。`,
          );
          return { id, ok: true, result: sealed };
        }

        case 'verify_web_action': {
          const candidate = payload.action as SignedHumanAction | undefined;
          if (!candidate || !verifyHumanAction(candidate, this.signingKey)) {
            return { id, ok: false, error: 'Invalid HMAC signature on Web action' };
          }
          let finalAction: SignedHumanAction = candidate;
          if (OBSERVER_ACTION_KINDS.has(candidate.kind)) {
            const fetched = await this.roleFetcher(candidate.guildId, candidate.actorUserId);
            if (fetched === null) {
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
          if (!this.watchdog) return { id, ok: false, error: 'Watchdog not attached' };
          const proposalId = String(payload.proposalId ?? '');
          const baseCommit = String(payload.baseCommit ?? '');
          const candidateCommit = String(payload.candidateCommit ?? '');
          const bundleBase64 = String(payload.bundleBase64 ?? '');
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
          if (!this.watchdog) return { id, ok: false, error: 'Watchdog not attached' };
          const newCommit = String(payload.newCommit ?? '');
          const evidence = payload.evidence as GateEvidence | undefined;
          if (!newCommit || !evidence) return { id, ok: false, error: 'Missing newCommit or evidence' };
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
          if (!this.watchdog) return { id, ok: false, error: 'Watchdog not attached' };
          const evidence = payload.evidence as GateEvidence | undefined;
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
}

/**
 * In-process Watchdog IPC bridge implementing the exact same `WatchdogIpcTransport`
 * protocol & security invariants as Unix-socket IPC (used in tests without duplicating codepaths).
 */
export function createInProcessWatchdogIpc(options: WatchdogIpcCoreOptions): WatchdogIpcTransport {
  const dispatcher = new WatchdogIpcDispatcher(options);
  let seq = 0;
  return {
    async call<T = unknown>(op: WatchdogIpcOp, payload: Record<string, unknown> = {}): Promise<T> {
      const resp = await dispatcher.dispatch({ id: `local-ipc-${++seq}`, op, payload });
      if (!resp.ok) throw new Error(resp.error ?? `IPC ${op} failed`);
      return resp.result as T;
    },
  };
}

/**
 * Privileged Watchdog IPC Server over a Unix Domain Socket.
 */
export class WatchdogIpcServer {
  readonly socketPath: string;
  readonly verifiedActionsPath: string | null;
  private readonly server: Server;
  private readonly dispatcher: WatchdogIpcDispatcher;

  constructor(
    options: WatchdogIpcCoreOptions & {
      readonly socketPath: string;
      readonly watchdog: PolityWatchdog;
      readonly socketMode?: number;
      readonly socketGid?: number;
    },
  ) {
    this.socketPath = options.socketPath;
    this.dispatcher = new WatchdogIpcDispatcher(options);
    this.verifiedActionsPath = this.dispatcher.verifiedActionsPath;

    mkdirSync(dirname(this.socketPath), { recursive: true });
    if (existsSync(this.socketPath)) unlinkSync(this.socketPath);

    const MAX_IPC_FRAME_BYTES = 16 * 1024 * 1024;
    this.server = createServer((socket) => {
      socket.on('error', () => {});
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
          let req: IpcRpcRequest;
          try {
            req = JSON.parse(line) as IpcRpcRequest;
          } catch {
            if (!socket.destroyed && socket.writable) {
              try {
                socket.write(`${JSON.stringify({ id: 'invalid', ok: false, error: 'Malformed JSON request' })}\n`);
              } catch {
                // ignore
              }
            }
            continue;
          }
          void this.dispatcher.dispatch(req).then((resp) => {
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
 * Unprivileged Child Unix-Socket IPC Client.
 */
export class WatchdogIpcClient implements WatchdogIpcTransport {
  readonly socketPath: string;
  private seq = 0;

  constructor(socketPath: string) {
    this.socketPath = socketPath;
  }

  call<T = unknown>(op: WatchdogIpcOp, payload: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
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
