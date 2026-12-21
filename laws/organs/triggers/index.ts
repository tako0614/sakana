import type { LawExecutionContext, LawModule, RuntimeEvent } from '../../../constitution/types.js';
import type { PolityStorage } from '../../../host/physics/storage.js';
import type { ContextDemocracyLawApi } from '../context-democracy/api.js';
import type { ExecutiveLawApi } from '../executive/api.js';
import type {
  CodeTriggerRule,
  TriggerEngineApi,
  TriggerFiredEvent,
  TriggerStatusSummary,
} from './api.js';

interface BurstEntry {
  readonly atMs: number;
  readonly normalized: string;
}

const GOVERNANCE_CONCERN_RE =
  /(?:ルール|規約|荒らし|スパム|迷惑|チャンネル(?:作|増|整理|分け)|ロール(?:欲し|つけ|整理)|ボット.*(?:直|壊|うざ|改善)|運営|法整備|投票)/i;

/**
 * Code-Defined Persistent Trigger Engine (`organs/triggers`).
 *
 * - Runs zero-cost deterministic sensors on Discord events and a 60s heartbeat.
 * - Persists all trigger watermarks in SQLite `law_kv` so restarts NEVER reset clocks.
 * - Any Law Module enacted by Parliament can register additional triggers via `registerTrigger()`.
 * - Fires `organs/executive` immediately when action is genuinely needed — no `@通報` required.
 */
export function createTriggersLaw(): LawModule<TriggerEngineApi> {
  let ctxRef: LawExecutionContext | null = null;
  const rules = new Map<string, CodeTriggerRule>();

  // Lightweight sliding windows for zero-cost deterministic sensors
  const userMessageWindow = new Map<string, BurstEntry[]>();
  const concernWindow = new Map<string, Array<{ atMs: number; authorId: string; channelId: string; snippet: string }>>();
  let inFlightDispatch = false;

  const getStorage = (): PolityStorage | null =>
    (ctxRef?.host.storage as PolityStorage | null | undefined) ?? null;

  const readKvNumber = (key: string, fallback = 0): number => {
    const storage = getStorage();
    if (!storage) return fallback;
    const row = storage.polityDb
      .prepare(`SELECT value_json FROM law_kv WHERE domain = 'organs/triggers' AND key = ?`)
      .get(key) as { value_json?: string } | undefined;
    if (!row?.value_json) return fallback;
    try {
      const val = Number(JSON.parse(row.value_json));
      return Number.isFinite(val) ? val : fallback;
    } catch {
      return fallback;
    }
  };

  const writeKvNumber = (key: string, value: number): void => {
    const storage = getStorage();
    if (!storage) return;
    storage.polityDb
      .prepare(
        `INSERT INTO law_kv (domain, key, value_json, updated_at_ms) VALUES ('organs/triggers', ?, ?, ?)
         ON CONFLICT(domain, key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(key, JSON.stringify(value), ctxRef?.now() ?? Date.now());
  };

  const primaryGuildId = (): string | null => {
    const g =
      process.env.POLITY_PRIMARY_GUILD_ID ??
      process.env.ALLOWED_GUILD_IDS?.split(',')[0]?.trim() ??
      process.env.ALLOWED_GUILDS?.split(',')[0]?.trim() ??
      '';
    return g.trim() || null;
  };

  const fireEvent = async (ev: TriggerFiredEvent): Promise<boolean> => {
    if (!ctxRef) return false;
    const lastKey = `last_fired:${ev.guildId}:${ev.triggerId}`;
    const rule = rules.get(ev.triggerId);
    const cooldownMs = rule?.cooldownMs ?? 60_000;
    const lastFired = readKvNumber(lastKey, 0);
    if (lastFired > 0 && ev.firedAtMs - lastFired < cooldownMs) {
      return false;
    }
    if (inFlightDispatch && ev.priority !== 'urgent') {
      return false;
    }

    writeKvNumber(lastKey, ev.firedAtMs);
    ctxRef.host.auditAppend?.({
      eventType: 'trigger_fired',
      guildId: ev.guildId,
      payload: {
        triggerId: ev.triggerId,
        priority: ev.priority,
        reason: ev.reason,
        evidence: ev.evidence,
      },
    });

    const executive = ctxRef.services.get<ExecutiveLawApi>('organs/executive');
    if (!executive) return true;

    inFlightDispatch = true;
    try {
      await executive.handleTrigger(ev);
      if (ev.triggerId === 'activity_surge' || ev.triggerId === 'persisted_governance_sweep') {
        writeKvNumber(`unread_human:${ev.guildId}`, 0);
      }
      return true;
    } catch (error) {
      ctxRef.log('warn', `Executive dispatch failed for trigger ${ev.triggerId}`, {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    } finally {
      inFlightDispatch = false;
    }
  };

  // Register built-in code-defined triggers (all amendable by Parliament!)
  const registerBuiltInTriggers = (): void => {
    rules.clear();

    // 1. Instant flood / duplicate spam / mass-mention disruption sensor (no @通報 needed)
    rules.set('flood_or_disruption', {
      id: 'flood_or_disruption',
      title: '連投・スパム・荒らし兆候の即時検知',
      kind: 'message',
      priority: 'urgent',
      cooldownMs: 2 * 60_000,
      evaluateMessage({ guildId, channelId, messageId, authorId, content, nowMs }) {
        const key = `${guildId}:${authorId}`;
        const list = (userMessageWindow.get(key) ?? []).filter((e) => nowMs - e.atMs <= 30_000);
        const normalized = content.trim().toLowerCase().replace(/\s+/g, ' ');
        list.push({ atMs: nowMs, normalized });
        userMessageWindow.set(key, list.slice(-20));

        const in10s = list.filter((e) => nowMs - e.atMs <= 10_000);
        const dupes = normalized.length >= 6 ? list.filter((e) => e.normalized === normalized) : [];
        const massPing = content.includes('@everyone') || content.includes('@here');

        if (in10s.length >= 6) {
          return {
            reason: `短時間連投を検知（10秒間に${in10s.length}件）`,
            evidence: { channelId, messageId, authorId, countIn10s: in10s.length },
          };
        }
        if (dupes.length >= 4) {
          return {
            reason: `同一内容の連続投稿を検知（30秒間に${dupes.length}回）`,
            evidence: { channelId, messageId, authorId, duplicateCount: dupes.length },
          };
        }
        if (massPing && in10s.length >= 2) {
          return {
            reason: '全体メンション連投を検知',
            evidence: { channelId, messageId, authorId },
          };
        }
        return null;
      },
    });

    // 2. Organic discussion of server rules / channels / governance concerns
    rules.set('governance_concern_detected', {
      id: 'governance_concern_detected',
      title: '運営・ルール・構造に関する要望/議論の検知',
      kind: 'message',
      priority: 'normal',
      cooldownMs: 20 * 60_000,
      evaluateMessage({ guildId, channelId, authorId, content, nowMs }) {
        if (!GOVERNANCE_CONCERN_RE.test(content)) return null;
        const list = (concernWindow.get(guildId) ?? []).filter((e) => nowMs - e.atMs <= 15 * 60_000);
        list.push({ atMs: nowMs, authorId, channelId, snippet: content.slice(0, 120) });
        concernWindow.set(guildId, list.slice(-15));
        const distinctAuthors = new Set(list.map((e) => e.authorId)).size;
        if (list.length >= 3 && distinctAuthors >= 2) {
          concernWindow.set(guildId, []);
          return {
            reason: `複数メンバー(${distinctAuthors}名)がサーバー運営・ルール・構成について議論中`,
            evidence: {
              channelIds: [...new Set(list.map((e) => e.channelId))],
              messageCount: list.length,
              distinctAuthors,
            },
          };
        }
        return null;
      },
    });

    // 3. Message volume surge trigger
    rules.set('activity_surge', {
      id: 'activity_surge',
      title: '一定量の新着発言蓄積による巡回調査',
      kind: 'heartbeat',
      priority: 'normal',
      cooldownMs: 30 * 60_000,
      evaluateHeartbeat({ unreadHumanMessages }) {
        if (unreadHumanMessages >= 40) {
          return {
            reason: `前回巡回以降に新着発言が${unreadHumanMessages}件蓄積`,
            evidence: { unreadHumanMessages },
          };
        }
        return null;
      },
    });

    // 4. Persisted periodic comprehensive governance sweep (survives restarts via law_kv!)
    rules.set('persisted_governance_sweep', {
      id: 'persisted_governance_sweep',
      title: '永続タイマーによる定期統治・法整備スイープ',
      kind: 'heartbeat',
      priority: 'routine',
      cooldownMs: 2 * 60 * 60_000,
      evaluateHeartbeat({ nowMs, lastFiredAtMs }) {
        if (lastFiredAtMs === 0 || nowMs - lastFiredAtMs >= 2 * 60 * 60_000) {
          return {
            reason: lastFiredAtMs === 0
              ? '初回自律統治スイープ（サーバー全体調査・白書照合・必要措置の検討）'
              : '前回統治スイープから2時間経過したため定期調査を実行',
            evidence: { lastFiredAtMs },
          };
        }
        return null;
      },
    });

    // 5. Signal-driven triggers (citizen C(u) edits, closed community polls, manual /govern)
    rules.set('citizen_context_updated', {
      id: 'citizen_context_updated',
      title: '市民コンテキスト枠 C(u) の更新検知',
      kind: 'signal',
      priority: 'normal',
      cooldownMs: 2 * 60_000,
    });
    rules.set('poll_closed_followup', {
      id: 'poll_closed_followup',
      title: '住民投票・ポール終了後の結果反映',
      kind: 'signal',
      priority: 'normal',
      cooldownMs: 60_000,
    });
    rules.set('manual_govern_request', {
      id: 'manual_govern_request',
      title: 'Observer による即時統治サイクル起動',
      kind: 'signal',
      priority: 'urgent',
      cooldownMs: 15_000,
    });
  };

  registerBuiltInTriggers();

  const api: TriggerEngineApi = {
    registerTrigger(rule) {
      rules.set(rule.id, rule);
    },

    listTriggers(guildId): TriggerStatusSummary[] {
      return [...rules.values()].map((r) => ({
        id: r.id,
        title: r.title,
        kind: r.kind,
        priority: r.priority,
        cooldownMs: r.cooldownMs,
        lastFiredAtMs: readKvNumber(`last_fired:${guildId}:${r.id}`, 0),
      }));
    },

    async notifySignal(guildId, signalId, reason, evidence = {}): Promise<boolean> {
      const rule = rules.get(signalId);
      const priority = rule?.priority ?? 'normal';
      return fireEvent({
        triggerId: signalId,
        guildId,
        priority,
        reason,
        evidence,
        firedAtMs: ctxRef?.now() ?? Date.now(),
      });
    },

    async runHeartbeat(guildId): Promise<TriggerFiredEvent[]> {
      if (!ctxRef) return [];
      const nowMs = ctxRef.now();
      const fired: TriggerFiredEvent[] = [];

      // Persisted optional auto-draft refresh (every 6h, never reset on restart!)
      const lastAutoDraft = readKvNumber(`last_autodraft:${guildId}`, 0);
      if (lastAutoDraft === 0 || nowMs - lastAutoDraft >= 6 * 60 * 60_000) {
        const ctxDem = ctxRef.services.get<ContextDemocracyLawApi>('organs/context-democracy');
        if (ctxDem) {
          writeKvNumber(`last_autodraft:${guildId}`, nowMs);
          void ctxDem.runAutoDraftBatch(guildId, 5).catch(() => {});
        }
      }

      // Close any expired community polls & trigger follow-up
      const executive = ctxRef.services.get<ExecutiveLawApi>('organs/executive');
      if (executive) {
        const closedPolls = await executive.closeExpiredPolls(guildId).catch(() => []);
        for (const poll of closedPolls) {
          const ev: TriggerFiredEvent = {
            triggerId: 'poll_closed_followup',
            guildId,
            priority: 'normal',
            reason: `住民投票「${poll.question}」が終了（総投票数: ${poll.totalVotes}）`,
            evidence: { pollId: poll.pollId, question: poll.question, tally: poll.tally, totalVotes: poll.totalVotes },
            firedAtMs: nowMs,
          };
          if (await fireEvent(ev)) fired.push(ev);
        }
      }

      const unreadHumanMessages = readKvNumber(`unread_human:${guildId}`, 0);
      for (const rule of rules.values()) {
        if (rule.kind !== 'heartbeat' || !rule.evaluateHeartbeat) continue;
        const lastFiredAtMs = readKvNumber(`last_fired:${guildId}:${rule.id}`, 0);
        const match = rule.evaluateHeartbeat({ guildId, nowMs, unreadHumanMessages, lastFiredAtMs });
        if (!match) continue;
        const ev: TriggerFiredEvent = {
          triggerId: rule.id,
          guildId,
          priority: rule.priority,
          reason: match.reason,
          evidence: match.evidence ?? {},
          firedAtMs: nowMs,
        };
        if (await fireEvent(ev)) {
          fired.push(ev);
          break; // Run at most one executive cycle per heartbeat tick
        }
      }
      return fired;
    },

    getPersistedTimestamp(key) {
      return readKvNumber(key, 0);
    },

    setPersistedTimestamp(key, tsMs) {
      writeKvNumber(key, tsMs);
    },
  };

  return {
    manifest: {
      domain: 'organs/triggers',
      title: 'コード定義トリガーエンジン',
      version: '3.0.0',
      summary: '通報待ちに依存せず、連投検知・議論検知・市民枠更新・永続タイマー等のコード定義トリガーで行政治安・法整備を自律起動する。',
      capabilities: ['discord.read', 'db.polity.read', 'db.polity.write', 'db.archive.read', 'audit.append'],
      schedules: [{ id: 'trigger-heartbeat', intervalMs: 60_000, runOnBoot: false, timeoutMs: 240_000 }],
      eventTimeoutMs: 10_000,
    },
    api,
    onReconcile(ctx) {
      ctxRef = ctx;
      registerBuiltInTriggers();
    },
    async onEvent(event: RuntimeEvent, ctx: LawExecutionContext) {
      ctxRef = ctx;
      if (event.type === 'messageCreate') {
        const snap = event.message as {
          guildId?: string;
          channelId?: string;
          id?: string;
          authorId?: string;
          authorIsBot?: boolean;
          content?: string;
        } | undefined;
        if (!snap?.guildId || !snap.channelId || !snap.authorId || snap.authorIsBot) return;
        const content = String(snap.content ?? '');
        const nowMs = ctx.now();

        // Increment persisted human message counter
        const cntKey = `unread_human:${snap.guildId}`;
        writeKvNumber(cntKey, readKvNumber(cntKey, 0) + 1);

        // Evaluate all message-kind code triggers
        for (const rule of rules.values()) {
          if (rule.kind !== 'message' || !rule.evaluateMessage) continue;
          const hit = rule.evaluateMessage({
            guildId: snap.guildId,
            channelId: snap.channelId,
            messageId: String(snap.id ?? ''),
            authorId: snap.authorId,
            content,
            nowMs,
          });
          if (!hit) continue;
          void fireEvent({
            triggerId: rule.id,
            guildId: snap.guildId,
            priority: rule.priority,
            reason: hit.reason,
            evidence: hit.evidence ?? {},
            firedAtMs: nowMs,
          });
          break;
        }
      }
    },
    async onSchedule(scheduleId, ctx) {
      ctxRef = ctx;
      if (scheduleId !== 'trigger-heartbeat') return;
      const guildId = primaryGuildId();
      if (!guildId) return;
      await api.runHeartbeat(guildId);
    },
  };
}
