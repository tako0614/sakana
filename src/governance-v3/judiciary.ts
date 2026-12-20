import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  type Guild,
} from 'discord.js';
import { callStructuredAI, runIndependentPanel } from './ai.js';
import { recordPrecedentFromCase, sanitizePublicDocText } from './documents.js';
import { caseSiteLink, syncLawSiteForGuild } from './lawsite.js';
import { applyMemberTimeout, applySanctionRole, findRoleBinding, revokeSanction } from './roles.js';
import { store } from './schema.js';
import { formatSanctionJa, leastSevereSanction, medianSanction } from './statute.js';
import {
  DAY,
  HOUR,
  SERIOUS_SANCTIONS,
  cleanPublicText,
  isRecord,
  retryBackoffMs,
  type CaseEvidence,
  type CaseRecord,
  type GuildConfig,
  type JudicialSeatVerdict,
  type PardonRecord,
  type SanctionOption,
  type StatuteRecord,
} from './types.js';

const NO_MENTIONS = { parse: [] as [] };

async function deleteEvidenceMessages(guild: Guild, cfg: GuildConfig, evidence: readonly CaseEvidence[]): Promise<number> {
  if (cfg.enforcement_mode !== 'live') return 0;
  let deleted = 0;
  for (const ev of evidence) {
    const ch = await guild.channels.fetch(ev.channelId, { force: true, cache: false }).catch(() => null);
    if (ch && ch.isTextBased() && 'messages' in ch) {
      const msg = await ch.messages.fetch(ev.messageId).catch(() => null);
      if (msg) {
        const ok = await msg.delete().then(() => true).catch(() => false);
        if (ok) deleted++;
      }
    }
  }
  return deleted;
}

async function postEnforcementLog(guild: Guild, cfg: GuildConfig, content: string): Promise<void> {
  const chId = cfg.enforcement_log_thread_id || cfg.records_channel_id;
  if (!chId) return;
  const ch = await guild.channels.fetch(chId, { force: true, cache: false }).catch(() => null);
  if (!ch || ch.isDMBased() || !('send' in ch)) return;
  await ch.send({ content: content.slice(0, 1950), allowedMentions: NO_MENTIONS }).catch(() => {});
}

async function openCourtThread(
  guild: Guild,
  cfg: GuildConfig,
  title: string,
  body: string,
  components: ActionRowBuilder<ButtonBuilder>[] = [],
): Promise<string | null> {
  if (!cfg.court_forum_id) return null;
  const forum = await guild.channels.fetch(cfg.court_forum_id, { force: true, cache: false }).catch(() => null);
  if (!forum || forum.type !== ChannelType.GuildForum) return null;
  const thread = await forum.threads.create({
    name: title.slice(0, 95),
    autoArchiveDuration: 10080,
    message: { content: body.slice(0, 1950), components, allowedMentions: NO_MENTIONS },
  });
  return thread.id;
}

/**
 * Private delivery for rule-violation reviews (名誉毀損・プライバシー保護):
 * 1. Reuse existing PrivateThread (`priv:<id>`) if one was already created.
 * 2. Otherwise try Direct Message (DM) to the accused member.
 * 3. If DM fails (e.g. DMs disabled), fall back to a `ChannelType.PrivateThread` (`invitable: false`)
 *    inside `records_channel_id` with ONLY the accused member added.
 * Never exposes the accused user publicly!
 */
async function deliverPrivateNotice(
  guild: Guild,
  cfg: GuildConfig,
  c: CaseRecord,
  content: string,
  options: { components?: ActionRowBuilder<ButtonBuilder>[]; archive?: boolean } = {},
): Promise<string | null> {
  const components = options.components ?? [];
  const text = content.slice(0, 1950);

  // Path 1: Existing private thread (`priv:<threadId>`)
  if (c.thread_id?.startsWith('priv:')) {
    const rawId = c.thread_id.slice(5);
    const ch = await guild.channels.fetch(rawId, { force: true, cache: false }).catch(() => null);
    if (ch && ch.isThread()) {
      if (ch.locked) await ch.setLocked(false).catch(() => {});
      if (ch.archived) await ch.setArchived(false).catch(() => {});
      await ch.send({ content: text, components, allowedMentions: NO_MENTIONS }).catch(() => {});
      if (options.archive) {
        await ch.setLocked(true).catch(() => {});
        await ch.setArchived(true).catch(() => {});
      }
      return c.thread_id;
    }
  }

  // Path 2: Primary Direct Message (DM)
  if (c.accused_id) {
    try {
      const member = await guild.members.fetch(c.accused_id).catch(() => null);
      const dmTarget =
        member && typeof member.send === 'function'
          ? member
          : member?.user && typeof member.user.send === 'function'
            ? member.user
            : await guild.client?.users?.fetch?.(c.accused_id).catch(() => null);
      if (dmTarget && typeof dmTarget.send === 'function') {
        const sent = await dmTarget.send({ content: text, components, allowedMentions: NO_MENTIONS });
        const dmId = sent && typeof sent === 'object' && 'channelId' in sent && sent.channelId ? String(sent.channelId) : c.accused_id;
        return `dm:${dmId}`;
      }
    } catch {
      // DM disabled or unreachable -> fall through to PrivateThread fallback
    }
  }

  // Path 3: PrivateThread fallback inside GuildText records channel (invitable: false, accused only)
  const parentId = cfg.records_channel_id || cfg.ballot_channel_id;
  if (parentId && c.accused_id) {
    const parent = await guild.channels.fetch(parentId, { force: true, cache: false }).catch(() => null);
    if (parent && parent.type === ChannelType.GuildText && 'threads' in parent && parent.threads?.create) {
      try {
        const thread = await parent.threads.create({
          name: `非公開審査-${c.id}`,
          type: ChannelType.PrivateThread,
          invitable: false,
          autoArchiveDuration: 10080,
          reason: `審査案件 #${c.id} の非公開通知（DM送信不可のため）`,
        });
        await thread.members?.add?.(c.accused_id).catch(() => {});
        await thread.send({ content: text, components, allowedMentions: NO_MENTIONS });
        if (options.archive) {
          await thread.setLocked(true).catch(() => {});
          await thread.setArchived(true).catch(() => {});
        }
        return `priv:${thread.id}`;
      } catch (err) {
        console.error('[gov3] private thread fallback failed:', err);
      }
    }
  }
  return c.thread_id;
}

async function postToPublicCaseThread(
  guild: Guild,
  c: CaseRecord,
  content: string,
  options: { components?: ActionRowBuilder<ButtonBuilder>[]; archive?: boolean } = {},
): Promise<void> {
  if (!c.thread_id || c.thread_id.startsWith('dm:') || c.thread_id.startsWith('priv:')) return;
  const ch = await guild.channels.fetch(c.thread_id, { force: true, cache: false }).catch(() => null);
  if (!ch || !ch.isThread()) return;
  if (ch.locked) await ch.setLocked(false).catch(() => {});
  if (ch.archived) await ch.setArchived(false).catch(() => {});
  await ch
    .send({ content: content.slice(0, 1950), components: options.components ?? [], allowedMentions: NO_MENTIONS })
    .catch(() => {});
  if (options.archive) {
    await ch.setLocked(true).catch(() => {});
    await ch.setArchived(true).catch(() => {});
  }
}

async function notifyCaseChannel(
  guild: Guild,
  cfg: GuildConfig,
  c: CaseRecord,
  content: string,
  options: { components?: ActionRowBuilder<ButtonBuilder>[]; archive?: boolean } = {},
): Promise<string | null> {
  if (c.kind === 'criminal') {
    const channelRef = await deliverPrivateNotice(guild, cfg, c, content, options);
    if (channelRef && channelRef !== c.thread_id) {
      store.updateCase(c.id, { thread_id: channelRef });
    }
    return channelRef;
  }
  await postToPublicCaseThread(guild, c, content, options);
  return c.thread_id;
}

function caseActionButtons(caseId: number, mode: 'defense' | 'appeal' | 'final_defense') {
  if (mode === 'appeal') {
    return [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`gov3:case:${caseId}:appeal`)
          .setLabel('再審査を申し立てる（非公開）')
          .setStyle(ButtonStyle.Primary),
      ),
    ];
  }
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`gov3:case:${caseId}:defend`)
        .setLabel(mode === 'final_defense' ? '最終審査の弁明を提出（非公開）' : '弁明を提出する（非公開）')
        .setStyle(ButtonStyle.Primary),
    ),
  ];
}

// ---- Filing Cases ----

export async function fileCriminalCase(
  guild: Guild,
  cfg: GuildConfig,
  input: {
    statute: StatuteRecord;
    reporterId: string;
    accusedId: string;
    summary: string;
    evidence: CaseEvidence[];
    policeEventKey?: string | null;
    now?: number;
  },
): Promise<CaseRecord> {
  const now = input.now ?? Date.now();
  const defenseEndsAt = now + Math.max(1, cfg.defense_hours) * HOUR;
  const offense = input.statute.spec.offense;
  if (!offense) throw new Error('モデレーション措置規定のない規約では違反審査を開始できません。');

  let c = store.createCase({
    guildId: guild.id,
    kind: 'criminal',
    status: 'defense',
    statuteId: input.statute.id,
    offenseCode: offense.code,
    reporterId: input.reporterId,
    accusedId: input.accusedId,
    summary: sanitizePublicDocText(input.summary, 360),
    evidence: input.evidence,
    stageEndsAt: defenseEndsAt,
    policeEventKey: input.policeEventKey ?? null,
    now,
  });

  let emergencyDeletedCount = 0;
  if (offense.emergencyDelete && cfg.enforcement_mode === 'live') {
    emergencyDeletedCount = await deleteEvidenceMessages(guild, cfg, input.evidence);
  }

  const evidenceLines = input.evidence.map(
    (e, i) => `・対象記録${i + 1}（<t:${Math.floor(e.occurredAt / 1000)}:f>）：${cleanPublicText(e.content, 280)}`,
  );
  const body = [
    `[審査案件 #${c.id}] **規約違反の審査通知（非公開・弁明受付中）**`,
    `対象規約：規約 #${input.statute.id}「${input.statute.title}」／ ${offense.title}`,
    `概要：${sanitizePublicDocText(input.summary, 350)}`,
    emergencyDeletedCount > 0 ? `⚠️ **緊急保全措置**：被害拡大防止のため該当投稿 ${emergencyDeletedCount} 件を即時削除しました（原本記録はこの非公開審査に保全されています）。` : '',
    '',
    '**確認対象の公開記録**',
    ...evidenceLines,
    '',
    `弁明締切：<t:${Math.floor(defenseEndsAt / 1000)}:F>`,
    '・この通知および提出された弁明は**非公開**として扱われ、公開チャンネルやWebに個人名・弁明原文が掲載されることはありません。',
    '・締切までに下のボタンから非公開で事情説明・弁明を提出できます（未提出でも推定無違反のもと証拠のみで審査します）。',
  ]
    .filter((line, idx, arr) => line !== '' || (idx > 0 && arr[idx - 1] !== ''))
    .join('\n');

  const channelRef = await deliverPrivateNotice(guild, cfg, c, body, {
    components: caseActionButtons(c.id, 'defense'),
  }).catch((err) => {
    console.error('[gov3] deliverPrivateNotice failed:', err);
    return null;
  });
  if (channelRef) c = store.updateCase(c.id, { thread_id: channelRef }, now);
  store.audit(guild.id, input.reporterId, 'case.filed', 'case', c.id, { statuteId: input.statute.id, accusedId: input.accusedId, privateChannel: channelRef }, now);
  return c;
}

const MAX_CHALLENGES_PER_MEMBER_PER_DAY = 3;

export async function fileConstitutionalChallenge(
  guild: Guild,
  cfg: GuildConfig,
  input: {
    challengerId: string;
    statuteId: number;
    grounds: string;
    now?: number;
  },
): Promise<CaseRecord> {
  const now = input.now ?? Date.now();
  const statute = store.getStatute(input.statuteId);
  if (!statute || statute.guild_id !== guild.id || statute.status !== 'active') {
    throw new Error('有効な対象規約が見つかりません。');
  }
  if (store.countUserChallengesSince(guild.id, input.challengerId, now - DAY) >= MAX_CHALLENGES_PER_MEMBER_PER_DAY) {
    throw new Error(`規約適合性審査の申立ては1人24時間あたり ${MAX_CHALLENGES_PER_MEMBER_PER_DAY} 件までです。`);
  }
  if (store.hasActiveOrRecentChallenge(guild.id, statute.id, now - DAY)) {
    throw new Error(`規約 #${statute.id} についてはすでに適合性審査が進行中、または直近24時間以内に審査済みです。`);
  }
  let c = store.createCase({
    guildId: guild.id,
    kind: 'constitutional',
    status: 'trial',
    statuteId: statute.id,
    offenseCode: null,
    reporterId: input.challengerId,
    accusedId: null,
    summary: `規約 #${statute.id}「${statute.title}」の規約適合性審査申立て`,
    evidence: [],
    submissions: [{ id: 1, phase: 'challenge', authorId: input.challengerId, content: input.grounds.slice(0, 2000), at: now }],
    stageEndsAt: now,
    now,
  });
  const body = [
    `[規約適合性審査 #${c.id}] **施行後 憲法・規約適合性審査**`,
    `対象規約：規約 #${statute.id}「${statute.title}」`,
    `申立理由：${sanitizePublicDocText(input.grounds, 800)}`,
    '',
    '独立した審査パネル（3席）が、制定時の判断に拘束されず改めて適合性を審査します。',
    caseSiteLink(guild.id, c.id) ? `📄 [審査記録をWebで見る](${caseSiteLink(guild.id, c.id)})` : '',
  ]
    .filter(Boolean)
    .join('\n');
  const tid = await openCourtThread(guild, cfg, `適合性審査${c.id}・${statute.title}`, body).catch(() => null);
  if (tid) c = store.updateCase(c.id, { thread_id: tid }, now);
  void syncLawSiteForGuild(guild.id).catch(() => {});
  store.audit(guild.id, input.challengerId, 'case.constitutional_filed', 'case', c.id, { statuteId: statute.id }, now);
  return c;
}

// ---- Party Interactions (Private Defense & Private Re-Review Appeal) ----

export async function submitCaseDefense(
  guild: Guild,
  caseId: number,
  userId: string,
  content: string,
  now = Date.now(),
): Promise<{ ok: boolean; message: string }> {
  const c = store.getCase(caseId);
  if (!c || c.guild_id !== guild.id || c.kind !== 'criminal') {
    return { ok: false, message: '対象の審査案件が見つかりません。' };
  }
  if (c.accused_id !== userId) {
    return { ok: false, message: '弁明を提出できるのは当事者本人のみです。' };
  }
  if (!['defense', 'final_window'].includes(c.status)) {
    return { ok: false, message: '現在は弁明の受付期間ではありません。' };
  }
  const phase = c.status === 'defense' ? 'defense' : 'final_review';
  const nextSub = { id: c.submissions.length + 1, phase, authorId: userId, content: content.slice(0, 2000), at: now } as const;
  const nextStatus = c.status === 'defense' ? 'trial' : 'final_review';
  const updated = store.updateCase(
    c.id,
    { submissions: [...c.submissions, nextSub], status: nextStatus, stage_ends_at: now },
    now,
  );
  const cfg = store.getGuild(guild.id);
  if (cfg) {
    await notifyCaseChannel(
      guild,
      cfg,
      updated,
      `**非公開の弁明を受領しました**（${phase === 'defense' ? '一次審査' : '最終審査'}）\n提出内容は独立審査パネル（3席）の判断資料のみに使用し、公開されません。まもなく審査を開始します。`,
    );
  }
  store.audit(guild.id, userId, 'case.defense_submitted', 'case', c.id, { phase }, now);
  return { ok: true, message: '弁明を非公開で記録しました。まもなく独立審査パネルによる審査を開始します。' };
}

export async function submitCaseAppeal(
  guild: Guild,
  caseId: number,
  userId: string,
  grounds: string,
  now = Date.now(),
): Promise<{ ok: boolean; message: string }> {
  const c = store.getCase(caseId);
  if (!c || c.guild_id !== guild.id || c.kind !== 'criminal') {
    return { ok: false, message: '対象の審査案件が見つかりません。' };
  }
  if (c.accused_id !== userId) {
    return { ok: false, message: '再審査を申し立てられるのは当事者本人のみです。' };
  }
  if (c.status !== 'appeal_window') {
    return { ok: false, message: '現在は再審査の受付期間ではありません。' };
  }
  const nextSub = { id: c.submissions.length + 1, phase: 'appeal' as const, authorId: userId, content: grounds.slice(0, 2000), at: now };
  const updated = store.updateCase(
    c.id,
    { submissions: [...c.submissions, nextSub], status: 'appeal', stage_ends_at: now },
    now,
  );
  const cfg = store.getGuild(guild.id);
  if (cfg) {
    await notifyCaseChannel(
      guild,
      cfg,
      updated,
      '**再審査の申立てを受理しました（非公開）**\n独立した再審査パネル（3席）で改めて審査します。再審査が確定するまで措置は適用されません。',
    );
  }
  store.audit(guild.id, userId, 'case.appealed', 'case', c.id, {}, now);
  return { ok: true, message: '再審査の申立てを非公開で受理しました。再審査が終わるまで措置は適用されません。' };
}

// ---- Independent 3-Seat Review Panels ----

async function runCriminalPanel(
  guildId: string,
  c: CaseRecord,
  statute: StatuteRecord,
  stage: 'trial' | 'appeal' | 'final_review',
  constitutionContent: string,
): Promise<JudicialSeatVerdict[]> {
  const offense = statute.spec.offense!;
  const allowedSanctions = offense.sanctions;
  const precedents = store.listPrecedents(guildId, { statuteId: statute.id, limit: 6 });
  const priorConfirmedViolations = c.accused_id
    ? store.countUserConfirmedSanctions(guildId, c.accused_id, Date.now() - 90 * DAY)
    : 0;

  return runIndependentPanel(3, (seatIndex, lens) =>
    callStructuredAI<JudicialSeatVerdict>({
      guildId,
      purpose: `judiciary.criminal_${stage}`,
      seat: seatIndex + 1,
      thinking: 'disabled',
      instruction: `You are Independent Community Moderation Review Seat ${seatIndex + 1} (${stage} stage). Lens: ${lens}.
Adjudicate STRICTLY ex post under the presumption of non-violation (疑わしきは措置せず):
1. Check EVERY element of the cited community rule against ONLY the disclosed post-enactment public evidence and private party submissions.
2. Check EVERY exception (jokes, quotations, rescue/help, own-work sharing, ordinary discussion) and consult priorPrecedents for boundary consistency. If genuine doubt remains or an exception applies, return verdict:"not_responsible".
3. EFFECTIVE & PROPORTIONATE SANCTION SELECTION (if verdict:"responsible"):
   - Do NOT default blindly to a toothless reprimand when real harm, spam, doxxing, scams, harassment, or repeat violations occurred!
   - Match the measure in allowedSanctions to the concrete harm, disruption, and priorConfirmedViolations (90-day confirmed violation count):
     * First-time minor/borderline slip with low harm -> reprimand or delete_message.
     * Clear spam, phishing/scams, doxxing, abuse, or repeat violation (priorConfirmedViolations >= 1) -> choose an effective deterrent (timeout, capability restriction role, or prison/life if allowed & grave).
   - Set "deleteMessage": true whenever leaving the offending post visible causes ongoing harm, spam clutter, privacy leakage, or disruption (even when combining with timeout/role restriction!).
4. PRIVACY & TERMINOLOGY: In reasons[], NEVER include usernames, user IDs, personal data, or verbatim quotes of private defense submissions.
Return JSON:
{
  "verdict": "responsible|not_responsible",
  "sanction": null (if not_responsible) OR {"kind":"<from allowedSanctions>","durationSeconds":null or integer <= option max,"deleteMessage":true|false},
  "reasons": ["簡潔な日本語理由1", "..."],
  "elementChecks": [{"element":"要件文","proved":true|false,"note":"根拠"}]
}`,
      data: {
        stage,
        statute: { id: statute.id, title: statute.title, effectiveAt: statute.effective_at, text: statute.text },
        offense,
        allowedSanctions,
        priorConfirmedViolations,
        priorPrecedents: precedents.map((p) => ({
          title: p.title,
          outcome: p.outcome,
          violationPattern: p.violation_pattern,
          protectedBoundary: p.protected_boundary,
          takeaway: p.takeaway,
        })),
        evidence: c.evidence.map((e) => ({ id: e.id, at: e.occurredAt, content: e.content })),
        submissions: c.submissions.map((s) => ({ phase: s.phase, content: s.content })),
        priorVerdicts: stage === 'trial' ? [] : c.verdicts.map((v) => ({ stage: v.stage, verdict: v.verdict, sanction: v.sanction, reasons: v.reasons })),
        constitutionSummary: constitutionContent.slice(0, 2000),
      },
      validate: (raw) => {
        if (!isRecord(raw)) throw new Error('verdict must be an object');
        const verdict = raw.verdict;
        if (verdict !== 'responsible' && verdict !== 'not_responsible') {
          throw new Error(`invalid moderation review verdict: ${String(verdict)}`);
        }
        const reasons = Array.isArray(raw.reasons)
          ? raw.reasons
              .filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
              .map((r) => sanitizePublicDocText(r, 240))
              .filter(Boolean)
          : [];
        if (!reasons.length) throw new Error('reasons must be non-empty');
        let sanction: SanctionOption | null = null;
        if (verdict === 'responsible') {
          const rawSanction = raw.sanction;
          if (!isRecord(rawSanction) || typeof rawSanction.kind !== 'string') {
            throw new Error('responsible verdict requires sanction from allowedSanctions');
          }
          const matched = allowedSanctions.find((opt) => opt.kind === rawSanction.kind);
          if (!matched) throw new Error(`sanction kind ${String(rawSanction.kind)} is not in allowedSanctions`);
          const deleteMessage =
            matched.kind !== 'delete_message' &&
            (rawSanction.deleteMessage === true || matched.deleteMessage === true || offense.deleteOnViolation === true)
              ? true
              : undefined;
          if (matched.durationSeconds !== null) {
            const d = Number(rawSanction.durationSeconds ?? matched.durationSeconds);
            if (!Number.isInteger(d) || d < 60 || d > matched.durationSeconds) {
              throw new Error(`sanction durationSeconds must be 60..${matched.durationSeconds}`);
            }
            sanction = { kind: matched.kind, durationSeconds: d, ...(deleteMessage ? { deleteMessage: true } : {}) };
          } else {
            sanction = { kind: matched.kind, durationSeconds: null, ...(deleteMessage ? { deleteMessage: true } : {}) };
          }
        }
        const elementChecks = Array.isArray(raw.elementChecks)
          ? raw.elementChecks
              .filter(isRecord)
              .map((ec) => ({
                element: sanitizePublicDocText(String(ec.element ?? ''), 200),
                proved: Boolean(ec.proved),
                note: sanitizePublicDocText(String(ec.note ?? ''), 200),
              }))
          : undefined;
        return {
          seat: seatIndex + 1,
          lens,
          stage,
          verdict,
          sanction,
          reasons: reasons.slice(0, 4),
          ...(elementChecks ? { elementChecks } : {}),
        };
      },
    }),
  );
}

function decideStageOutcome(
  seats: readonly JudicialSeatVerdict[],
  offense: NonNullable<StatuteRecord['spec']['offense']>,
): { responsible: boolean; sanction: SanctionOption | null } {
  const violations = seats.filter((s) => s.verdict === 'responsible' && s.sanction);
  if (violations.length < 2) return { responsible: false, sanction: null };
  let chosen = medianSanction(violations.map((g) => g.sanction!));
  // Serious restrictions (prison/life) STRICTLY require 3/3 unanimity on serious sanction at every stage!
  if (SERIOUS_SANCTIONS.has(chosen.kind)) {
    const allThreeSerious =
      violations.length === 3 && violations.every((g) => g.sanction && SERIOUS_SANCTIONS.has(g.sanction.kind));
    if (!allThreeSerious) {
      // Downgrade to the heaviest non-serious measure allowed by the statute (e.g. timeout / attachments / delete_message / reprimand)
      const fallback = [...offense.sanctions]
        .filter((s) => !SERIOUS_SANCTIONS.has(s.kind))
        .at(-1) ?? { kind: 'reprimand' as const, durationSeconds: null };
      chosen = { ...fallback, ...(chosen.deleteMessage && fallback.kind !== 'delete_message' ? { deleteMessage: true } : {}) };
    } else if (chosen.kind === 'life' && !violations.every((g) => g.sanction?.kind === 'life')) {
      // All 3 agreed on serious restriction, but not unanimous on `life` -> downgrade to `prison`
      chosen = violations.find((g) => g.sanction?.kind === 'prison')!.sanction!;
    }
  }
  if (offense.deleteOnViolation && chosen.kind !== 'delete_message') {
    chosen = { ...chosen, deleteMessage: true };
  }
  return { responsible: true, sanction: chosen };
}

// ---- Advance Active Cases ----

function emitCaseFeedback(c: CaseRecord, outcomeLabel: string, now: number): void {
  store.recordSignal({
    guildId: c.guild_id,
    kind: 'case_feedback',
    dedupeKey: `case-feedback:${c.guild_id}:${c.id}:${c.status}`,
    title: `確定審査フィードバック（審査案件 #${c.id}：${outcomeLabel}）`,
    body: `${c.kind === 'constitutional' ? '規約適合性審査' : '規約違反の審査'} #${c.id}（対象規約 #${c.statute_id ?? 'なし'}）が「${outcomeLabel}」で確定しました。条文の曖昧さ・過不足・保護例外に改善点があるか確認してください。問題がなければ現状維持としてください。`,
    now,
  });
}

async function executeFinalSanction(guild: Guild, cfg: GuildConfig, c: CaseRecord, statute: StatuteRecord, now: number): Promise<CaseRecord> {
  const offense = statute.spec.offense;
  const chosen = c.chosen_sanction ?? { kind: 'reprimand', durationSeconds: null };
  const shouldDeleteEvidence = Boolean(
    chosen.kind === 'delete_message' || chosen.deleteMessage || offense?.deleteOnViolation,
  );
  let roleId: string | null = null;
  let status: 'active' | 'recorded' = 'recorded';

  // Always delete offending message(s) whenever delete_message, compound deleteMessage, or statute deleteOnViolation is set!
  if (shouldDeleteEvidence) {
    await deleteEvidenceMessages(guild, cfg, c.evidence);
  }

  if (chosen.kind === 'timeout') {
    const durSec = chosen.durationSeconds ?? 3600;
    status = 'active';
    await applyMemberTimeout(guild, c.accused_id!, durSec, `確定モデレーション措置（審査案件 #${c.id} / 規約 #${statute.id}）`);
  } else if (chosen.kind !== 'reprimand' && chosen.kind !== 'delete_message') {
    const binding = findRoleBinding(guild.id, chosen.kind);
    if (!binding) throw new Error(`登録ロール定義 ${chosen.kind} が見つかりません。`);
    roleId = binding.roleId;
    status = 'active';
    await applySanctionRole(guild, c.accused_id!, roleId, `確定モデレーション措置（審査案件 #${c.id} / 規約 #${statute.id}）`);
  }

  // Crash-safe idempotency: never insert duplicate sanction rows if retried from 'enforcing'.
  const existingSanction = store.getSanctionByCaseId(c.id);
  const sanctionRow =
    existingSanction ??
    store.createSanction({
      caseId: c.id,
      guildId: guild.id,
      userId: c.accused_id!,
      statuteId: statute.id,
      kind: chosen.kind,
      roleId,
      durationSeconds: chosen.durationSeconds,
      startedAt: now,
      status,
    });

  const finalized = store.updateCase(
    c.id,
    { status: 'finalized', finalized_at: now, stage_ends_at: null, failure_count: 0, last_error: null, retry_after: null },
    now,
  );
  const modeNote = cfg.enforcement_mode === 'live' ? '' : '（記録のみモード）';
  const privateSummary = `【措置確定】審査案件 #${c.id}（規約 #${statute.id}「${statute.title}」）\n措置内容：${formatSanctionJa(chosen)}${modeNote}${sanctionRow.kind === 'life' ? '\n※ オブザーバー2名の合意による `/pardon` 個別解除審査の対象です。' : ''}`;
  await notifyCaseChannel(guild, cfg, finalized, `### 審査決定の確定・措置適用\n${privateSummary}`, { archive: true });

  // Server-internal enforcement log records user_id ONLY (no real names, no defense quotes, no mention ping)
  const internalLogLine = `【措置確定】審査案件 #${c.id}／対象ユーザーID: \`${c.accused_id}\`／規約 #${statute.id}「${statute.title}」\n措置：${formatSanctionJa(chosen)}${modeNote}${sanctionRow.kind === 'life' ? '\n※ `/pardon` 個別解除対象' : ''}`;
  await postEnforcementLog(guild, cfg, internalLogLine);

  // Distill anonymized precedent ($0 AI cost) & sync anonymized case + precedent to Web
  recordPrecedentFromCase(finalized, statute, now);
  void syncLawSiteForGuild(guild.id).catch(() => {});

  // Emit legislative feedback only when the panel split (borderline ambiguity), avoiding churn on routine unanimous cases.
  const hasSplit = finalized.verdicts.some((v) => v.verdict === 'not_responsible');
  if (hasSplit) {
    emitCaseFeedback(finalized, `規約違反あり・意見割れ（${formatSanctionJa(chosen)}）`, now);
  }
  store.audit(guild.id, 'system', 'case.executed', 'case', c.id, { sanctionId: sanctionRow.id, chosen }, now);
  return finalized;
}

export async function advanceCase(guild: Guild, cfg: GuildConfig, c: CaseRecord, now = Date.now()): Promise<CaseRecord> {
  if (cfg.status !== 'active') return c;
  if (c.retry_after && now < c.retry_after) return c;
  const constitution = store.getActiveConstitution(guild.id);
  if (!constitution) return c;

  try {
    // ---- Constitutional / Charter Compatibility Review ----
    if (c.kind === 'constitutional') {
      if (c.status !== 'trial') return c;
      const statute = c.statute_id ? store.getStatute(c.statute_id) : null;
      if (!statute || statute.status !== 'active') {
        return store.updateCase(c.id, { status: 'dismissed', finalized_at: now }, now);
      }
      const seats = await runIndependentPanel(3, (seatIndex, lens) =>
        callStructuredAI<JudicialSeatVerdict>({
          guildId: guild.id,
          purpose: 'judiciary.constitutional_challenge',
          seat: seatIndex + 1,
          thinking: 'disabled',
          instruction: `You are Independent Compatibility Review Seat ${seatIndex + 1}. Lens: ${lens}.
Independently judge whether the challenged active community rule violates the Guild Constitution/Charter (do NOT defer to any prior pre-enactment review).
Return JSON: {"verdict":"constitutional|unconstitutional","reasons":["簡潔な日本語理由1","..."]}`,
          data: {
            constitution: constitution.content,
            statute: { id: statute.id, title: statute.title, text: statute.text, spec: statute.spec },
            challengeGrounds: c.submissions.map((s) => s.content),
          },
          validate: (raw) => {
            if (!isRecord(raw)) throw new Error('must be object');
            const v = raw.verdict;
            if (v !== 'constitutional' && v !== 'unconstitutional') throw new Error('invalid verdict');
            const reasons = Array.isArray(raw.reasons)
              ? raw.reasons
                  .filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
                  .map((r) => sanitizePublicDocText(r, 240))
                  .filter(Boolean)
              : [];
            if (!reasons.length) throw new Error('reasons required');
            return { seat: seatIndex + 1, lens, stage: 'constitutional', verdict: v, sanction: null, reasons: reasons.slice(0, 4) };
          },
        }),
      );
      const unconstCount = seats.filter((s) => s.verdict === 'unconstitutional').length;
      const seatLines = seats.map((s) => `・第${s.seat}席：${s.verdict === 'unconstitutional' ? '規約無効（不適合）' : '規約有効（適合）'} — ${s.reasons[0] ?? ''}`);

      if (unconstCount >= 2) {
        const endedStatute = store.endStatute(statute.id, 'unconstitutional', now);
        const activeSanctions = store.listActiveSanctionsByStatute(guild.id, statute.id);
        for (const s of activeSanctions) {
          await revokeSanction(guild, s, 'revoked', { reason: `規約無効の決定（適合性審査 #${c.id}）に伴う解除` }, now);
        }
        const done = store.updateCase(c.id, { status: 'finalized', verdicts: seats, finalized_at: now }, now);
        recordPrecedentFromCase(done, endedStatute ?? statute, now);
        await syncLawSiteForGuild(guild.id).catch(() => {});
        const text = `### 規約無効の決定（${unconstCount}/3 不適合）\n規約 #${statute.id}「${statute.title}」は無効となり、関連する利用制限 ${activeSanctions.length} 件を解除しました。\n${seatLines.join('\n')}`;
        await postToPublicCaseThread(guild, done, text, { archive: true });
        await postEnforcementLog(guild, cfg, text);
        emitCaseFeedback(done, '規約無効', now);
        return done;
      }

      const done = store.updateCase(c.id, { status: 'finalized', verdicts: seats, finalized_at: now }, now);
      recordPrecedentFromCase(done, statute, now);
      await syncLawSiteForGuild(guild.id).catch(() => {});
      await postToPublicCaseThread(guild, done, `### 規約有効の決定（不適合 ${unconstCount}/3）\n規約 #${statute.id}「${statute.title}」は現行のまま有効です。\n${seatLines.join('\n')}`, { archive: true });
      emitCaseFeedback(done, '規約有効維持', now);
      return done;
    }

    // ---- Private Community Rule Violation Review ----
    const statute = c.statute_id ? store.getStatute(c.statute_id) : null;
    if (!statute || !statute.spec.offense || statute.status === 'unconstitutional') {
      const dismissed = store.updateCase(c.id, { status: 'dismissed', finalized_at: now, stage_ends_at: null }, now);
      if (statute?.status === 'unconstitutional') {
        await notifyCaseChannel(
          guild,
          cfg,
          dismissed,
          `### 審査終了\n対象規約（規約 #${statute.id}「${statute.title}」）が無効となったため、本件の審査を直ちに終了しました。`,
          { archive: true },
        );
      }
      void syncLawSiteForGuild(guild.id).catch(() => {});
      return dismissed;
    }

    if (c.status === 'defense') {
      if (c.stage_ends_at && now < c.stage_ends_at) return c;
      c = store.updateCase(c.id, { status: 'trial', stage_ends_at: null }, now);
    }

    if (c.status === 'trial') {
      const seats = await runCriminalPanel(guild.id, c, statute, 'trial', constitution.content);
      const outcome = decideStageOutcome(seats, statute.spec.offense);
      const seatLines = seats.map(
        (s) => `・第${s.seat}席：${s.verdict === 'responsible' ? `規約違反あり（${formatSanctionJa(s.sanction!)}）` : '規約違反なし'} — ${s.reasons[0] ?? ''}`,
      );
      if (!outcome.responsible || !outcome.sanction) {
        const done = store.updateCase(c.id, { status: 'acquitted', verdicts: [...c.verdicts, ...seats], finalized_at: now }, now);
        await notifyCaseChannel(guild, cfg, done, `### 一次審査決定：規約違反なし（措置なし）\n${seatLines.join('\n')}`, { archive: true });
        recordPrecedentFromCase(done, statute, now);
        void syncLawSiteForGuild(guild.id).catch(() => {});
        emitCaseFeedback(done, '一次審査・違反なし', now);
        return done;
      }
      const appealEndsAt = now + Math.max(1, cfg.appeal_hours) * HOUR;
      const next = store.updateCase(
        c.id,
        {
          status: 'appeal_window',
          verdicts: [...c.verdicts, ...seats],
          chosen_sanction: outcome.sanction,
          stage_ends_at: appealEndsAt,
          failure_count: 0,
          last_error: null,
          retry_after: null,
        },
        now,
      );
      await notifyCaseChannel(
        guild,
        cfg,
        next,
        `### 一次審査決定：規約違反あり（${formatSanctionJa(outcome.sanction)}）\n${seatLines.join('\n')}\n\n再審査の申立期限：<t:${Math.floor(appealEndsAt / 1000)}:F>${SERIOUS_SANCTIONS.has(outcome.sanction.kind) ? '\n※ 重大な利用制限のため、申立てがない場合でも期限後に自動で再審査・最終審査（三段階全席一致）へ進みます。' : '\n※ 再審査の受付期間中は措置を適用しません。'}`,
        { components: caseActionButtons(next.id, 'appeal') },
      );
      return next;
    }

    if (c.status === 'appeal_window') {
      if (c.stage_ends_at && now < c.stage_ends_at) return c;
      if (c.chosen_sanction && SERIOUS_SANCTIONS.has(c.chosen_sanction.kind)) {
        // Mandatory 3-stage unanimity: automatically run independent 2nd stage (appeal) before final review!
        c = store.updateCase(c.id, { status: 'appeal', stage_ends_at: null }, now);
      } else {
        return executeFinalSanction(guild, cfg, c, statute, now);
      }
    }

    if (c.status === 'appeal') {
      const seats = await runCriminalPanel(guild.id, c, statute, 'appeal', constitution.content);
      const outcome = decideStageOutcome(seats, statute.spec.offense);
      const seatLines = seats.map(
        (s) => `・再審査第${s.seat}席：${s.verdict === 'responsible' ? `規約違反あり（${formatSanctionJa(s.sanction!)}）` : '規約違反なし'} — ${s.reasons[0] ?? ''}`,
      );
      if (!outcome.responsible || !outcome.sanction) {
        const done = store.updateCase(c.id, { status: 'acquitted', verdicts: [...c.verdicts, ...seats], finalized_at: now }, now);
        await notifyCaseChannel(guild, cfg, done, `### 再審査決定：規約違反なし（一次決定を取消）\n${seatLines.join('\n')}`, { archive: true });
        recordPrecedentFromCase(done, statute, now);
        void syncLawSiteForGuild(guild.id).catch(() => {});
        emitCaseFeedback(done, '再審査・違反なし', now);
        return done;
      }
      // Never increase restriction above original review choice
      const effectiveSanction = c.chosen_sanction ? leastSevereSanction([c.chosen_sanction, outcome.sanction]) : outcome.sanction;
      if (SERIOUS_SANCTIONS.has(effectiveSanction.kind)) {
        const finalDefEnds = now + Math.max(1, cfg.defense_hours) * HOUR;
        const next = store.updateCase(
          c.id,
          {
            status: 'final_window',
            verdicts: [...c.verdicts, ...seats],
            chosen_sanction: effectiveSanction,
            stage_ends_at: finalDefEnds,
            failure_count: 0,
            last_error: null,
            retry_after: null,
          },
          now,
        );
        await notifyCaseChannel(
          guild,
          cfg,
          next,
          `### 再審査決定：全席一致（${formatSanctionJa(effectiveSanction)}）\n${seatLines.join('\n')}\n\n最終審査の弁明締切：<t:${Math.floor(finalDefEnds / 1000)}:F>（重大な利用制限のため第三段階の独立全員一致審査を行います）`,
          { components: caseActionButtons(next.id, 'final_defense') },
        );
        return next;
      }
      const next = store.updateCase(
        c.id,
        { status: 'enforcing', verdicts: [...c.verdicts, ...seats], chosen_sanction: effectiveSanction },
        now,
      );
      return executeFinalSanction(guild, cfg, next, statute, now);
    }

    if (c.status === 'final_window') {
      if (c.stage_ends_at && now < c.stage_ends_at) return c;
      c = store.updateCase(c.id, { status: 'final_review', stage_ends_at: null }, now);
    }

    if (c.status === 'final_review') {
      const seats = await runCriminalPanel(guild.id, c, statute, 'final_review', constitution.content);
      const outcome = decideStageOutcome(seats, statute.spec.offense);
      const seatLines = seats.map(
        (s) => `・最終審査第${s.seat}席：${s.verdict === 'responsible' ? `規約違反あり（${formatSanctionJa(s.sanction!)}）` : '規約違反なし'} — ${s.reasons[0] ?? ''}`,
      );
      if (!outcome.responsible || !outcome.sanction) {
        const done = store.updateCase(c.id, { status: 'acquitted', verdicts: [...c.verdicts, ...seats], finalized_at: now }, now);
        await notifyCaseChannel(guild, cfg, done, `### 最終審査決定：規約違反なし（一次決定を取消）\n${seatLines.join('\n')}`, { archive: true });
        recordPrecedentFromCase(done, statute, now);
        void syncLawSiteForGuild(guild.id).catch(() => {});
        emitCaseFeedback(done, '最終審査・違反なし', now);
        return done;
      }
      const effectiveSanction = c.chosen_sanction ? leastSevereSanction([c.chosen_sanction, outcome.sanction]) : outcome.sanction;
      const next = store.updateCase(
        c.id,
        { status: 'enforcing', verdicts: [...c.verdicts, ...seats], chosen_sanction: effectiveSanction },
        now,
      );
      return executeFinalSanction(guild, cfg, next, statute, now);
    }

    if (c.status === 'enforcing') {
      return executeFinalSanction(guild, cfg, c, statute, now);
    }

    return c;
  } catch (error) {
    const failures = c.failure_count + 1;
    const errText = error instanceof Error ? error.message : String(error);
    console.error(`[gov3] advanceCase #${c.id} failed (attempt ${failures}):`, errText);
    return store.updateCase(
      c.id,
      { failure_count: failures, last_error: errText.slice(0, 400), retry_after: now + retryBackoffMs(failures) },
      now,
    );
  }
}

export async function advanceActiveCases(guild: Guild, cfg: GuildConfig, now = Date.now()): Promise<void> {
  store.expirePendingPardons(guild.id, now);
  for (const c of store.listCases(guild.id, { activeOnly: true, limit: 10 })) {
    await advanceCase(guild, cfg, c, now);
  }
}

// ---- Individual Observer Relief / Pardon (利用制限の個別解除) ----

export async function proposePardon(
  guild: Guild,
  cfg: GuildConfig,
  input: { proposerId: string; proposerIsObserver: boolean; caseId: number; now?: number },
): Promise<PardonRecord> {
  const now = input.now ?? Date.now();
  const active = store.listActiveSanctions(guild.id).find((s) => s.case_id === input.caseId && SERIOUS_SANCTIONS.has(s.kind));
  if (!active) throw new Error(`審査案件 #${input.caseId} に適用中の重大な利用制限が見つかりません。`);
  const existingPending = store.findPendingPardonForCase(guild.id, active.case_id, now);
  if (existingPending) {
    throw new Error(`審査案件 #${active.case_id} の解除提案 #${existingPending.id} がすでに同意待ちです。既存のカードから同意してください。`);
  }
  const initialApprovals = input.proposerIsObserver ? [input.proposerId] : [];
  const pardon = store.createPardon({
    guildId: guild.id,
    caseId: active.case_id,
    sanctionId: active.id,
    proposerId: input.proposerId,
    initialApprovals,
    expiresAt: now + DAY,
    now,
  });
  store.audit(guild.id, input.proposerId, 'pardon.proposed', 'pardon', pardon.id, { caseId: active.case_id }, now);
  return pardon;
}

export async function approvePardon(
  guild: Guild,
  cfg: GuildConfig,
  pardonId: number,
  approverId: string,
  now = Date.now(),
): Promise<{ ok: boolean; granted: boolean; message: string }> {
  const p = store.getPardon(pardonId);
  if (!p || p.guild_id !== guild.id || p.status !== 'pending') {
    return { ok: false, granted: false, message: 'この利用制限解除提案はすでに終了しています。' };
  }
  if (now >= p.expires_at) {
    store.updatePardon(p.id, { status: 'expired' });
    return { ok: false, granted: false, message: 'この利用制限解除提案は24時間の期限切れにより失効しました。' };
  }
  const member = await guild.members.fetch(approverId).catch(() => null);
  if (!member || member.user.bot || !cfg.observer_role_id || !member.roles.cache.has(cfg.observer_role_id)) {
    return { ok: false, granted: false, message: '利用制限の解除に同意できるのはオブザーバーのみです。' };
  }
  const approvals = [...new Set([...p.approvals, approverId])];
  if (approvals.length >= 2) {
    const sanction = store.getSanction(p.sanction_id);
    if (sanction && sanction.status === 'active') {
      await revokeSanction(guild, sanction, 'pardoned', { pardonedBy: approvals.join(','), reason: `オブザーバー2名合意による個別解除 #${p.id}` }, now);
    }
    store.updatePardon(p.id, { approvals, status: 'granted' });
    await postEnforcementLog(guild, cfg, `【利用制限解除】審査案件 #${p.case_id} の利用制限がオブザーバー2名の合意により解除されました。`);
    return { ok: true, granted: true, message: `オブザーバー2名の合意が揃い、審査案件 #${p.case_id} の利用制限を解除しました。` };
  }
  store.updatePardon(p.id, { approvals });
  return { ok: true, granted: false, message: `解除同意を記録しました（現在 ${approvals.length}/2 名）。` };
}
