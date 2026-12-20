import {
  PermissionFlagsBits,
  type Client,
  type Guild,
  type GuildMember,
  type Message,
  type PartialMessage,
  type Role,
} from 'discord.js';
import { v3Config } from './ai.js';
import { enqueueProactiveInquirySignals, runConversationBatchObservation } from './batch.js';
import { runHistoricalCorpusCompilation, synthesizeLivingWhitepaper } from './corpus.js';
import { ensureDefaultCharter } from './documents.js';
import { advanceActiveCases } from './judiciary.js';
import { lawSiteLink, syncLawSiteForGuild, whitepaperSiteLink } from './lawsite.js';
import {
  advanceActiveBills,
  ensurePeriodicAuditSignal,
  runLegislativeInbox,
} from './legislature.js';
import { PATROL_CADENCE, checkBurstTriggers, isGeneralPublicChannel, isPublicTextChannel, runAutonomousPatrol } from './patrol.js';
import { expireDueSanctions } from './roles.js';
import { store } from './schema.js';
import { DAY, MINUTE, normalizeText, sha256, type BillRecord, type CaseRecord } from './types.js';

const runningGuilds = new Set<string>();

/**
 * Single flat entry point for ALL public messages (including public text channels,
 * public non-governance threads, and the optional consultation thread if present).
 */
export async function recordV3Message(message: Message): Promise<boolean> {
  if (!message.inGuild() || message.author.bot) return false;
  const cfg = store.getGuild(message.guildId);
  if (!cfg || cfg.status !== 'active') return false;
  if (!isPublicTextChannel(message.guild, message.channel, cfg)) return false;

  const parentId = 'parentId' in message.channel ? message.channel.parentId : null;
  const content = message.content ?? '';
  store.recordActivity({
    messageId: message.id,
    guildId: message.guildId,
    channelId: message.channelId,
    parentId,
    userId: message.author.id,
    content: content.slice(0, 2000),
    contentHash: sha256(normalizeText(content)),
    createdAt: message.createdTimestamp || Date.now(),
  });

  if (cfg.status === 'active' && isGeneralPublicChannel(message.guild, message.channel, cfg)) {
    await checkBurstTriggers(message, cfg).catch((err) =>
      console.error('[gov3] burst trigger failed:', err),
    );
  }
  return true;
}

/** Human-readable patrol cadence & next-run telemetry for `/governance status` and chat agent. */
export function formatGuildTimingLines(cfg: { guild_id: string; parliament_forum_id: string; consultation_thread_id: string }, now = Date.now()): string[] {
  const t = store.getActivitySummaryForTelemetry(cfg.guild_id, cfg.parliament_forum_id, cfg.consultation_thread_id);
  const pendingSignals = store.listPendingSignals(cfg.guild_id, now, 50).length;
  const parlNextAt =
    t.parliamentUnread > 0 && t.parliamentNewestAt
      ? Math.max(
          t.parliamentNewestAt + PATROL_CADENCE.parliamentQuietMs,
          (t.cursor?.parliament_last_triaged_at ?? 0) + PATROL_CADENCE.parliamentQuietMs,
        )
      : null;
  const genNextAt =
    t.generalUnread > 0 && t.generalOldestAt
      ? Math.max(
          t.generalOldestAt + PATROL_CADENCE.generalMaxWaitMs,
          (t.cursor?.last_triaged_at ?? 0) + PATROL_CADENCE.generalMinCooldownMs,
        )
      : null;

  const parlLine =
    t.parliamentUnread > 0
      ? `議会スレッド未読：${t.parliamentUnread}件（${parlNextAt && parlNextAt > now ? `<t:${Math.floor(parlNextAt / 1000)}:R> に読取` : '次回スケジューラで読取'} / 15件で即時）`
      : `議会スレッド未読：0件（発言後5分静寂または15件で起動・待機中コスト$0）`;
  const genLine =
    t.generalUnread > 0
      ? `一般公開チャンネル未読：${t.generalUnread}/${PATROL_CADENCE.generalBatchSize}件（${genNextAt && genNextAt > now ? `最遅 <t:${Math.floor(genNextAt / 1000)}:R>` : '次回スケジューラで読取'}）`
      : `一般公開チャンネル未読：0件（100件または2時間ごとに包括巡回・待機中コスト$0）`;
  const lastGen = t.cursor?.last_triaged_at ? `最終包括巡回：<t:${Math.floor(t.cursor.last_triaged_at / 1000)}:R>` : '最終包括巡回：未実行';
  return [parlLine, genLine, `${lastGen} / 保留中シグナル：${pendingSignals}件`];
}

export function recordV3Deletion(message: Message | PartialMessage): void {
  store.deleteActivity(message.id);
  if (message.guildId) {
    store.invalidateBySourceMessage(message.guildId, message.id);
  }
}

export function pauseV3BallotsOnDisconnect(guildId: string, now = Date.now()): void {
  const cfg = store.getGuild(guildId);
  if (!cfg) return;
  const extended = store.extendActiveBallots(guildId, 30 * MINUTE, now);
  if (extended > 0) {
    store.audit(guildId, 'system', 'ballot.extended_on_disconnect', 'guild', guildId, { extended }, now);
  }
}

export async function runGovernanceV3Scheduler(client: Client): Promise<void> {
  const guilds = store.listGuilds(true);
  for (const cfg of guilds) {
    if (runningGuilds.has(cfg.guild_id)) continue;
    const guild = client.guilds.cache.get(cfg.guild_id);
    if (!guild) continue;
    runningGuilds.add(cfg.guild_id);
    try {
      const now = Date.now();
      ensureDefaultCharter(guild.id, now);
      // 1. Expire due sanctions
      await expireDueSanctions(guild, now);
      // 2. Autonomous patrol perception (enforcement & parliament quick scan)
      await runAutonomousPatrol(guild, cfg, now);
      // 2b. Generalized conversation-batch observation (L1 scenes -> L2 issues/claims)
      // 2a-hist. Incremental 90-day public history compilation ($0 once initial baseline is covered)
      await runHistoricalCorpusCompilation(guild, cfg, now, { maxStrataPerRun: 2 }).catch((err) =>
        console.error('[gov3] historical corpus compilation failed:', guild.id, err),
      );
      // 2b. Generalized conversation-batch observation -> L1 scenes -> L2 issues/claims
      await runConversationBatchObservation(guild, cfg, now);
      // 2b-doc. Living Community Whitepaper synthesis (replaces stub & refreshes every 24h after new observations)
      await synthesizeLivingWhitepaper(guild, cfg, now).catch((err) =>
        console.error('[gov3] living whitepaper synthesis failed:', guild.id, err),
      );
      // 2c. Proactive inquiry from accumulated issues & due post-enactment evaluations (even with zero complaints)
      enqueueProactiveInquirySignals(guild.id, now);
      // 3. Periodic substantive audit signal
      ensurePeriodicAuditSignal(guild.id, now);
      // 4. Unified legislative inbox (consultations, leads, gaps, feedback, reviews)
      await runLegislativeInbox(guild, cfg, now);
      // 5. Advance active bills (draft -> 3-seat review -> 12h ballot -> enact)
      await advanceActiveBills(guild, cfg, now);
      // 6. Advance active cases (criminal 3-stage unanimity + constitutional challenges)
      await advanceActiveCases(guild, cfg, now);
      // 7. Keep LawSite in sync
      await syncLawSiteForGuild(guild.id).catch((err) =>
        console.error('[gov3] LawSite sync failed:', guild.id, err),
      );
      // 8. Prune stale gov3_activity older than 48h and already past BOTH tier cursors
      const cursor = store.getCursor(guild.id);
      const minCursor =
        cursor && cursor.last_created_at > 0 && cursor.parliament_last_created_at > 0
          ? Math.min(cursor.last_created_at, cursor.parliament_last_created_at)
          : cursor && cursor.last_created_at > 0
            ? cursor.last_created_at
            : now - 2 * DAY;
      store.pruneOldActivity(guild.id, Math.min(now - 2 * DAY, minCursor));
    } catch (err) {
      console.error(`[gov3] scheduler failed for guild ${cfg.guild_id}:`, err);
    } finally {
      runningGuilds.delete(cfg.guild_id);
    }
  }
}

// ---- Chat Agent Boundary Helpers ----

export interface V3AgentReservation {
  ok: boolean;
  governed: boolean;
  trusted?: boolean;
  scope?: 'attempt' | 'sanction';
  used?: number;
  limit?: number;
  retryAt?: number;
}

export interface AttemptMemberLike {
  id: string;
  guild?: { id: string } | null;
  roles?: { cache?: { has(id: string): boolean } } | null;
}

export function reserveV3AgentAttempt(member: AttemptMemberLike | null | undefined, eventId: string): V3AgentReservation {
  const guildId = member?.guild?.id;
  if (!member || !guildId) return { ok: true, governed: false };
  const cfg = store.getGuild(guildId);
  if (!cfg) return { ok: true, governed: false };
  const trusted = Boolean(cfg.observer_role_id && member.roles?.cache?.has(cfg.observer_role_id));
  const limit = trusted ? v3Config.trustedDailyCalls : v3Config.generalDailyCalls;
  const res = store.reserveAgentAttempt(guildId, member.id, eventId, limit, DAY);
  if (!res.ok) {
    return { ok: false, governed: true, trusted, scope: 'attempt', used: res.used, limit: res.limit, retryAt: res.retryAt };
  }
  return { ok: true, governed: true, trusted, scope: 'attempt', used: res.used, limit: res.limit };
}

// ---- Read-only Governance Info & History Reader for Chat Agent ----

export interface V3HistoryViewerContext {
  guild: Guild;
  viewer?: GuildMember | Role | null;
  allowed?: (channelId: string) => boolean;
}

export const v3HistoryProperties = {
  kind: {
    type: 'string',
    enum: ['constitutions', 'laws', 'proposals', 'cases', 'sanctions', 'whitepaper', 'dossiers', 'precedents'],
    description: '履歴の種類（constitutions / laws / proposals / cases / sanctions / whitepaper / dossiers / precedents）',
  },
  id: { type: 'integer', description: '特定の憲法・法律・議案・事件ID' },
  lawId: { type: 'integer', description: '法律ID（改正前後をたどる場合）' },
  limit: { type: 'integer', description: '取得件数（既定20、最大50）' },
} as const;

export class V3GovernanceHistoryReader {
  private readonly accessedChannels = new Set<string>();

  constructor(
    private readonly guildId: string,
    private readonly ctx: V3HistoryViewerContext,
  ) {}

  private checkChannel(channelId: string | null | undefined, label: string): void {
    if (!channelId) return;
    if (this.ctx.allowed && !this.ctx.allowed(channelId)) {
      throw new Error(`${label}はこの会話の閲覧範囲外のため読めません。`);
    }
    const ch = this.ctx.guild.channels?.cache?.get?.(channelId);
    if (ch && this.ctx.viewer && !ch.permissionsFor?.(this.ctx.viewer)?.has(PermissionFlagsBits.ViewChannel)) {
      throw new Error(`${label}は呼び出した人に閲覧権限がないため読めません。`);
    }
    this.accessedChannels.add(channelId);
  }

  read(args: Record<string, unknown>): unknown {
    const cfg = store.getGuild(this.guildId);
    if (!cfg) return { error: 'このサーバーでは統治機能が初期化されていません。' };
    const kind = String(args.kind ?? 'laws');
    const limit = Math.max(1, Math.min(50, Number(args.limit ?? 20) || 20));
    const id = args.id !== undefined ? Number(args.id) : null;
    const lawId = args.lawId !== undefined ? Number(args.lawId) : null;

    if (kind === 'constitutions') {
      return store.listConstitutions(this.guildId).slice(0, limit).map((c) => ({
        id: c.id,
        version: c.version,
        status: c.status,
        enactedAt: new Date(c.enacted_at).toISOString(),
        content: id && c.id === id ? c.content : c.content.slice(0, 600),
      }));
    }
    if (kind === 'laws') {
      const all = store.listStatutes(this.guildId, false);
      const filtered = lawId
        ? all.filter((s) => s.id === lawId || s.root_id === lawId)
        : id
          ? all.filter((s) => s.id === id)
          : all;
      return filtered.slice(0, limit).map((s) => ({
        id: s.id,
        rootId: s.root_id,
        code: s.code,
        version: s.version,
        status: s.status,
        title: s.title,
        summary: s.summary,
        effectiveAt: new Date(s.effective_at).toISOString(),
        endedAt: s.ended_at ? new Date(s.ended_at).toISOString() : null,
        text: id || lawId ? s.text : undefined,
      }));
    }
    if (kind === 'proposals') {
      this.checkChannel(cfg.parliament_forum_id, '議会');
      const bills = store.listBills(this.guildId, { limit: id ? 200 : limit });
      const filtered = id ? bills.filter((b) => b.id === id) : bills;
      return filtered.slice(0, limit).map((b) => ({
        id: b.id,
        kind: b.kind,
        status: b.status,
        title: b.title,
        summary: b.summary,
        targetStatuteId: b.target_statute_id,
        enactedStatuteId: b.enacted_statute_id,
        approvals: b.votes.filter((v) => v.choice === 'approve').length,
        vetoes: b.votes.filter((v) => v.choice === 'veto').length,
        createdAt: new Date(b.created_at).toISOString(),
        renderedText: id ? b.rendered_text : undefined,
      }));
    }
    if (kind === 'cases') {
      this.checkChannel(cfg.court_forum_id, '裁判所');
      const cases = store.listCases(this.guildId, { limit: id ? 200 : limit });
      const filtered = id ? cases.filter((c) => c.id === id) : cases;
      return filtered.slice(0, limit).map((c) => ({
        id: c.id,
        kind: c.kind,
        status: c.status,
        statuteId: c.statute_id,
        summary: c.summary,
        chosenSanction: c.chosen_sanction,
        createdAt: new Date(c.created_at).toISOString(),
        finalizedAt: c.finalized_at ? new Date(c.finalized_at).toISOString() : null,
        verdicts: id ? c.verdicts : undefined,
      }));
    }
    if (kind === 'sanctions') {
      this.checkChannel(cfg.records_channel_id || cfg.court_forum_id, '記録');
      return store.listActiveSanctions(this.guildId).slice(0, limit).map((s) => ({
        id: s.id,
        caseId: s.case_id,
        statuteId: s.statute_id,
        kind: s.kind,
        status: s.status,
        startedAt: new Date(s.started_at).toISOString(),
        endsAt: s.ends_at ? new Date(s.ends_at).toISOString() : null,
      }));
    }
    if (kind === 'whitepaper') {
      const ch = ensureDefaultCharter(this.guildId);
      return { version: ch.version, title: ch.title, body: ch.body, updatedAt: new Date(ch.updated_at).toISOString() };
    }
    if (kind === 'dossiers') {
      return store.listDossiers(this.guildId, { limit }).map((d) => ({
        topicKey: d.topic_key,
        title: d.title,
        status: d.status,
        background: d.background,
        proPoints: d.pro_points,
        conPoints: d.con_points,
        assessment: d.assessment,
        updatedAt: new Date(d.updated_at).toISOString(),
      }));
    }
    if (kind === 'precedents') {
      return store.listPrecedents(this.guildId, { limit }).map((p) => ({
        id: p.id,
        statuteId: p.statute_id,
        caseId: p.case_id,
        title: p.title,
        outcome: p.outcome,
        violationPattern: p.violation_pattern,
        protectedBoundary: p.protected_boundary,
        takeaway: p.takeaway,
      }));
    }
    throw new Error(`未知の history kind です: ${kind}`);
  }

  checkpoint(): string[] {
    return [...this.accessedChannels];
  }

  restore(channels: unknown): void {
    if (!Array.isArray(channels)) throw new Error('invalid governance history checkpoint');
    for (const ch of channels) {
      if (typeof ch === 'string') this.accessedChannels.add(ch);
    }
  }

  assertCurrent(): void {
    for (const chId of this.accessedChannels) {
      this.checkChannel(chId, '統治チャンネル');
    }
  }
}

const BILL_STATE_JA: Record<BillRecord['status'], string> = {
  drafting: '起草中',
  review: '憲法審査中',
  deliberating: '公開熟議中',
  ballot: '公開投票中',
  enacted: '成立',
  rejected: '不成立',
  vetoed: '拒否権により否決',
};

const CASE_STATE_JA: Record<CaseRecord['status'], string> = {
  defense: '非公開弁明受付中',
  trial: '一次審査中',
  appeal_window: '再審査受付中',
  appeal: '再審査中',
  final_window: '最終弁明受付中',
  final_review: '最終審査中',
  enforcing: '措置適用中',
  finalized: '確定',
  acquitted: '規約違反なし',
  dismissed: '審査終了',
};

export function runV3GovernanceInfo(
  ctx: { guild: Guild; member?: GuildMember | null; viewer?: GuildMember | Role | null; channelScope?: unknown },
  args: Record<string, unknown>,
  history?: V3GovernanceHistoryReader,
): string {
  const guildId = ctx.guild.id;
  const cfg = store.getGuild(guildId);
  if (!cfg) return 'このサーバーでは統治機能が初期化されていません。';
  const action = String(args.action ?? 'status');

  const requireVisible = (channelId: string | null | undefined, label: string) => {
    if (!channelId) return;
    const ch = ctx.guild.channels?.cache?.get?.(channelId);
    const viewer = ctx.viewer ?? ctx.member;
    if (ch && viewer && !ch.permissionsFor?.(viewer)?.has(PermissionFlagsBits.ViewChannel)) {
      throw new Error(`${label}は呼び出した人に閲覧権限がないため読めません。`);
    }
  };

  if (action === 'history') {
    const reader = history ?? new V3GovernanceHistoryReader(guildId, { guild: ctx.guild, viewer: ctx.viewer ?? ctx.member });
    const json = JSON.stringify(reader.read(args));
    const offset = Number(args.offset ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= json.length) {
      throw new Error('offset が不正です。');
    }
    const end = Math.min(offset + 4000, json.length);
    if (offset === 0 && end === json.length) return json;
    return JSON.stringify({
      page: {
        encoding: 'json_fragment',
        offset,
        nextOffset: end < json.length ? end : null,
        totalCharacters: json.length,
        content: json.slice(offset, end),
      },
    });
  }

  const site = lawSiteLink(guildId);
  const siteLine = site ? `公開場所: ${site}\n` : '';

  if (action === 'status') {
    requireVisible(cfg.parliament_forum_id, '議会');
    requireVisible(cfg.court_forum_id, '審査');
    const constitution = store.getActiveConstitution(guildId);
    const statutes = store.listStatutes(guildId, true);
    const activeBills = store.listBills(guildId, { activeOnly: true });
    const activeCases = store.listCases(guildId, { activeOnly: true });
    const wp = whitepaperSiteLink(guildId);
    return [
      `状態: ${cfg.status === 'active' ? '稼働中' : '一時停止中'} / 措置適用: ${cfg.enforcement_mode === 'live' ? '実適用' : '記録のみ'}`,
      `憲法: v${constitution?.version ?? '?'}`,
      cfg.records_channel_id ? `記録 <#${cfg.records_channel_id}>　投票 <#${cfg.ballot_channel_id}>` : `投票: <#${cfg.ballot_channel_id}>`,
      site ? `公開規約集: ${site}` : null,
      wp ? `白書・論点台帳・適用基準: ${wp}` : null,
      `現行規約: ${statutes.length}件`,
      `審議中議案: ${activeBills.filter((b) => b.status === 'drafting' || b.status === 'review').length}件 / 熟議中: ${activeBills.filter((b) => b.status === 'deliberating').length}件 / 投票中: ${activeBills.filter((b) => b.status === 'ballot').length}件`,
      `審査中案件: ${activeCases.length}件`,
      ...formatGuildTimingLines(cfg),
    ]
      .filter(Boolean)
      .join('\n');
  }

  if (action === 'constitution') {
    const constitution = store.getActiveConstitution(guildId);
    return constitution ? `${siteLine}現行憲法 v${constitution.version}\n\n${constitution.content}` : '現行憲法がありません。';
  }

  if (action === 'institutions' || action === 'procedures') {
    return [
      '統治v3はコミュニティ自主規約の透明・適法な運用を目的とした仕組みです（現実の日本法・Discord利用規約・運営者の法的義務が常に最優先されます）。',
      '・規約整備（議会）：公開チャンネルの文脈・運用白書・論点台帳・適用基準集を踏まえて起草 → 独立3席の適合性審査 → 12時間公開熟議 → 12時間オブザーバー拒否権投票 → 7日後点検。',
      '・自律巡回：公開チャンネルのみを非享受的な情報解析として巡回し、@通報 を受付。違反疑いはライブ検証後に非公開審査へ付託。',
      '・独立審査パネル：当事者への非公開通知（DM／非公開スレッド）と非公開弁明 → 独立3席審査 → 再審査機会。重大な利用制限は三段階全席一致が必須で、無期限制限はオブザーバー2名合意で個別解除（/pardon）。適合性審査は /challenge。',
    ].join('\n');
  }

  if (action === 'laws') {
    const statutes = store.listStatutes(guildId, true);
    return (
      siteLine +
      (statutes.map((s) => `法律 #${s.id} ${s.title} (${s.code} v${s.version}) / 施行 ${new Date(s.effective_at).toISOString()}`).join('\n') ||
        '現行法はありません。')
    );
  }

  if (action === 'law') {
    const statutes = store.listStatutes(guildId, true);
    const id = args.id !== undefined ? Number(args.id) : null;
    const title = String(args.title ?? '').trim();
    const law = id
      ? statutes.find((s) => s.id === id)
      : statutes.find((s) => s.title === title || s.code === title) ?? statutes.find((s) => s.title.includes(title));
    if (!law) throw new Error('指定された現行法が見つかりません。');
    return `${siteLine}法律 #${law.id} ${law.title}（${law.code} v${law.version}）\n\n${law.text}`;
  }

  if (action === 'proposals') {
    requireVisible(cfg.parliament_forum_id, '議会');
    const bills = store.listBills(guildId, { limit: 30 });
    return (
      bills.map((b) => `議案 #${b.id} / ${BILL_STATE_JA[b.status]} / ${b.title}`).join('\n') || '議案はありません。'
    );
  }

  if (action === 'proposal') {
    requireVisible(cfg.parliament_forum_id, '議会');
    const bills = store.listBills(guildId, { limit: 100 });
    const id = args.id !== undefined ? Number(args.id) : null;
    const title = String(args.title ?? '').trim();
    const bill = id ? bills.find((b) => b.id === id) : bills.find((b) => b.title === title || b.title.includes(title));
    if (!bill) throw new Error('指定された議案が見つかりません。');
    const approvals = bill.votes.filter((v) => v.choice === 'approve').length;
    const vetoes = bill.votes.filter((v) => v.choice === 'veto').length;
    return [
      `議案 #${bill.id} / ${BILL_STATE_JA[bill.status]} / ${bill.title}`,
      bill.summary,
      `投票: 賛成 ${approvals} / 拒否 ${vetoes}（対象オブザーバー ${bill.roster.length}名）`,
      bill.rendered_text ?? '本文は起草中',
    ].join('\n');
  }

  if (action === 'cases') {
    requireVisible(cfg.court_forum_id, '審査');
    const cases = store.listCases(guildId, { limit: 30 });
    return (
      cases
        .map((c) => `審査案件 #${c.id} / ${c.kind === 'constitutional' ? '規約適合性審査' : '規約違反の審査'} / ${CASE_STATE_JA[c.status]} / ${c.summary}`)
        .join('\n') || '審査案件はありません。'
    );
  }

  if (action === 'case') {
    requireVisible(cfg.court_forum_id, '審査');
    const cases = store.listCases(guildId, { limit: 100 });
    const id = args.id !== undefined ? Number(args.id) : null;
    const title = String(args.title ?? '').trim();
    const entry = id ? cases.find((c) => c.id === id) : cases.find((c) => c.summary.includes(title));
    if (!entry) throw new Error('指定された審査案件が見つかりません。');
    return [
      `審査案件 #${entry.id} / ${entry.kind === 'constitutional' ? '規約適合性審査' : '規約違反の審査'} / ${CASE_STATE_JA[entry.status]}`,
      `概要: ${entry.summary}`,
      entry.statute_id ? `対象規約: 規約 #${entry.statute_id}` : null,
      entry.chosen_sanction ? `決定措置: ${entry.chosen_sanction.kind}` : null,
    ]
      .filter(Boolean)
      .join('\n');
  }

  if (action === 'administration' || action === 'administrative_act') {
    requireVisible(cfg.records_channel_id || cfg.ballot_channel_id, '記録');
    const sanctions = store.listActiveSanctions(guildId);
    return (
      sanctions
        .map((s) => `執行 #${s.id} / 事件 #${s.case_id} / 法律 #${s.statute_id} / ${s.kind} (${s.status})`)
        .join('\n') || '執行中の処分はありません。'
    );
  }

  throw new Error(`未知の governance action です: ${action}`);
}
