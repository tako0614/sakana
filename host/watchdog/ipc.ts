import { validatePolicyRationale } from '../../constitution/policy-rationale.js';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, chownSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection, createServer, type Server } from 'node:net';
import { dirname, join } from 'node:path';
import { POLITY_CONFIG, resolveInternalChannelId, resolveObserverRoleId } from '../../config.js';
import { signHumanAction, verifyHumanAction } from '../physics/signing.js';
import type { PolityStorage } from '../physics/storage.js';
import type { GateEvidence, HumanActionPayload, SignedHumanAction } from '../physics/types.js';
import type { PolityWatchdog } from './index.js';

export type WatchdogIpcOp =
  | 'ping'
  | 'seal_discord_action'
  | 'verify_discord_observer_vote'
  | 'verify_web_action'
  | 'register_dual_observer_ban'
  | 'execute_dual_observer_ban'
  | 'cancel_dual_observer_ban'
  | 'import_proposal_bundle'
  | 'review_proposal'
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
) => Promise<{ readonly userId: string; readonly messageId?: string; readonly channelId?: string } | null>;
export type LiveDiscordInteractionResponder = (
  applicationId: string,
  interactionToken: string,
  content: string,
) => Promise<void>;
export type LiveDiscordBanExecutor = (
  guildId: string,
  targetUserId: string,
  deleteMessageSeconds: number,
  reason: string,
) => Promise<{ readonly ok: boolean; readonly status: number; readonly error?: string }>;

export interface WatchdogDualBanEntry {
  readonly requestId: string;
  readonly guildId: string;
  readonly targetUserId: string;
  readonly targetTag: string;
  readonly requesterUserId: string;
  readonly reason: string;
  readonly deleteHours: number;
  readonly status: 'pending' | 'approved' | 'rejected' | 'expired';
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly decidedByUserId?: string | null;
  readonly decidedAtMs?: number | null;
}

export interface WatchdogIpcCoreOptions {
  readonly watchdog?: PolityWatchdog | null;
  readonly storage?: PolityStorage | null;
  readonly signingKey: string;
  readonly verifiedActionsPath?: string;
  readonly dualBansPath?: string;
  readonly discordToken?: string;
  readonly applicationId?: string;
  readonly observerRoleId?: string | null;
  readonly internalChannelId?: string | null;
  readonly roleFetcher?: LiveDiscordRoleFetcher;
  readonly interactionVerifier?: LiveDiscordInteractionVerifier;
  readonly interactionResponder?: LiveDiscordInteractionResponder;
  readonly banExecutor?: LiveDiscordBanExecutor;
  readonly now?: () => number;
}

const DUAL_BAN_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_DUAL_BAN_DELETE_HOURS = 168;

const OBSERVER_ACTION_KINDS = new Set([
  'observer_vote_approve',
  'observer_vote_reject',
  'observer_rollback',
  'observer_ban_executed',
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
): Promise<{ readonly userId: string; readonly messageId?: string; readonly channelId?: string } | null> {
  if (!discordToken || !applicationId || !interactionId || !interactionToken) return null;
  try {
    // Ephemerally acknowledge the interaction directly from Watchdog using `with_response=true`
    // so Discord itself proves the interaction token is real and returns the true invoking userId.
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
            channel_id?: string;
            interaction_metadata?: { user?: { id?: string }; interacted_message_id?: string };
          };
        };
      };
      const meta = body.resource?.message?.interaction_metadata;
      if (meta?.user?.id) {
        return {
          userId: String(meta.user.id),
          messageId: meta.interacted_message_id ? String(meta.interacted_message_id) : undefined,
          channelId: body.resource?.message?.channel_id ? String(body.resource.message.channel_id) : undefined,
        };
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
      channel_id?: string;
      interaction_metadata?: { user?: { id?: string }; interacted_message_id?: string };
    };
    const uid = orig.interaction_metadata?.user?.id;
    if (!uid) return null;
    return {
      userId: String(uid),
      messageId: orig.interaction_metadata?.interacted_message_id ? String(orig.interaction_metadata.interacted_message_id) : undefined,
      channelId: orig.channel_id ? String(orig.channel_id) : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Privileged Watchdog-only Discord Guild Ban REST call (`PUT /guilds/:id/bans/:user`).
 * NEVER exposed to `laws/**` or child Discord client; invoked ONLY after Watchdog
 * independently verifies TWO DISTINCT human Observers via Discord REST API.
 */
async function executeDiscordGuildBanRest(
  guildId: string,
  targetUserId: string,
  deleteMessageSeconds: number,
  reason: string,
  discordToken: string,
): Promise<{ readonly ok: boolean; readonly status: number; readonly error?: string }> {
  if (!discordToken) return { ok: false, status: 500, error: 'DISCORD_TOKEN missing in Watchdog' };
  const clampedSeconds = Math.max(0, Math.min(MAX_DUAL_BAN_DELETE_HOURS * 3600, Math.round(deleteMessageSeconds)));
  try {
    const res = await fetch(
      `https://discord.com/api/v10/guilds/${encodeURIComponent(guildId)}/bans/${encodeURIComponent(targetUserId)}`,
      {
        method: 'PUT',
        signal: AbortSignal.timeout(12_000),
        headers: {
          authorization: `Bot ${discordToken}`,
          'content-type': 'application/json',
          'x-audit-log-reason': encodeURIComponent(reason.slice(0, 480)),
        },
        body: JSON.stringify({ delete_message_seconds: clampedSeconds }),
      },
    );
    if (res.ok) return { ok: true, status: res.status };
    const errText = await res.text().catch(() => '');
    return { ok: false, status: res.status, error: errText.slice(0, 300) || `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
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
  readonly dualBansPath: string | null;
  private readonly watchdog: PolityWatchdog | null;
  private readonly storage: PolityStorage | null;
  private readonly signingKey: string;
  private readonly discordToken: string;
  private readonly applicationId: string;
  private readonly observerRoleId: string | null;
  private readonly internalChannelId: string | null;
  private readonly roleFetcher: LiveDiscordRoleFetcher;
  private readonly interactionVerifier: LiveDiscordInteractionVerifier;
  private readonly interactionResponder: LiveDiscordInteractionResponder;
  private readonly banExecutor: LiveDiscordBanExecutor;
  private readonly now: () => number;
  private readonly memoryActions: SignedHumanAction[] = [];
  private readonly memoryDualBans = new Map<string, WatchdogDualBanEntry>();
  private readonly inFlightDualBans = new Set<string>();

  constructor(options: WatchdogIpcCoreOptions) {
    this.watchdog = options.watchdog ?? null;
    this.storage = options.storage ?? null;
    this.signingKey = options.signingKey;
    this.discordToken = options.discordToken ?? process.env.DISCORD_TOKEN?.trim() ?? '';
    this.applicationId = options.applicationId ?? (process.env.DISCORD_CLIENT_ID?.trim() || POLITY_CONFIG.discord.clientId);
    this.observerRoleId = options.observerRoleId === undefined ? resolveObserverRoleId() : options.observerRoleId;
    this.internalChannelId =
      options.internalChannelId !== undefined ? options.internalChannelId : resolveInternalChannelId();
    this.roleFetcher =
      options.roleFetcher ?? ((guildId, userId) => fetchDiscordMemberRolesRest(guildId, userId, this.discordToken));
    this.interactionVerifier =
      options.interactionVerifier ??
      ((interactionId, interactionToken, appId) =>
        verifyDiscordInteractionRest(interactionId, interactionToken, appId, this.discordToken));
    this.interactionResponder =
      options.interactionResponder ?? ((appId, token, content) => editDiscordInteractionReplyRest(appId, token, content));
    this.banExecutor =
      options.banExecutor ??
      ((guildId, targetUserId, deleteMessageSeconds, reason) =>
        executeDiscordGuildBanRest(guildId, targetUserId, deleteMessageSeconds, reason, this.discordToken));
    this.now = options.now ?? (() => Date.now());
    this.verifiedActionsPath =
      options.verifiedActionsPath ?? (this.watchdog ? join(this.watchdog.runtimeRootDir, 'verified-actions.jsonl') : null);
    this.dualBansPath =
      options.dualBansPath ?? (this.watchdog ? join(this.watchdog.runtimeRootDir, 'dual-observer-bans.json') : null);
  }

  private loadDualBans(): Record<string, WatchdogDualBanEntry> {
    if (this.dualBansPath && existsSync(this.dualBansPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.dualBansPath, 'utf8')) as Record<string, WatchdogDualBanEntry>;
        if (parsed && typeof parsed === 'object') return parsed;
      } catch {
        // fallback below
      }
    }
    return Object.fromEntries(this.memoryDualBans.entries());
  }

  private saveDualBan(entry: WatchdogDualBanEntry): void {
    const map = this.loadDualBans();
    map[entry.requestId] = entry;
    // Retain latest 200 dual-ban entries cleanly
    const sorted = Object.values(map).sort((a, b) => b.createdAtMs - a.createdAtMs).slice(0, 200);
    const trimmed = Object.fromEntries(sorted.map((e) => [e.requestId, e]));
    this.memoryDualBans.clear();
    for (const [k, v] of Object.entries(trimmed)) this.memoryDualBans.set(k, v);
    if (this.dualBansPath) {
      mkdirSync(dirname(this.dualBansPath), { recursive: true });
      writeFileSync(this.dualBansPath, `${JSON.stringify(trimmed, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      try {
        chmodSync(this.dualBansPath, 0o600);
      } catch {
        // Ignore on unsupported filesystems.
      }
    }
  }

  private resolveAuthoritativeInternalChannelId(): string | null {
    return this.internalChannelId ?? resolveInternalChannelId();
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
              error: 'Observer actions cannot be sealed via unsigned child IPC; use verify_discord_observer_vote or signed Web OAuth (verify_web_action)',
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
          const requiredRole = this.observerRoleId;
          if (!requiredRole || !fetchedRoles.includes(requiredRole)) {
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
          const allowedVoteLabels = new Set(['賛成', '反対', '維持', '戻す', 'このまま維持', '元に戻す要請']);
          const requestedLabel = typeof payload.buttonLabel === 'string' ? payload.buttonLabel.trim() : '';
          const label = allowedVoteLabels.has(requestedLabel)
            ? requestedLabel
            : kind === 'observer_vote_approve'
              ? '賛成'
              : kind === 'observer_rollback'
                ? '戻す'
                : '反対';
          await this.interactionResponder(
            this.applicationId,
            interactionToken,
            `「${label}」で投票しました。`,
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
            if (!this.observerRoleId) return { id, ok: false, error: 'Observer role not configured' };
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

        case 'register_dual_observer_ban': {
          const interactionId = String(payload.interactionId ?? '').trim();
          const interactionToken = String(payload.interactionToken ?? '').trim();
          const guildId = String(payload.guildId ?? '').trim();
          const targetUserId = String(payload.targetUserId ?? '').trim();
          const targetTag = String(payload.targetTag ?? targetUserId).trim().slice(0, 100);
          const reason = String(payload.reason ?? '').trim().slice(0, 400);
          const rawHours = Number(payload.deleteHours ?? 24);
          const deleteHours = Number.isFinite(rawHours) ? Math.max(0, Math.min(MAX_DUAL_BAN_DELETE_HOURS, Math.round(rawHours))) : 24;
          if (!interactionId || !interactionToken || !guildId || !targetUserId || !reason) {
            return { id, ok: false, error: 'Missing required fields for register_dual_observer_ban' };
          }
          const verifiedIx = await this.interactionVerifier(interactionId, interactionToken, this.applicationId);
          if (!verifiedIx?.userId) {
            return { id, ok: false, error: 'Failed to independently verify /ban interaction via Discord REST API' };
          }
          const requesterUserId = verifiedIx.userId;
          const requesterRoles = await this.roleFetcher(guildId, requesterUserId);
          if (requesterRoles === null) {
            await this.interactionResponder(
              this.applicationId,
              interactionToken,
              'Discord API から Observer ロールを確認できなかったため申請を受け付けられませんでした。',
            );
            return { id, ok: false, error: 'Failed to verify requester Observer role' };
          }
          const requiredRole = this.observerRoleId;
          if (!requiredRole || !requesterRoles.includes(requiredRole)) {
            await this.interactionResponder(
              this.applicationId,
              interactionToken,
              '`/ban` は Observer ロール保持者のみ実行できます。',
            );
            return { id, ok: false, error: 'Requester does not hold Observer role' };
          }
          if (targetUserId === requesterUserId || targetUserId === this.applicationId) {
            await this.interactionResponder(this.applicationId, interactionToken, '自分自身または Bot 自身は対象にできません。');
            return { id, ok: false, error: 'Invalid target user' };
          }
          const targetRoles = await this.roleFetcher(guildId, targetUserId);
          if (requiredRole && targetRoles && targetRoles.includes(requiredRole)) {
            await this.interactionResponder(this.applicationId, interactionToken, 'Observer ロール保持者は `/ban` の対象にできません。');
            return { id, ok: false, error: 'Target holds Observer role' };
          }
          const nowMs = this.now();
          const allBans = this.loadDualBans();
          const existingPending = Object.values(allBans).find(
            (b) => b.guildId === guildId && b.targetUserId === targetUserId && b.status === 'pending' && nowMs < b.expiresAtMs,
          );
          if (existingPending) {
            await this.interactionResponder(
              this.applicationId,
              interactionToken,
              `<@${targetUserId}> にはすでに承認待ちの BAN 申請（\`${existingPending.requestId}\`）があります。\`#internal\` を確認してください。`,
            );
            return { id, ok: false, error: `Duplicate pending dual-ban request: ${existingPending.requestId}` };
          }

          const requestId = `banreq-${nowMs}-${randomUUID().slice(0, 6)}`;
          const entry: WatchdogDualBanEntry = {
            requestId,
            guildId,
            targetUserId,
            targetTag,
            requesterUserId,
            reason,
            deleteHours,
            status: 'pending',
            createdAtMs: nowMs,
            expiresAtMs: nowMs + DUAL_BAN_TTL_MS,
          };
          this.saveDualBan(entry);
          return { id, ok: true, result: entry };
        }

        case 'execute_dual_observer_ban': {
          const interactionId = String(payload.interactionId ?? '').trim();
          const interactionToken = String(payload.interactionToken ?? '').trim();
          const guildId = String(payload.guildId ?? '').trim();
          const claimedChannelId = String(payload.channelId ?? '').trim();
          const requestId = String(payload.requestId ?? '').trim();
          if (!interactionId || !interactionToken || !guildId || !requestId) {
            return { id, ok: false, error: 'Missing required fields for execute_dual_observer_ban' };
          }
          if (this.inFlightDualBans.has(requestId)) {
            return { id, ok: false, error: 'Dual-Observer BAN request is already being processed' };
          }
          this.inFlightDualBans.add(requestId);
          try {
            const verifiedIx = await this.interactionVerifier(interactionId, interactionToken, this.applicationId);
            if (!verifiedIx?.userId) {
              return { id, ok: false, error: 'Failed to independently verify approval interaction via Discord REST API' };
            }
            const approverUserId = verifiedIx.userId;
            const effectiveChannelId = verifiedIx.channelId || claimedChannelId;
            const requiredInternalCh = this.resolveAuthoritativeInternalChannelId();
            if (requiredInternalCh && effectiveChannelId && effectiveChannelId !== requiredInternalCh) {
              await this.interactionResponder(
                this.applicationId,
                interactionToken,
                'この承認操作は `#internal` チャンネル内でのみ実行できます。',
              );
              return { id, ok: false, error: 'Approval button clicked outside configured #internal channel' };
            }
            const approverRoles = await this.roleFetcher(guildId, approverUserId);
            if (approverRoles === null) {
              await this.interactionResponder(
                this.applicationId,
                interactionToken,
                'Discord API から Observer ロールを確認できなかったため承認を保留しました。',
              );
              return { id, ok: false, error: 'Failed to verify approver Observer role' };
            }
            const requiredRole = this.observerRoleId;
            if (!requiredRole || !approverRoles.includes(requiredRole)) {
              await this.interactionResponder(this.applicationId, interactionToken, 'Observer ロール保持者のみ承認できます。');
              return { id, ok: false, error: 'Approver does not hold Observer role' };
            }

            const existing = this.loadDualBans()[requestId];
            if (!existing || existing.guildId !== guildId) {
              await this.interactionResponder(this.applicationId, interactionToken, '対象の BAN 申請が見つかりませんでした。');
              return { id, ok: false, error: 'Dual-ban request not found' };
            }
            if (existing.status !== 'pending') {
              const stJa =
                existing.status === 'approved' ? '承認済み' : existing.status === 'rejected' ? '却下済み' : '期限切れ';
              await this.interactionResponder(
                this.applicationId,
                interactionToken,
                `この申請はすでに処理済みです（${stJa}）。`,
              );
              return { id, ok: false, error: `Dual-ban request already ${existing.status}` };
            }
            const nowMs = this.now();
            if (nowMs > existing.expiresAtMs) {
              const expired: WatchdogDualBanEntry = { ...existing, status: 'expired', decidedAtMs: nowMs };
              this.saveDualBan(expired);
              await this.interactionResponder(
                this.applicationId,
                interactionToken,
                'この申請は有効期限（24時間）を過ぎているため自動失効しました。仮制限ロールを解除します。',
              );
              return { id, ok: true, result: { ...expired, expiredNow: true } };
            }
            if (approverUserId === existing.requesterUserId) {
              await this.interactionResponder(
                this.applicationId,
                interactionToken,
                '申請者本人は承認できません。別の Observer 1名の承認が必要です（取り消す場合は「却下・取消」を押してください）。',
              );
              return { id, ok: false, error: 'Requester cannot self-approve dual-Observer BAN' };
            }
            const targetRoles = await this.roleFetcher(guildId, existing.targetUserId);
            if (requiredRole && targetRoles && targetRoles.includes(requiredRole)) {
              await this.interactionResponder(this.applicationId, interactionToken, '対象が Observer ロールを保持しているため BAN を中止しました。');
              return { id, ok: false, error: 'Target holds Observer role' };
            }

            const banReason = `Polity Observer Dual-BAN (req:${existing.requesterUserId}, app:${approverUserId}, id:${requestId}): ${existing.reason}`;
            const banRes = await this.banExecutor(guildId, existing.targetUserId, existing.deleteHours * 3600, banReason);
            if (!banRes.ok) {
              const permHint =
                banRes.status === 403
                  ? 'Discord 側で Bot に「メンバーをBAN」権限が無いか、対象のロール順位が Bot より高いため実行できませんでした。Bot に「メンバーをBAN」権限を付与して再度承認してください（仮制限は継続中）。'
                  : `Discord BAN API エラー（HTTP ${banRes.status}）: ${banRes.error ?? 'unknown'}（仮制限は継続中）。`;
              await this.interactionResponder(this.applicationId, interactionToken, permHint);
              return { id, ok: false, error: `Discord BAN failed (HTTP ${banRes.status}): ${banRes.error ?? ''}` };
            }

            const completed: WatchdogDualBanEntry = {
              ...existing,
              status: 'approved',
              decidedByUserId: approverUserId,
              decidedAtMs: nowMs,
            };
            this.saveDualBan(completed);
            const sealed = signHumanAction(
              {
                actionId: `discord-dual-ban:${requestId}`,
                kind: 'observer_ban_executed',
                guildId,
                actorUserId: approverUserId,
                actorRoleIds: approverRoles,
                targetId: existing.targetUserId,
                source: 'discord',
                timestampMs: nowMs,
                data: {
                  requestId,
                  requesterUserId: existing.requesterUserId,
                  approverUserId,
                  deleteHours: existing.deleteHours,
                  reason: existing.reason.slice(0, 200),
                  liveDiscordRoleVerified: true,
                  liveDiscordInteractionVerified: true,
                },
              },
              this.signingKey,
            );
            this.appendPrivilegedAction(sealed);
            const delNote =
              existing.deleteHours > 0
                ? `（直近 ${existing.deleteHours}時間以内のメッセージも一括削除済み）`
                : '（メッセージ削除なし）';
            await this.interactionResponder(
              this.applicationId,
              interactionToken,
              `<@${existing.targetUserId}> を BAN しました${delNote}。`,
            );
            return { id, ok: true, result: { ...completed, expiredNow: false, sealedAction: sealed } };
          } finally {
            this.inFlightDualBans.delete(requestId);
          }
        }

        case 'cancel_dual_observer_ban': {
          const interactionId = String(payload.interactionId ?? '').trim();
          const interactionToken = String(payload.interactionToken ?? '').trim();
          const guildId = String(payload.guildId ?? '').trim();
          const claimedChannelId = String(payload.channelId ?? '').trim();
          const requestId = String(payload.requestId ?? '').trim();
          if (!interactionId || !interactionToken || !guildId || !requestId) {
            return { id, ok: false, error: 'Missing required fields for cancel_dual_observer_ban' };
          }
          if (this.inFlightDualBans.has(requestId)) {
            return { id, ok: false, error: 'Dual-Observer BAN request is already being processed' };
          }
          this.inFlightDualBans.add(requestId);
          try {
            const verifiedIx = await this.interactionVerifier(interactionId, interactionToken, this.applicationId);
            if (!verifiedIx?.userId) {
              return { id, ok: false, error: 'Failed to independently verify cancel interaction via Discord REST API' };
            }
            const actorUserId = verifiedIx.userId;
            const effectiveChannelId = verifiedIx.channelId || claimedChannelId;
            const requiredInternalCh = this.resolveAuthoritativeInternalChannelId();
            if (requiredInternalCh && effectiveChannelId && effectiveChannelId !== requiredInternalCh) {
              await this.interactionResponder(
                this.applicationId,
                interactionToken,
                'この操作は `#internal` チャンネル内でのみ実行できます。',
              );
              return { id, ok: false, error: 'Cancel button clicked outside configured #internal channel' };
            }
            const actorRoles = await this.roleFetcher(guildId, actorUserId);
            const requiredRole = this.observerRoleId;
            if (!actorRoles || !requiredRole || !actorRoles.includes(requiredRole)) {
              await this.interactionResponder(this.applicationId, interactionToken, 'Observer ロール保持者のみ操作できます。');
              return { id, ok: false, error: 'Actor does not hold Observer role' };
            }
            const existing = this.loadDualBans()[requestId];
            if (!existing || existing.guildId !== guildId) {
              await this.interactionResponder(this.applicationId, interactionToken, '対象の BAN 申請が見つかりませんでした。');
              return { id, ok: false, error: 'Dual-ban request not found' };
            }
            if (existing.status !== 'pending') {
              const stJa =
                existing.status === 'approved' ? '承認済み' : existing.status === 'rejected' ? '却下済み' : '期限切れ';
              await this.interactionResponder(
                this.applicationId,
                interactionToken,
                `この申請はすでに処理済みです（${stJa}）。`,
              );
              return { id, ok: false, error: `Dual-ban request already ${existing.status}` };
            }
            const nowMs = this.now();
            const rejected: WatchdogDualBanEntry = {
              ...existing,
              status: 'rejected',
              decidedByUserId: actorUserId,
              decidedAtMs: nowMs,
            };
            this.saveDualBan(rejected);
            const msg =
              actorUserId === existing.requesterUserId
                ? 'BAN 申請を取り消し、仮制限（刑務所ロール）解除と元ロールの復元を実行します。'
                : 'BAN 申請を却下し、仮制限（刑務所ロール）解除と元ロールの復元を実行します。';
            await this.interactionResponder(this.applicationId, interactionToken, msg);
            return { id, ok: true, result: rejected };
          } finally {
            this.inFlightDualBans.delete(requestId);
          }
        }

        case 'review_proposal': {
          if (!this.watchdog) return { id, ok: false, error: 'Watchdog not attached' };
          // Never forward a caller-supplied verifier, flags, roster or scores.
          const rationale = validatePolicyRationale(payload.rationale);
          if (!rationale) return { id, ok: false, error: 'Missing policy rationale' };
          if (payload.sourceMessageIds !== undefined && !Array.isArray(payload.sourceMessageIds)) {
            return { id, ok: false, error: 'Invalid review sources' };
          }
          const reference = payload.policyReference as Record<string, unknown> | undefined;
          if (!reference || typeof reference.frameId !== 'string' || typeof reference.digest !== 'string' ||
              (reference.planningFrameId !== undefined && typeof reference.planningFrameId !== 'string')) {
            return { id, ok: false, error: 'Invalid review policy reference' };
          }
          const admitted = { rationale,
            policyReference: {
              frameId: String(reference.frameId), digest: String(reference.digest),
              ...(reference.planningFrameId ? { planningFrameId: String(reference.planningFrameId) } : {}),
            },
            guildId: String(payload.guildId ?? ''), proposalId: String(payload.proposalId ?? ''),
            baseCommit: String(payload.baseCommit ?? ''), candidateCommit: String(payload.candidateCommit ?? ''),
            bundleBase64: String(payload.bundleBase64 ?? ''), title: String(payload.title ?? ''),
            summary: String(payload.summary ?? ''), evidenceSummary: String(payload.evidenceSummary ?? ''),
            deliberationId: String(payload.deliberationId ?? ''), petitionId: String(payload.petitionId ?? ''),
            sourceMessageIds: Array.isArray(payload.sourceMessageIds) ? payload.sourceMessageIds : [],
          };
          const result = await this.watchdog.reviewProposal(admitted, this.now);
          return { id, ok: true, result };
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
          if (evidence.mode !== 'enact') return { id, ok: false, error: 'Activation requires enact evidence' };
          if (typeof evidence.proposalId !== 'string' || !evidence.proposalId.trim()) {
            return { id, ok: false, error: 'Missing proposalId for activation' };
          }
          // Only a verified bundle import may establish the candidate and start its voting clock.
          const recordedFirstSeen = this.watchdog.getProposalFirstSeenAtMs(evidence.proposalId, newCommit);
          if (recordedFirstSeen === null || !Number.isFinite(recordedFirstSeen)) {
            return { id, ok: false, error: 'Activation requires a matching registered proposal candidate' };
          }
          const nowMs = this.now();
          const rawProposed =
            typeof evidence.proposedAtMs === 'number' && Number.isFinite(evidence.proposedAtMs) && evidence.proposedAtMs > 0
              ? evidence.proposedAtMs
              : recordedFirstSeen;
          const clampedProposedAtMs = Math.max(recordedFirstSeen, Math.min(rawProposed, nowMs));
          const hostActions = this.listPrivilegedActions(evidence.guildId, evidence.proposalId);
          const authoritativeObserverRole = this.observerRoleId;
          const mergedEvidence: GateEvidence = {
            ...evidence,
            proposedAtMs: clampedProposedAtMs,
            evaluatedAtMs: nowMs,
            observerRoleId: authoritativeObserverRole,
            signedActions: hostActions,
          };
          const result = await this.watchdog.activateFromIpc(newCommit, mergedEvidence, () => ({
            ...mergedEvidence, evaluatedAtMs: this.now(),
            signedActions: this.listPrivilegedActions(evidence.guildId, evidence.proposalId),
          }));
          return { id, ok: true, result };
        }

        case 'evaluate_post_veto': {
          if (!this.watchdog) return { id, ok: false, error: 'Watchdog not attached' };
          const evidence = payload.evidence as GateEvidence | undefined;
          if (!evidence) return { id, ok: false, error: 'Missing evidence' };
          const hostActions = this.listPrivilegedActions(evidence.guildId, evidence.proposalId);
          const authoritativeObserverRole = this.observerRoleId;
          const currentState = this.watchdog.readState();
          const mergedEvidence: GateEvidence = {
            ...evidence,
            evaluatedAtMs: this.now(),
            observerRoleId: authoritativeObserverRole,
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
      socket.setEncoding('utf8');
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
      socket.setEncoding('utf8');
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
