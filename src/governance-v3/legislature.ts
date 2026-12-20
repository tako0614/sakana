import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  type Guild,
} from 'discord.js';
import { callStructuredAI, runIndependentPanel, runToolAssistedInvestigation, type InvestigationTool } from './ai.js';
import {
  buildHolisticGovernanceContext,
  buildPublicArchiveAtlas,
  recordBillOutcomeInDossiers,
  sanitizePublicDocText,
  searchPublicArchiveDigest,
  summarizePublicChannelActivity,
  updateCharterOperatingNote,
  upsertSanitizedDossier,
  type DossierUpdateInput,
  type HolisticGovernanceContext,
} from './documents.js';
import { billSiteLink, lawSiteLink, syncLawSiteForGuild } from './lawsite.js';
import { collectPublicChannelMap } from './patrol.js';
import { getRegisteredRoleBindings } from './roles.js';
import { store } from './schema.js';
import { formatSanctionJa, renderCompactBillCard, renderStatuteText, validateStatuteSpec } from './statute.js';
import { computeRestrictionDelta, evaluateBallotConfidence } from './voting.js';
import {
  DAY,
  HOUR,
  MINUTE,
  cleanPublicText,
  isRecord,
  retryBackoffMs,
  type BillRecord,
  type ConstitutionalReviewOutput,
  type GuildConfig,
  type StatuteRecord,
  type StatuteSpec,
} from './types.js';

const LEGISLATIVE_COOLDOWN_MS = 2 * MINUTE;
const MAX_ACTIVE_BILLS = 5;
const DELIBERATION_HOURS = 12;
const MAX_DRAFT_REVISIONS = 2;

const NO_MENTIONS = { parse: [] as [] };

// ---- Discord helpers ----

async function fetchSendableChannel(guild: Guild, channelId: string) {
  if (!channelId) return null;
  const ch = await guild.channels.fetch(channelId, { force: true, cache: false }).catch(() => null);
  if (!ch || ch.isDMBased() || !('send' in ch)) return null;
  return ch;
}

async function postParliamentLog(guild: Guild, cfg: GuildConfig, content: string): Promise<void> {
  const ch = await fetchSendableChannel(guild, cfg.parliament_log_thread_id || cfg.records_channel_id);
  if (!ch) return;
  await ch.send({ content: content.slice(0, 1950), allowedMentions: NO_MENTIONS }).catch((err) => {
    console.error('[gov3] failed to post parliament log:', err);
  });
}

function billThreadName(status: BillRecord['status'], title: string): string {
  const prefix: Record<BillRecord['status'], string> = {
    drafting: '【起草中】',
    review: '【審査中】',
    deliberating: '【熟議中】',
    ballot: '【投票中】',
    enacted: '【成立】',
    vetoed: '【否決】',
    rejected: '【見送り】',
  };
  return `${prefix[status]}${cleanPublicText(title, 82)}`;
}

async function openBillThread(guild: Guild, cfg: GuildConfig, bill: BillRecord, statusFooter: string): Promise<string | null> {
  if (bill.thread_id) return bill.thread_id;
  if (!cfg.parliament_forum_id) return null;
  const forum = await guild.channels.fetch(cfg.parliament_forum_id, { force: true, cache: false }).catch(() => null);
  if (!forum || forum.type !== ChannelType.GuildForum) return null;
  const kindLabel = bill.kind === 'amend' ? '法改正案' : bill.kind === 'repeal' ? '法廃止案' : '新法案';
  const webUrl = billSiteLink(guild.id, bill.id);
  const card = renderCompactBillCard(bill.spec, bill.summary);
  const body = [
    `## ${cleanPublicText(bill.title, 90)}（${kindLabel} #${bill.id}）`,
    card,
    '',
    statusFooter,
    webUrl ? `📄 [全文・3席憲法審査の記録をWebで見る](${webUrl})` : '',
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 1950);
  const thread = await forum.threads.create({
    name: billThreadName(bill.status, bill.title),
    autoArchiveDuration: 10080,
    message: { content: body, allowedMentions: NO_MENTIONS },
  });
  return thread.id;
}

async function postToBillThread(
  guild: Guild,
  bill: BillRecord,
  content: string,
  options: { archive?: boolean; rename?: boolean } = {},
): Promise<void> {
  if (!bill.thread_id) return;
  const ch = await guild.channels.fetch(bill.thread_id, { force: true, cache: false }).catch(() => null);
  if (!ch || !ch.isThread()) return;
  if (ch.locked) await ch.setLocked(false).catch(() => {});
  if (ch.archived) await ch.setArchived(false).catch(() => {});
  if (options.rename && 'setName' in ch && typeof ch.setName === 'function') {
    const targetName = billThreadName(bill.status, bill.title);
    if (ch.name !== targetName) await ch.setName(targetName).catch(() => {});
  }
  await ch.send({ content: content.slice(0, 1950), allowedMentions: NO_MENTIONS }).catch(() => {});
  if (options.archive) {
    await ch.setLocked(true).catch(() => {});
    await ch.setArchived(true).catch(() => {});
  }
}

// ---- Stage 0: Periodic Audit Signal ----

export function ensurePeriodicAuditSignal(guildId: string, now = Date.now()): boolean {
  const statutes = store.listStatutes(guildId, true);
  if (!statutes.length) return false;
  const cursor = store.getCursor(guildId);
  // Autonomous server-wide legal audit every 2 days when active ($0 when quiet).
  if (cursor && now - cursor.last_audit_at < 2 * DAY) return false;
  if (!store.hasRecentGovernanceActivity(guildId, now - 7 * DAY)) return false;
  store.upsertCursor(guildId, { last_audit_at: now });
  const auditSlot = Math.floor(now / (2 * DAY));
  const summaryList = statutes.map((s) => `#${s.id} ${s.title}`).join('、').slice(0, 400);
  return Boolean(
    store.recordSignal({
      guildId,
      kind: 'system_audit',
      dedupeKey: `system-audit:${guildId}:${auditSlot}`,
      title: 'サーバー全体の包括法整備・現行規約監査',
      body: `ツールを用いて現行規約（${summaryList}）、蓄積された課題・場面、直近の審査結果（違反なし・ギャップ含む）、および公開チャンネルの活動実態を調査し、①実効性の弱い規約の改正（削除・緊急保全削除・timeout・burstTrigger等）、②深刻な実害に対する未整備領域の新設、③過剰・曖昧な規約の明確化または緩和を能動的に起案してください。`,
      now,
    }),
  );
}

// ---- Stage 1: Synthesize & Consolidate Unified Inbox ----

interface SynthesizedAction {
  action: 'enact' | 'amend' | 'repeal' | 'guidance' | 'maintain' | 'ignore';
  targetStatuteId: number | null;
  title: string;
  summary: string;
  rationale: string;
  signalIds: number[];
}

interface SynthesisBundle {
  actions: SynthesizedAction[];
  dossierUpdates: DossierUpdateInput[];
  charterNote: string | null;
}

function validateSynthesis(
  raw: unknown,
  validSignalIds: ReadonlySet<number>,
  activeStatuteIds: ReadonlySet<number>,
): SynthesisBundle {
  if (!isRecord(raw) || !Array.isArray(raw.actions)) {
    throw new Error('output must be {"actions":[...]}');
  }
  const out: SynthesizedAction[] = [];
  for (const entry of raw.actions.slice(0, 12)) {
    if (!isRecord(entry)) throw new Error('each action must be an object');
    const action = entry.action as SynthesizedAction['action'];
    if (!['enact', 'amend', 'repeal', 'guidance', 'maintain', 'ignore'].includes(action)) {
      throw new Error(`invalid action: ${String(entry.action)}`);
    }
    const rawIds = Array.isArray(entry.signalIds) ? entry.signalIds.map(Number) : [];
    const signalIds = [...new Set(rawIds)].filter((id) => validSignalIds.has(id));
    if (!signalIds.length) throw new Error('each action must reference at least one valid signalId from DATA.signals[].id');
    const rawTarget = entry.targetStatuteId === null || entry.targetStatuteId === undefined
      ? null
      : Number(entry.targetStatuteId);
    const targetStatuteId = (action === 'amend' || action === 'repeal') ? rawTarget : null;
    if (action === 'amend' || action === 'repeal') {
      if (targetStatuteId === null || !activeStatuteIds.has(targetStatuteId)) {
        throw new Error(`${action} requires an active numeric targetStatuteId from DATA.activeStatutes`);
      }
    }
    const title = typeof entry.title === 'string' ? entry.title.trim() : '';
    const summary = typeof entry.summary === 'string' ? entry.summary.trim() : '';
    const rationale = typeof entry.rationale === 'string' ? entry.rationale.trim() : '';
    if (action !== 'ignore' && (!title || title.length > 80 || !summary || summary.length > 300 || !rationale || rationale.length > 600)) {
      throw new Error('non-ignore actions require concise Japanese title (<=80), summary (<=300), rationale (<=600)');
    }
    out.push({
      action,
      targetStatuteId,
      title: title || '雑談・対象外',
      summary: summary || '立法対象外の雑談',
      rationale: rationale || 'ルール制定の要望ではないため対応不要',
      signalIds,
    });
  }

  const dossierUpdates: DossierUpdateInput[] = [];
  if (Array.isArray(raw.dossierUpdates)) {
    for (const d of raw.dossierUpdates.slice(0, 4)) {
      if (!isRecord(d)) continue;
      const topicKey = typeof d.topicKey === 'string' ? d.topicKey.trim() : '';
      const title = typeof d.title === 'string' ? d.title.trim() : '';
      if (!topicKey || !title) continue;
      const status = d.status === 'open' || d.status === 'resolved' || d.status === 'deferred' ? d.status : 'open';
      const strList = (v: unknown) =>
        Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 5) : [];
      dossierUpdates.push({
        topicKey,
        title,
        status,
        background: typeof d.background === 'string' ? d.background.trim() : undefined,
        proPoints: strList(d.proPoints),
        conPoints: strList(d.conPoints),
        historyNote: typeof d.historyNote === 'string' && d.historyNote.trim() ? d.historyNote.trim() : null,
        assessment: typeof d.assessment === 'string' ? d.assessment.trim() : undefined,
      });
    }
  }
  const charterNote =
    typeof raw.charterNote === 'string' && raw.charterNote.trim().length >= 8 ? raw.charterNote.trim().slice(0, 260) : null;

  return { actions: out, dossierUpdates, charterNote };
}

export async function runLegislativeInbox(guild: Guild, cfg: GuildConfig, now = Date.now()): Promise<BillRecord[]> {
  if (cfg.status !== 'active') return [];
  const constitution = store.getActiveConstitution(guild.id);
  if (!constitution) return [];

  const pending = store.listPendingSignals(guild.id, now, 30);
  if (!pending.length) return [];

  const cursor = store.getCursor(guild.id);
  if (cursor && cursor.last_legislative_at > 0 && now - cursor.last_legislative_at < LEGISLATIVE_COOLDOWN_MS) {
    return [];
  }
  const activeBills = store.listBills(guild.id, { activeOnly: true, limit: 20 });
  if (activeBills.length >= MAX_ACTIVE_BILLS) {
    store.deferSignals(
      guild.id,
      pending.map((s) => s.id),
      now + 2 * HOUR,
      'active_bill_capacity_full',
      now,
    );
    return [];
  }

  const activeStatutes = store.listStatutes(guild.id, true);
  const validSignalIds = new Set(pending.map((s) => s.id));
  const activeStatuteIds = new Set(activeStatutes.map((s) => s.id));
  const busyStatuteIds = new Set(
    activeBills.map((b) => b.target_statute_id).filter((id): id is number => id !== null),
  );

  const holistic = buildHolisticGovernanceContext(guild.id, now);
  const publicChannels = await collectPublicChannelMap(guild, cfg).catch(() => new Map<string, string>());
  const archiveDigest = searchPublicArchiveDigest({
    guildId: guild.id,
    signalTexts: [...pending]
      .sort((a, b) => b.created_at - a.created_at)
      .slice(0, 10)
      .map((s) => `${s.title} ${s.body}`),
    allowedPublicChannels: publicChannels,
    windowDays: 30,
    now,
  });

  const legislativeTools: InvestigationTool[] = [
    {
      definition: {
        type: 'function',
        function: {
          name: 'inspect_active_statutes',
          description: 'Read FULL details of every active statute (articles, offense elements, exceptions, exact sanctions, deleteOnViolation, emergencyDelete, burstTrigger, scopeChannelIds) to find toothless rules, missing protections, or ambiguity.',
          parameters: { type: 'object', properties: {} },
        },
      },
      execute: async () => ({
        statutes: activeStatutes.map((s) => ({
          id: s.id,
          code: s.code,
          version: s.version,
          title: s.title,
          summary: s.summary,
          articles: s.spec.articles,
          offense: s.spec.offense,
        })),
      }),
    },
    {
      definition: {
        type: 'function',
        function: {
          name: 'inspect_issues_and_scenes',
          description: 'Inspect accumulated L2 community issues with their independent claims/counter-evidence, recent L1 anonymized scenes across channels, and L3 post-enactment evaluations.',
          parameters: { type: 'object', properties: {} },
        },
      },
      execute: async () => ({
        issues: store.listIssues(guild.id, 20).map((issue) => ({
          id: issue.id,
          topicKey: issue.topic_key,
          title: issue.title,
          status: issue.status,
          question: issue.question,
          protectedActivity: issue.protected_activity,
          hypothesis: issue.hypothesis,
          claims: store.listValidClaimsForIssue(guild.id, issue.id).map((c) => ({
            kind: c.kind,
            assertion: c.assertion,
          })),
        })),
        recentScenes: store.listActiveScenes(guild.id, { limit: 20 }).map((sc) => ({
          kind: sc.kind,
          activity: sc.activity,
          obstruction: sc.obstruction,
          consequence: sc.consequence,
          protectedActivities: sc.protected_activities,
        })),
        evaluations: store.listEvaluations(guild.id, { limit: 15 }),
      }),
    },
    {
      definition: {
        type: 'function',
        function: {
          name: 'inspect_recent_cases_and_gaps',
          description: 'Inspect anonymized recent moderation review outcomes (including acquittals, split decisions, and chosen sanctions — zero personal data) plus recent bills to find real-world rule gaps.',
          parameters: { type: 'object', properties: {} },
        },
      },
      execute: async () => ({
        cases: store.listCases(guild.id, { limit: 15 }).map((c) => ({
          caseId: c.id,
          kind: c.kind,
          status: c.status,
          statuteId: c.statute_id,
          summary: sanitizePublicDocText(c.summary, 280),
          chosenSanction: c.chosen_sanction,
          verdicts: c.verdicts.map((v) => ({
            stage: v.stage,
            verdict: v.verdict,
            sanction: v.sanction,
            reasons: v.reasons.slice(0, 2),
          })),
        })),
        recentBills: store.listBills(guild.id, { limit: 12 }).map((b) => ({
          billId: b.id,
          kind: b.kind,
          status: b.status,
          title: b.title,
          rationale: sanitizePublicDocText(b.rationale, 200),
          approvals: b.votes.filter((v) => v.choice === 'approve').length,
          vetoes: b.votes.filter((v) => v.choice === 'veto').length,
        })),
      }),
    },
    {
      definition: {
        type: 'function',
        function: {
          name: 'search_public_archive',
          description: 'Search the past 30 days of verified PUBLIC channels (anonymized speakers, deleted posts excluded) by Japanese/English keywords to verify real community discussions and recurring harms before legislating.',
          parameters: {
            type: 'object',
            properties: {
              keywords: {
                type: 'array',
                items: { type: 'string' },
                description: '1-6 search keywords (e.g. ["詐欺", "フィッシング", "性的", "広告", "スパム"])',
              },
              windowDays: { type: 'integer', description: 'Lookback days (1-30, default 30)' },
            },
            required: ['keywords'],
          },
        },
      },
      execute: async (args) => {
        const kws = Array.isArray(args.keywords)
          ? args.keywords.filter((x): x is string => typeof x === 'string' && x.trim().length >= 2).slice(0, 6)
          : [];
        if (!kws.length) return { matchedMessages: 0, excerpts: [] };
        const windowDays = Math.max(1, Math.min(30, Number(args.windowDays) || 30));
        const res = searchPublicArchiveDigest({
          guildId: guild.id,
          signalTexts: kws,
          allowedPublicChannels: publicChannels,
          windowDays,
          now,
        });
        return res ?? { keywords: kws, windowDays, matchedMessages: 0, distinctSpeakers: 0, distinctChannels: 0, excerpts: [] };
      },
    },
    {
      definition: {
        type: 'function',
        function: {
          name: 'sample_public_channel_activity',
          description: 'Inspect the overall public channel landscape (top active public channels over 7 days and recent batch observation summaries) to understand server-wide activity and norms.',
          parameters: { type: 'object', properties: {} },
        },
      },
      execute: async () => ({
        archiveAtlas: buildPublicArchiveAtlas({
          guildId: guild.id,
          allowedPublicChannels: publicChannels,
          now,
        }),
        channels: summarizePublicChannelActivity({
          guildId: guild.id,
          allowedPublicChannels: publicChannels,
          windowDays: 7,
          now,
        }),
        livingWhitepaper: holistic.charter.body.slice(0, 4500),
        recentBatches: store.listRecentBatches(guild.id, 15).map((b) => ({
          channelName: b.channel_name,
          messageCount: b.message_count,
          status: b.status,
          summary: b.summary,
        })),
      }),
    },
  ];

  const { result: synthesis, toolCallsUsed } = await runToolAssistedInvestigation<SynthesisBundle>({
    guildId: guild.id,
    purpose: 'legislature.synthesize',
    thinking: 'enabled',
    maxTurns: 6,
    tools: legislativeTools,
    instruction: `You are the Autonomous Tool-Assisted Legislative Synthesis Committee.
You are responsible for PROACTIVELY investigating the entire server's legal health and proposing concrete, well-crafted community statutes (enact / amend / repeal) — NEVER passively rubber-stamping "maintain" without first inspecting the facts!

MANDATORY INVESTIGATION STEP:
Before returning your JSON decision, ALWAYS use your read-only tools (inspect_active_statutes, inspect_issues_and_scenes, inspect_recent_cases_and_gaps, search_public_archive, sample_public_channel_activity) to examine:
1. Full details of EVERY active statute (do any active rules for real harms only have "reprimand", or lack deleteOnViolation / emergencyDelete / timeout / burstTrigger?).
2. All accumulated L2 issues, L1 scenes, recent anonymized case outcomes (especially acquittals revealing element gaps!), and enforcement_gap signals.
3. Relevant 30-day public channel discussions via search_public_archive when a signal mentions a concrete harm or topic.

CORE LEGISLATIVE PRINCIPLES:
1. Constitution as Supreme Authority: Strictly respect DATA.constitutionSummary (free speech, protection of criticism/satire/banter/research/rescue/own-work sharing, non-retroactivity, generality, proportionality). NEVER attempt to amend the Constitution — you ONLY legislate ordinary statutes.
2. External Law Priority ≠ Doing Nothing: Even though real-world law & Discord ToS always take legal precedence, the server STILL needs clear, enforceable community statutes (with deleteOnViolation, emergencyDelete, timeout, attachments, prison as proportionate) so the automated moderation system can immediately protect members from concrete harms! NEVER use "real-world law / Discord ToS handles it" as an excuse to skip proposing an enforceable community statute for concrete harms.
3. PROACTIVE REFORM & GAP CLOSURE:
   - Actively propose "amend" when an existing active statute is toothless (e.g., reprimand-only for attack organization or off-channel ads, or missing emergencyDelete/timeout/burstTrigger for doxxing/spam/prompt-injection) or has ambiguous elements causing friction/acquittals.
   - Actively propose "enact" when real concrete harms observed in cases/reports/public channels (e.g., phishing/scams/impersonation, concrete threats/targeted harassment, non-consensual sexual demands/NSFW harassment, doxxing, raids) lack effective coverage — while writing crisp exceptions protecting free discussion, criticism, satire, jokes, and rescue consultations.
   - Actively propose "repeal" or narrowing "amend" if an existing rule causes chilling effects on innocent speech.
   - Use "maintain" / "guidance" ONLY when you verified via tools that existing statutes ALREADY cover the harm with adequate sanctions AND clear exceptions, or when the signal is purely a vague philosophical debate with no actionable rule gap.
   - You may propose up to ${Math.max(1, MAX_ACTIVE_BILLS - activeBills.length)} distinct bills in ONE synthesis pass when multiple real gaps or weak statutes exist!
4. Independent Consolidation & Veto Respect: Merge signals on the same topic into ONE action. Never target a statute ID already in activeBills. If a past bill was vetoed, do NOT blindly re-submit an identical draft — narrow its scope and strengthen protected-speech exceptions to address why it was vetoed.
5. Structured Institutional Memory (dossierUpdates / charterNote): Update dossierUpdates with balanced pros/cons/assessment (zero user IDs, handles, or verbatim quotes).
6. Account for every pending signal ID in at least one action (if you discover an additional server-wide legal gap during your tool audit beyond the specific signals, attach it to the audit/most relevant pending signal ID!).
Return JSON:
{
  "actions": [{"action":"enact|amend|repeal|guidance|maintain|ignore","targetStatuteId":null or active statute id,"title":"plain Japanese <=60 chars","summary":"1 sentence <=200 chars","rationale":"1-2 sentences <=400 chars","signalIds":[1,2]}],
  "dossierUpdates": [{"topicKey":"short-ascii-slug","title":"論点名 <=60 chars","status":"open|resolved|deferred","background":"抽象化した背景","proPoints":["推進・対策視点"],"conPoints":["慎重・余地保護視点"],"historyNote":"今回の推移","assessment":"現時点の評価"}],
  "charterNote": null or "白書に追記すべき継続的運用方針1文（該当なしはnull）"
}`,
    data: {
      constitutionSummary: constitution.content.slice(0, 3000),
      holisticContext: holistic,
      archiveDigest,
      activeStatutes: activeStatutes.map((s) => ({
        id: s.id,
        code: s.code,
        title: s.title,
        summary: s.summary,
        hasOffense: Boolean(s.spec.offense),
        guidance: s.spec.offense?.guidance ?? null,
        sanctions: s.spec.offense?.sanctions.map((o) => o.kind) ?? [],
        deleteOnViolation: Boolean(s.spec.offense?.deleteOnViolation),
        emergencyDelete: Boolean(s.spec.offense?.emergencyDelete),
      })),
      activeBills: activeBills.map((b) => ({
        id: b.id,
        kind: b.kind,
        targetStatuteId: b.target_statute_id,
        title: b.title,
        status: b.status,
      })),
      signals: pending.map((s) => ({
        id: s.id,
        kind: s.kind,
        title: s.title,
        body: s.body,
      })),
    },
    validate: (raw) => validateSynthesis(raw, validSignalIds, activeStatuteIds),
  });
  const actions = synthesis.actions;
  for (const du of synthesis.dossierUpdates) {
    upsertSanitizedDossier(guild.id, du, now);
  }
  if (synthesis.charterNote) {
    updateCharterOperatingNote(guild.id, synthesis.charterNote, now);
  }

  store.upsertCursor(guild.id, { last_legislative_at: now });
  const pendingById = new Map(pending.map((s) => [s.id, s]));
  const createdBills: BillRecord[] = [];
  const skippedByGuard: Array<{ title: string; reason: string }> = [];
  const usedTargets = new Set<number>(busyStatuteIds);
  const usedTitles = new Set<string>(activeBills.map((b) => b.title.normalize('NFKC').toLowerCase()));
  let slotsLeft = Math.max(0, MAX_ACTIVE_BILLS - activeBills.length);
  const usedOriginAuthors = new Set<string>();
  const consumedIds = new Set<number>();
  const deferredEntries: Array<{ ids: number[]; reason: string }> = [];

  for (const act of actions) {
    if (act.action !== 'enact' && act.action !== 'amend' && act.action !== 'repeal') {
      for (const id of act.signalIds) consumedIds.add(id);
      continue;
    }
    if (act.targetStatuteId !== null && usedTargets.has(act.targetStatuteId)) {
      deferredEntries.push({ ids: act.signalIds, reason: 'target_statute_busy' });
      continue;
    }
    const normTitle = act.title.normalize('NFKC').toLowerCase();
    if (usedTitles.has(normTitle)) {
      for (const id of act.signalIds) consumedIds.add(id);
      continue;
    }
    if (slotsLeft <= 0) {
      skippedByGuard.push({ title: act.title, reason: 'active_bill_capacity_full' });
      deferredEntries.push({ ids: act.signalIds, reason: 'active_bill_capacity_full' });
      continue;
    }

    const linkedSignals = act.signalIds.map((id) => pendingById.get(id)).filter((s): s is NonNullable<typeof s> => Boolean(s));
    const hasObjectiveSystemOrigin = linkedSignals.some(
      (s) => s.kind === 'enforcement_gap' || s.kind === 'case_feedback' || s.kind === 'post_enactment_review' || s.kind === 'system_audit',
    );
    const authorIds = [...new Set(linkedSignals.map((s) => s.author_id).filter((a): a is string => Boolean(a)))];
    const singleOriginAuthor = !hasObjectiveSystemOrigin && authorIds.length === 1 ? authorIds[0]! : null;

    // Single-Author Agenda Cap: defer (never silently drop!) excess non-system bills from the same single author within 7d
    if (
      singleOriginAuthor &&
      (usedOriginAuthors.has(singleOriginAuthor) || store.countAuthorOriginBillsSince(guild.id, singleOriginAuthor, now - 7 * DAY) >= 1)
    ) {
      skippedByGuard.push({ title: act.title, reason: 'single_author_weekly_cap' });
      deferredEntries.push({ ids: act.signalIds, reason: 'single_author_weekly_cap' });
      continue;
    }

    const bill = store.createBill({
      guildId: guild.id,
      kind: act.action,
      targetStatuteId: act.targetStatuteId,
      title: act.title,
      summary: act.summary,
      rationale: act.rationale,
      signalIds: act.signalIds,
      originAuthorId: singleOriginAuthor,
      now,
    });
    createdBills.push(bill);
    for (const id of act.signalIds) consumedIds.add(id);
    if (act.targetStatuteId !== null) usedTargets.add(act.targetStatuteId);
    usedTitles.add(normTitle);
    if (singleOriginAuthor) usedOriginAuthors.add(singleOriginAuthor);
    slotsLeft--;
  }

  // Non-evaporation axiom: consume ONLY handled signals; defer capacity-skipped or omitted signals!
  if (consumedIds.size > 0) {
    store.consumeSignals(guild.id, [...consumedIds], now, 'synthesized');
  }
  const deferredSet = new Set<number>();
  for (const entry of deferredEntries) {
    const ids = entry.ids.filter((id) => !consumedIds.has(id));
    if (ids.length) {
      store.deferSignals(guild.id, ids, now + 2 * HOUR, entry.reason, now);
      for (const id of ids) deferredSet.add(id);
    }
  }
  const omittedIds = pending.map((s) => s.id).filter((id) => !consumedIds.has(id) && !deferredSet.has(id));
  if (omittedIds.length) {
    store.deferSignals(guild.id, omittedIds, now + HOUR, 'omitted_by_synthesis', now);
  }

  store.audit(guild.id, 'ai', 'legislature.synthesize', 'guild', guild.id, {
    signals: pending.length,
    toolCallsUsed,
    billsCreated: createdBills.map((b) => b.id),
    skippedByGuard,
    decisions: actions.map((a) => ({ action: a.action, title: a.title, rationale: a.rationale.slice(0, 120) })),
  }, now);

  if (createdBills.length > 0 || actions.some((a) => a.action === 'guidance')) {
    const lines = actions
      .filter((a) => a.action !== 'ignore')
      .slice(0, 6)
      .map((a) => `・[${a.action}] ${cleanPublicText(a.title, 60)} — ${cleanPublicText(a.rationale, 120)}`);
    if (lines.length) {
      await postParliamentLog(
        guild,
        cfg,
        `🧭 **自律立法調査ログ**（ツール参照 ${toolCallsUsed}回 / 起案 ${createdBills.length}件）\n${lines.join('\n')}`,
      );
    }
  }

  return createdBills;
}

// ---- Stage 1b: Draft Statute ----

async function draftBillSpec(
  guild: Guild,
  bill: BillRecord,
  constitutionContent: string,
  activeStatutes: readonly StatuteRecord[],
  holistic: HolisticGovernanceContext,
): Promise<{ spec: StatuteSpec; renderedText: string }> {
  const bindings = getRegisteredRoleBindings(guild.id);
  const target = bill.target_statute_id ? activeStatutes.find((s) => s.id === bill.target_statute_id) ?? null : null;
  const availableSanctions = [
    { kind: 'reprimand', durationSeconds: null, note: '軽微・初回違反向けの注意（記録のみ）' },
    { kind: 'delete_message', durationSeconds: null, note: '該当違反投稿の削除' },
    { kind: 'timeout', maxDurationSeconds: 28 * 86_400, note: 'Discord標準タイムアウト（10分〜28日。スパム・荒らし・個人情報晒し・再犯に有効。deleteMessage:true併用可）' },
    ...bindings
      .filter((b) => b.kind !== 'arrest')
      .map((b) => ({
        kind: b.kind,
        maxDurationSeconds: b.kind === 'life' ? null : b.kind === 'prison' ? 30 * 86_400 : 7 * 86_400,
        note: b.kind === 'life'
          ? '極めて重大な危害のみ：無期限の利用制限（三段階全員一致＋個別解除対象）'
          : b.kind === 'prison'
          ? '重大な反復危害・深刻な妨害向け：期間限定の利用制限（最大30日・三段階全員一致）'
          : '該当機能のみ一時制限（最大7日。deleteMessage:true併用可）',
      })),
  ];

  const spec = await callStructuredAI<StatuteSpec>({
    guildId: guild.id,
    purpose: 'legislature.draft',
    thinking: 'enabled',
    instruction: `Draft a single clean, general, prospective, plain-Japanese community rule (StatuteSpec v3).
PRINCIPLES:
- Follow the guild's Constitution (DATA.constitutionSummary) as the supreme normative source.
- Primary Rules Only (CRITICAL): Write ONLY 1-3 short substantive articles in articles[] stating (1) what conduct is prohibited/protected and (2) explicit protected-speech boundaries. NEVER duplicate judicial procedure or voting clauses in articles[].
- Clarity & Generality: Never name or mention any user/ID/past incident. Applies only to future conduct after enactment.
- REAL ENFORCEMENT EFFECTIVENESS & PROPORTIONALITY:
  * Do NOT write toothless reprimand-only rules for real harms (spam, doxxing, scams/phishing, malicious harassment, raids, bot abuse)!
  * Provide a graduated ladder of sanctions from availableSanctions (e.g., delete_message + timeout 3600..86400s + attachments/prison as appropriate), set "deleteOnViolation": true whenever offending posts should always be removed upon confirmation, and set "emergencyDelete": true for urgent harms (doxxing, phishing/malware, spam floods) where leaving the post up during review causes ongoing damage!
- Explicit Exceptions: Every moderation offense MUST list clear exceptions protecting innocent speech (jokes, quotations, past anecdotes, rescue/help consultations, technical explanations, sharing own articles/programs).
- If targetStatute is present, amend it cleanly while keeping its code, preserving unrelated protections AND preserving scopeChannelIds unless explicitly changing channel scope.
Return JSON matching StatuteSpec exactly:
{
  "version": 3,
  "code": "UPPERCASE-CODE (3-32 chars, e.g. ANTI-SPAM)",
  "title": "簡潔な規約名 (<=60 chars)",
  "summary": "1文の要約 (<=200 chars)",
  "articles": [{"code":"A1","heading":"見出し","text":"条文本文"}],
  "offense": null OR {
    "code": "OFFENSE_CODE",
    "title": "対象行為の見出し",
    "elements": ["客観的に確認可能な要件1", "要件2"],
    "exceptions": ["冗談・引用・批評・技術解説・救助相談等は対象外", ...],
    "guidance": "構成員向けの1文案内 (<=120 chars)",
    "sanctions": [{"kind":"delete_message","durationSeconds":null},{"kind":"timeout","durationSeconds":86400,"deleteMessage":true}],
    "deleteOnViolation": true,
    "emergencyDelete": false,
    "scopeChannelIds": ["optional channel id if channel-restricted"],
    "burstTrigger": null OR {"type":"message_burst","minimumMessages":6,"windowSeconds":15}
  }
}`,
    data: {
      bill: {
        id: bill.id,
        kind: bill.kind,
        title: bill.title,
        summary: bill.summary,
        rationale: bill.rationale,
        revision: bill.revision,
      },
      targetStatute: target ? { id: target.id, code: target.code, title: target.title, spec: target.spec } : null,
      previousDraft: bill.spec,
      reviewFeedback: bill.review_feedback.length
        ? bill.review_feedback.map((r) => ({ lens: r.lens, verdict: r.verdict, reasons: r.reasons, fixInstruction: r.fixInstruction }))
        : null,
      availableSanctions,
      constitutionSummary: constitutionContent.slice(0, 2500),
      holisticContext: {
        charterBody: holistic.charter.body.slice(0, 4500),
        dossiers: holistic.dossiers.slice(0, 6),
        precedents: holistic.precedents.slice(0, 6),
      },
      existingStatuteTitles: activeStatutes.map((s) => ({ id: s.id, code: s.code, title: s.title })),
    },
    validate: (raw) => validateStatuteSpec(raw, bindings),
  });

  return { spec, renderedText: renderStatuteText(spec) };
}

// ---- Stage 2: Independent 3-Seat Constitutional & Boundary Review ----

function validateConstitutionalSeat(raw: unknown, seat: number, lens: string): ConstitutionalReviewOutput {
  if (!isRecord(raw)) throw new Error('review output must be an object');
  const verdict = raw.verdict as ConstitutionalReviewOutput['verdict'];
  if (!['approve', 'revise', 'unconstitutional'].includes(verdict)) {
    throw new Error(`invalid verdict: ${String(raw.verdict)}`);
  }
  const reasons = Array.isArray(raw.reasons)
    ? raw.reasons.filter((r): r is string => typeof r === 'string' && r.trim().length > 0).map((r) => r.trim().slice(0, 240))
    : [];
  if (!reasons.length) throw new Error('reasons must be a non-empty array of concise Japanese strings');
  const fixInstruction =
    verdict === 'revise' && typeof raw.fixInstruction === 'string' && raw.fixInstruction.trim()
      ? raw.fixInstruction.trim().slice(0, 400)
      : verdict === 'revise'
      ? reasons[0]!
      : null;
  const bc = isRecord(raw.boundaryCheck) ? raw.boundaryCheck : {};
  const positiveCases = Array.isArray(bc.positiveCases)
    ? bc.positiveCases.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).slice(0, 3)
    : [];
  const innocentCases = Array.isArray(bc.innocentCases)
    ? bc.innocentCases.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).slice(0, 3)
    : [];
  if (positiveCases.length < 2 || innocentCases.length < 2) {
    throw new Error('boundaryCheck must include at least 2 positiveCases and 2 innocentCases');
  }
  return { seat, lens, verdict, reasons: reasons.slice(0, 4), fixInstruction, boundaryCheck: { positiveCases, innocentCases } };
}

async function runConstitutionalPreReview(
  guild: Guild,
  bill: BillRecord,
  constitutionContent: string,
  activeStatutes: readonly StatuteRecord[],
): Promise<ConstitutionalReviewOutput[]> {
  return runIndependentPanel(3, (seatIndex, lens) =>
    callStructuredAI<ConstitutionalReviewOutput>({
      guildId: guild.id,
      purpose: 'judiciary.pre_constitutional_review',
      seat: seatIndex + 1,
      thinking: 'disabled',
      instruction: `You are Independent Constitutional Review Seat ${seatIndex + 1}. Lens: ${lens}.
Review this prospective legislative draft under the PRESUMPTION OF CONSTITUTIONALITY (合憲性推定の原則).

ARCHITECTURAL CONTEXT (H.L.A. Hart Primary vs. Secondary Rules):
- This bill is a SUBSTANTIVE PRIMARY RULE. It operates inside the server's built-in Constitutional Judiciary Engine, which ALREADY enforces:
  (a) post-enactment public evidence only & prosecutor burden of proof,
  (b) prior notice, evidence disclosure & defense opportunity for the accused,
  (c) independent 3-seat judicial review & appeals (plus 3-stage unanimity + 2-observer pardon for serious sanctions),
  (d) post-enactment 12-hour Observer veto ballot, 7-day post-enactment review, and /challenge constitutional review.
- Therefore, NEVER return "revise" or "unconstitutional" merely because a substantive statute omits judicial procedures, seat counts, voting rules, burden-of-proof mechanics, or enforcement workflows!

REVIEW CRITERIA:
1. Constitutional legality: non-retroactivity, generality (no naming specific individuals), clarity, and proportionality of sanctions.
2. Boundary-case safety: simulate 3 intended violation cases (positiveCases) and 3 innocent boundary cases (innocentCases: jokes, quotations, past anecdotes, medical/rescue consultations, sharing own work, normal discussion) against the draft.

STRICT DECISION THRESHOLD (CRITICAL):
- DEFAULT TO "approve" whenever the draft is prospective, general (names no individual), proportionate in sanctions, and reasonably excludes ordinary innocent speech.
- NEVER return "revise" for stylistic polish, wording preferences, redundant exception phrasing, hypothetical nitpicks, or lack of past victim logs! Minor refinements belong to post-enactment review, not pre-enactment vetoes.
- Return "revise" ONLY if there is a GRAVE, MATERIAL constitutional defect that would realistically cause retroactivity, individual targeting, grossly disproportionate punishment, or clear punishment of ordinary innocent speech despite the listed exceptions.
- Return "unconstitutional" ONLY if the core purpose violates the Constitution irreparably.
Return JSON:
{
  "verdict": "approve|revise|unconstitutional",
  "reasons": ["簡潔な日本語理由1", "..."],
  "fixInstruction": null or "具体的な修正指示 (revise時のみ)",
  "boundaryCheck": {
    "positiveCases": ["適用される例1", "例2", "例3"],
    "innocentCases": ["誤処罰されない無害例1", "例2", "例3"]
  }
}`,
      data: {
        bill: {
          id: bill.id,
          kind: bill.kind,
          title: bill.title,
          summary: bill.summary,
          rationale: bill.rationale,
          revision: bill.revision,
          spec: bill.spec,
          renderedText: bill.rendered_text,
        },
        constitution: constitutionContent,
        activeStatutes: activeStatutes.map((s) => ({ id: s.id, code: s.code, title: s.title, summary: s.summary })),
      },
      validate: (raw) => validateConstitutionalSeat(raw, seatIndex + 1, lens),
    }),
  );
}

// ---- Stage 2b: 12-Hour Quiet Deliberation & 1-Person-1-Voice Community Bridging ----

async function collectDeliberationVoices(
  guild: Guild,
  bill: BillRecord,
): Promise<Array<{ speaker: string; text: string }> | null> {
  if (!bill.thread_id) return [];
  const ch = await guild.channels.fetch(bill.thread_id, { force: true, cache: false }).catch(() => null);
  if (!ch || !ch.isTextBased() || !('messages' in ch)) return null;
  const fetched = await ch.messages.fetch({ limit: 80 }).catch(() => null);
  if (!fetched) return null;

  // Non-profiling 1-person-1-voice aggregation: every human participant gets 1 unified voice regardless of post count or tenure/XP!
  const byAuthor = new Map<string, string[]>();
  const sorted = [...fetched.values()].sort((a, b) => (a.createdTimestamp ?? 0) - (b.createdTimestamp ?? 0));
  for (const m of sorted) {
    if (m.id === bill.thread_id) continue;
    if (!m.author || m.author.bot || m.author.system || m.webhookId) continue;
    const text = cleanPublicText(m.content ?? '', 300);
    if (!text) continue;
    const list = byAuthor.get(m.author.id) ?? [];
    list.push(text);
    byAuthor.set(m.author.id, list);
  }

  const voices: Array<{ speaker: string; text: string }> = [];
  let idx = 0;
  for (const chunks of byAuthor.values()) {
    idx += 1;
    voices.push({ speaker: `M${idx}`, text: chunks.join(' / ').slice(0, 600) });
  }
  return voices;
}

async function openObserverBallot(
  guild: Guild,
  cfg: GuildConfig,
  bill: BillRecord,
  reviews: ConstitutionalReviewOutput[],
  summaryLines: string[],
  now: number,
): Promise<BillRecord> {
  const roster = await freezeObserverRoster(guild, cfg.observer_role_id);
  if (cfg.observer_role_id && roster.length === 0) {
    throw new Error('オブザーバー名簿を取得できなかったため投票開始を保留します（再試行します）');
  }
  const opensAt = now;
  const endsAt = opensAt + Math.max(1, cfg.ballot_hours) * HOUR;
  let next = store.updateBill(
    bill.id,
    {
      status: 'ballot',
      review_feedback: reviews,
      deliberation_done: true,
      deliberation_ends_at: null,
      roster,
      ballot_opens_at: opensAt,
      ballot_ends_at: endsAt,
      failure_count: 0,
      last_error: null,
      retry_after: null,
    },
    opensAt,
  );
  const ballotCh = await fetchSendableChannel(guild, cfg.ballot_channel_id);
  const webUrl = billSiteLink(guild.id, next.id);
  if (ballotCh) {
    const posted = await ballotCh.send(buildBallotPayload(guild.id, next, false));
    next = store.updateBill(next.id, { ballot_message_id: posted.id }, opensAt);
    const ballotUrl = `https://discord.com/channels/${guild.id}/${cfg.ballot_channel_id}/${posted.id}`;
    await postToBillThread(
      guild,
      next,
      [
        `🗳️ **公開投票へ進みました**（締切：<t:${Math.floor(endsAt / 1000)}:F>）`,
        `${summaryLines[0] ?? ''}`,
        `[投票カードを開く](${ballotUrl})${webUrl ? `　|　[Webで全文を見る](${webUrl})` : ''}`,
      ]
        .filter(Boolean)
        .join('\n'),
      { rename: true },
    );
  } else {
    await postToBillThread(guild, next, `🗳️ **公開投票へ進みました**（締切：<t:${Math.floor(endsAt / 1000)}:F>）`, { rename: true });
  }
  await syncLawSiteForGuild(guild.id).catch(() => {});
  store.audit(guild.id, 'ai', 'bill.ballot_opened', 'bill', next.id, {
    rosterCount: roster.length,
    endsAt,
  }, opensAt);
  return next;
}

// ---- Stage 3: 12-Hour Observer Veto Ballot → Auto-Enactment ----

async function freezeObserverRoster(guild: Guild, observerRoleId: string): Promise<string[]> {
  if (!observerRoleId) return [];
  const members = await guild.members.fetch().catch(() => guild.members.cache);
  return [...members.values()]
    .filter((m) => !m.user.bot && m.roles.cache.has(observerRoleId))
    .map((m) => m.id)
    .sort();
}

export function buildBallotPayload(guildId: string, bill: BillRecord, closed = false) {
  const approvals = bill.votes.filter((v) => v.choice === 'approve').length;
  const vetoes = bill.votes.filter((v) => v.choice === 'veto').length;
  const targetStatute = bill.target_statute_id ? store.getStatute(bill.target_statute_id) : null;
  const delta = computeRestrictionDelta(bill.kind, targetStatute, bill.spec);
  const evalRes = evaluateBallotConfidence(approvals, vetoes, delta);
  const confPct = (evalRes.confidence * 100).toFixed(1);
  const reqPct = (evalRes.required * 100).toFixed(0);
  const kindLabel = bill.kind === 'amend' ? '規約改正' : bill.kind === 'repeal' ? '規約廃止' : '新規規約';
  const statusLine = closed
    ? bill.status === 'enacted'
      ? `✅ 成立・施行（賛成 ${approvals} / 反対 ${vetoes}・合意確信度 ${confPct}% ≥ ${reqPct}%）`
      : `🚫 不成立（賛成 ${approvals} / 反対 ${vetoes}・合意確信度 ${confPct}% < 必要 ${reqPct}%）`
    : `🗳️ 公開投票中（締切：<t:${Math.floor((bill.ballot_ends_at ?? Date.now()) / 1000)}:R>・賛成 ${approvals} / 反対 ${vetoes}・確信度 ${confPct}% / 必要 ${reqPct}%）`;

  const webUrl = billSiteLink(guildId, bill.id);
  const links = [
    webUrl ? `📄 [詳細・条文を見る](${webUrl})` : '',
    bill.thread_id ? `💬 [議論スレッド](https://discord.com/channels/${guildId}/${bill.thread_id})` : '',
  ]
    .filter(Boolean)
    .join('　|　');

  const content = [
    `**${cleanPublicText(bill.title, 70)}**（${kindLabel} #${bill.id}）`,
    statusLine,
    links,
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 1980);

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`gov3:ballot:${bill.id}:approve`)
      .setLabel(`賛成 (${approvals})`)
      .setStyle(ButtonStyle.Success)
      .setDisabled(closed),
    new ButtonBuilder()
      .setCustomId(`gov3:ballot:${bill.id}:veto`)
      .setLabel(`拒否権 (${vetoes})`)
      .setStyle(ButtonStyle.Danger)
      .setDisabled(closed),
  );
  return { content, components: [row], allowedMentions: NO_MENTIONS };
}

export async function recordBallotVote(
  guild: Guild,
  billId: number,
  userId: string,
  choice: 'approve' | 'veto',
  now = Date.now(),
): Promise<{ ok: boolean; message: string }> {
  const bill = store.getBill(billId);
  if (!bill || bill.guild_id !== guild.id || bill.status !== 'ballot') {
    return { ok: false, message: 'この投票はすでに終了しています。' };
  }
  if (bill.ballot_ends_at && now >= bill.ballot_ends_at) {
    return { ok: false, message: '投票の締切時刻を過ぎています。' };
  }
  if (!bill.roster.includes(userId)) {
    return { ok: false, message: '投票開始時に確定したオブザーバー名簿に含まれていないため投票できません。' };
  }
  const filtered = bill.votes.filter((v) => v.userId !== userId);
  const updated = store.updateBill(bill.id, { votes: [...filtered, { userId, choice, at: now }] }, now);

  const cfg = store.getGuild(guild.id);
  if (cfg?.ballot_channel_id && updated.ballot_message_id) {
    const ch = await fetchSendableChannel(guild, cfg.ballot_channel_id);
    if (ch && 'messages' in ch) {
      const msg = await ch.messages.fetch(updated.ballot_message_id).catch(() => null);
      if (msg) await msg.edit(buildBallotPayload(guild.id, updated, false)).catch(() => {});
    }
  }
  store.audit(guild.id, userId, 'bill.vote', 'bill', bill.id, { choice }, now);
  void syncLawSiteForGuild(guild.id).catch(() => {});
  return {
    ok: true,
    message: choice === 'approve' ? `議案 #${bill.id} に **賛成** 票を記録しました。` : `議案 #${bill.id} に **拒否権** を記録しました。`,
  };
}

// ---- Unified Bill State Machine Driver ----

export async function advanceBill(guild: Guild, cfg: GuildConfig, bill: BillRecord, now = Date.now()): Promise<BillRecord> {
  if (cfg.status !== 'active') return bill;
  if (bill.retry_after && now < bill.retry_after) return bill;
  const constitution = store.getActiveConstitution(guild.id);
  if (!constitution) return bill;
  const activeStatutes = store.listStatutes(guild.id, true);

  // If amending/repealing a statute that was superseded or ended meanwhile, close cleanly.
  if (bill.target_statute_id !== null) {
    const target = store.getStatute(bill.target_statute_id);
    if (!target || target.status !== 'active') {
      const closed = store.updateBill(bill.id, { status: 'rejected', last_error: null, retry_after: null }, now);
      await postToBillThread(guild, closed, '対象法令がすでに改正・終了しているため、この議案を終了しました。', { archive: true });
      return closed;
    }
  }

  try {
    // STAGE 1b: DRAFTING (quiet internal drafting — no Discord thread noise until Constitutional Review passes!)
    if (bill.status === 'drafting') {
      if (bill.kind === 'repeal') {
        const target = store.getStatute(bill.target_statute_id!);
        const next = store.updateBill(
          bill.id,
          {
            rendered_text: `法律 #${target!.id}「${target!.title}」を廃止する。\n理由：${bill.rationale}`,
            status: 'review',
            failure_count: 0,
            last_error: null,
            retry_after: null,
          },
          now,
        );
        return advanceBill(guild, cfg, next, now);
      }

      const holistic = buildHolisticGovernanceContext(guild.id, now);
      const { spec, renderedText } = await draftBillSpec(guild, bill, constitution.content, activeStatutes, holistic);
      const next = store.updateBill(
        bill.id,
        {
          title: spec.title,
          summary: spec.summary,
          spec,
          rendered_text: renderedText,
          status: 'review',
          failure_count: 0,
          last_error: null,
          retry_after: null,
        },
        now,
      );
      return advanceBill(guild, cfg, next, now);
    }

    // STAGE 2: CONSTITUTIONAL & BOUNDARY REVIEW (3 independent seats)
    if (bill.status === 'review') {
      const reviews = await runConstitutionalPreReview(guild, bill, constitution.content, activeStatutes);
      const approveCount = reviews.filter((r) => r.verdict === 'approve').length;
      const unconstCount = reviews.filter((r) => r.verdict === 'unconstitutional').length;
      const summaryLines = reviews.map(
        (r) => `・第${r.seat}席：${r.verdict === 'approve' ? '合憲・承認' : r.verdict === 'revise' ? '修正要請' : '違憲'} — ${r.reasons[0] ?? ''}`,
      );

      if (approveCount >= 2) {
        if (!bill.deliberation_done) {
          // Enter 12-hour quiet deliberation window & open ONE clean #議会 thread (zero draft-spam!)
          const delibEnds = now + DELIBERATION_HOURS * HOUR;
          let delib = store.updateBill(
            bill.id,
            {
              status: 'deliberating',
              review_feedback: reviews,
              deliberation_ends_at: delibEnds,
              failure_count: 0,
              last_error: null,
              retry_after: null,
            },
            now,
          );
          const statusFooter = `⏳ **公開熟議中**（憲法審査 ${approveCount}/3 通過・締切 <t:${Math.floor(delibEnds / 1000)}:R>）\nご意見・反対・例外の提案があればこのスレッドへ（定着メンバー1人1意見で反映／無発言ならそのまま \`#投票\` へ進みます）。`;
          if (!delib.thread_id) {
            const tid = await openBillThread(guild, cfg, delib, statusFooter).catch((err) => {
              console.error('[gov3] openBillThread failed:', err);
              return null;
            });
            if (tid) delib = store.updateBill(delib.id, { thread_id: tid }, now);
          } else {
            await postToBillThread(guild, delib, statusFooter, { rename: true });
          }
          await syncLawSiteForGuild(guild.id).catch(() => {});
          store.audit(guild.id, 'ai', 'bill.deliberation_opened', 'bill', delib.id, {
            approveCount,
            delibEnds,
          }, now);
          return delib;
        }
        return openObserverBallot(guild, cfg, bill, reviews, [`憲法審査を通過しました（${approveCount}/3 承認）`], now);
      }

      if (unconstCount >= 2 || bill.revision >= MAX_DRAFT_REVISIONS) {
        const closed = store.updateBill(
          bill.id,
          { status: 'rejected', review_feedback: reviews, failure_count: 0, last_error: null, retry_after: null },
          now,
        );
        const heading = unconstCount >= 2 ? '違憲審査により不成立となりました' : '修正上限に達したため今回は見送りました';
        await postToBillThread(guild, closed, `### ${heading}\n${summaryLines.join('\n')}`, { archive: true, rename: true });
        await syncLawSiteForGuild(guild.id).catch(() => {});
        return closed;
      }

      const revised = store.updateBill(
        bill.id,
        {
          status: 'drafting',
          revision: bill.revision + 1,
          review_feedback: reviews,
          failure_count: 0,
          last_error: null,
          retry_after: null,
        },
        now,
      );
      return advanceBill(guild, cfg, revised, now);
    }

    // STAGE 2b: 12-HOUR QUIET DELIBERATION WINDOW (0 AI cost if silent; 1-person-1-voice community bridging)
    if (bill.status === 'deliberating') {
      if (bill.deliberation_ends_at && now < bill.deliberation_ends_at) return bill;
      const voices = await collectDeliberationVoices(guild, bill);
      if (voices === null) {
        // Non-silence axiom: NEVER treat a Discord thread fetch failure as "0 objections"!
        throw new Error(`熟議スレッド #${bill.thread_id} の取得に失敗したため再試行します`);
      }
      if (voices.length === 0) {
        // Silence -> $0 extra AI cost, proceed directly to 12h Observer veto ballot!
        return openObserverBallot(guild, cfg, bill, bill.review_feedback, ['12時間の熟議期間に異議はなかったため、公開投票へ進みます。'], now);
      }

      const bridge = await callStructuredAI<{
        decision: 'proceed' | 'revise' | 'withdraw';
        summary: string;
        fixInstruction: string | null;
      }>({
        guildId: guild.id,
        purpose: 'legislature.deliberation_bridge',
        thinking: 'disabled',
        instruction: `You are an impartial deliberative mediator reviewing 1-person-1-voice feedback from established community members (M1, M2, ...) on a pending legislative draft.
FAIR AGGREGATION RULES:
- Weight every distinct speaker (M1, M2, ...) equally (1 person = 1 voice). Consider BOTH support and opposition fairly.
- Choose "withdraw" ONLY if established members clearly oppose the bill or demonstrate it is harmful/unnecessary for the community.
- Choose "revise" if established members raise valid, concrete edge cases, missing exceptions, or narrower wording improvements that make the bill fairer for everyone (provide exact fixInstruction).
- Choose "proceed" if feedback is supportive, minor, or already addressed by the current draft.
Return JSON: {"decision":"proceed|revise|withdraw","summary":"熟議の集約結果（日本語 <=240 chars）","fixInstruction":null or "具体的な修正指示 <=350 chars"}`,
        data: {
          bill: { id: bill.id, title: bill.title, summary: bill.summary, renderedText: bill.rendered_text },
          distinctEstablishedVoices: voices,
        },
        validate: (raw) => {
          if (!isRecord(raw)) throw new Error('must be object');
          const d = raw.decision;
          if (d !== 'proceed' && d !== 'revise' && d !== 'withdraw') throw new Error(`invalid decision: ${String(d)}`);
          const summary = typeof raw.summary === 'string' && raw.summary.trim() ? raw.summary.trim().slice(0, 240) : '熟議意見を確認しました。';
          const fixInstruction =
            d === 'revise' && typeof raw.fixInstruction === 'string' && raw.fixInstruction.trim()
              ? raw.fixInstruction.trim().slice(0, 350)
              : d === 'revise'
                ? summary
                : null;
          return { decision: d, summary, fixInstruction };
        },
      });

      store.audit(guild.id, 'ai', 'bill.deliberation_bridged', 'bill', bill.id, {
        distinctVoices: voices.length,
        decision: bridge.decision,
        summary: bridge.summary,
      }, now);

      if (bridge.decision === 'withdraw') {
        const closed = store.updateBill(
          bill.id,
          { status: 'rejected', deliberation_done: true, deliberation_ends_at: null, failure_count: 0, last_error: null, retry_after: null },
          now,
        );
        await postToBillThread(
          guild,
          closed,
          `### 熟議結果を踏まえて取り下げました（参加 ${voices.length}名）\n${bridge.summary}`,
          { archive: true, rename: true },
        );
        recordBillOutcomeInDossiers(
          guild.id,
          closed,
          `議案 #${closed.id}「${closed.title}」は熟議（定着メンバー ${voices.length}名参加）の結果、取り下げ・見送り：${bridge.summary}`,
          now,
        );
        await postParliamentLog(guild, cfg, `【熟議見送り】議案 #${closed.id}「${closed.title}」\n${bridge.summary}`);
        await syncLawSiteForGuild(guild.id).catch(() => {});
        return closed;
      }

      if (bridge.decision === 'revise') {
        const communityReview: ConstitutionalReviewOutput = {
          seat: 0,
          lens: 'deliberation: 熟議で集まった構成員の1人1意見フィードバック',
          verdict: 'revise',
          reasons: [bridge.summary],
          fixInstruction: bridge.fixInstruction,
          boundaryCheck: { positiveCases: [], innocentCases: [] },
        };
        const revised = store.updateBill(
          bill.id,
          {
            status: 'drafting',
            revision: Math.min(bill.revision + 1, MAX_DRAFT_REVISIONS),
            deliberation_done: true,
            deliberation_ends_at: null,
            review_feedback: [communityReview],
            failure_count: 0,
            last_error: null,
            retry_after: null,
          },
          now,
        );
        await postToBillThread(
          guild,
          revised,
          `### 熟議の意見を反映して条文を改稿します（参加 ${voices.length}名）\n${bridge.summary}`,
        );
        return advanceBill(guild, cfg, revised, now);
      }

      return openObserverBallot(
        guild,
        cfg,
        bill,
        bill.review_feedback,
        [`熟議結果（参加 ${voices.length}名）：${bridge.summary}`],
        now,
      );
    }

    // STAGE 3: UNIFIED BAYESIAN CONFIDENCE BALLOT (P(p > 0.5 | A, V) >= theta(DeltaC))
    if (bill.status === 'ballot') {
      if (!bill.ballot_ends_at || now < bill.ballot_ends_at) return bill;
      const approvals = bill.votes.filter((v) => v.choice === 'approve').length;
      const vetoes = bill.votes.filter((v) => v.choice === 'veto').length;
      const targetStatute = bill.target_statute_id ? store.getStatute(bill.target_statute_id) : null;
      const delta = computeRestrictionDelta(bill.kind, targetStatute, bill.spec);
      const ballotEval = evaluateBallotConfidence(approvals, vetoes, delta);
      const confPct = (ballotEval.confidence * 100).toFixed(1);
      const reqPct = (ballotEval.required * 100).toFixed(0);

      if (!ballotEval.passed) {
        const vetoed = store.updateBill(bill.id, { status: 'vetoed', failure_count: 0, last_error: null, retry_after: null }, now);
        if (cfg.ballot_channel_id && vetoed.ballot_message_id) {
          const ch = await fetchSendableChannel(guild, cfg.ballot_channel_id);
          if (ch && 'messages' in ch) {
            const msg = await ch.messages.fetch(vetoed.ballot_message_id).catch(() => null);
            if (msg) await msg.edit(buildBallotPayload(guild.id, vetoed, true)).catch(() => {});
          }
        }
        const failHeading =
          vetoes > approvals
            ? `反対が上回り否決されました（賛成 ${approvals} / 反対 ${vetoes}・確信度 ${confPct}% < 必要 ${reqPct}%）`
            : `新たな利用制限に対する承認確信度が不足し不成立となりました（賛成 ${approvals} / 反対 ${vetoes}・確信度 ${confPct}% < 必要 ${reqPct}%）`;
        await postToBillThread(guild, vetoed, `### 🚫 ${failHeading}`, { archive: true, rename: true });
        recordBillOutcomeInDossiers(
          guild.id,
          vetoed,
          `議案 #${vetoed.id}「${vetoed.title}」は投票で不成立（賛成 ${approvals} / 反対 ${vetoes}・確信度 ${confPct}% / 必要 ${reqPct}%）。`,
          now,
        );
        await postParliamentLog(guild, cfg, `【不成立】議案 #${vetoed.id}「${vetoed.title}」（賛成 ${approvals} / 反対 ${vetoes}・確信度 ${confPct}% / 必要 ${reqPct}%）`);
        await syncLawSiteForGuild(guild.id).catch(() => {});
        return vetoed;
      }

      // Enact atomically (crash-safe: statute + bill status + 7-day review signal in one transaction)
      const { bill: enacted, statute } = store.commitBillEnactment({
        bill,
        now,
        reviewDueAt: now + 7 * DAY,
      });
      const enactedId = enacted.enacted_statute_id;
      const noticeLine =
        enacted.kind === 'repeal'
          ? `法律 #${enactedId ?? enacted.target_statute_id}「${statute?.title ?? enacted.title}」は廃止されました。`
          : statute
            ? `法律 #${statute.id}「${statute.title}」（第${statute.version}版）が成立・施行されました。${lawSiteLink(guild.id, statute.id) ? `\n法令サイト：${lawSiteLink(guild.id, statute.id)}` : ''}`
            : `議案 #${enacted.id}「${enacted.title}」が成立しました。`;
      if (cfg.ballot_channel_id && enacted.ballot_message_id) {
        const ch = await fetchSendableChannel(guild, cfg.ballot_channel_id);
        if (ch && 'messages' in ch) {
          const msg = await ch.messages.fetch(enacted.ballot_message_id).catch(() => null);
          if (msg) await msg.edit(buildBallotPayload(guild.id, enacted, true)).catch(() => {});
        }
      }
      await postToBillThread(
        guild,
        enacted,
        `### ✅ 成立・施行されました（賛成 ${approvals} / 拒否 ${vetoes}）\n${noticeLine}`,
        { archive: true, rename: true },
      );
      recordBillOutcomeInDossiers(
        guild.id,
        enacted,
        `議案 #${enacted.id}「${enacted.title}」が成立・施行（賛成 ${approvals} / 拒否 ${vetoes}）。`,
        now,
      );
      await postParliamentLog(guild, cfg, `【成立】議案 #${enacted.id}（賛成 ${approvals} / 拒否 ${vetoes}）\n${noticeLine}`);
      await syncLawSiteForGuild(guild.id).catch((err) => console.error('[gov3] LawSite sync failed:', err));
      store.audit(guild.id, 'system', 'bill.enacted', 'bill', enacted.id, { enactedId, approvals, vetoes }, now);
      return enacted;
    }

    return bill;
  } catch (error) {
    const failures = bill.failure_count + 1;
    const errText = error instanceof Error ? error.message : String(error);
    console.error(`[gov3] advanceBill #${bill.id} failed (attempt ${failures}):`, errText);
    return store.updateBill(
      bill.id,
      {
        failure_count: failures,
        last_error: errText.slice(0, 400),
        retry_after: now + retryBackoffMs(failures),
      },
      now,
    );
  }
}

export async function advanceActiveBills(guild: Guild, cfg: GuildConfig, now = Date.now()): Promise<void> {
  const bills = store.listBills(guild.id, { activeOnly: true, limit: 10 });
  for (const bill of bills) {
    await advanceBill(guild, cfg, bill, now);
  }
}

export function formatStatuteSummaryList(guildId: string): string {
  const statutes = store.listStatutes(guildId, true);
  if (!statutes.length) return '現在施行中の法律はありません。';
  const lines = statutes.map((s) => {
    const sanctions = s.spec.offense
      ? `（処分：${s.spec.offense.sanctions.map(formatSanctionJa).join(' / ')}）`
      : '（権利・案内規定）';
    const url = lawSiteLink(guildId, s.id);
    return `・**#${s.id} ${s.title}** v${s.version} ${sanctions}${url ? ` [本文](${url})` : ''}\n　${cleanPublicText(s.summary, 120)}`;
  });
  return lines.join('\n').slice(0, 1950);
}
