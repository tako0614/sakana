import type { Guild } from 'discord.js';
import { db } from '../db.js';
import { callStructuredAI } from './ai.js';
import { readChannelArchiveMessagesSince, sanitizePublicDocText, sanitizeTopicKey, upsertSanitizedDossier } from './documents.js';
import { collectPublicChannelMap } from './patrol.js';
import { store } from './schema.js';
import {
  DAY,
  HOUR,
  isRecord,
  isSubstantiveText,
  type BatchStatus,
  type ClaimKind,
  type GuildConfig,
  type IssueStatus,
  type SceneKind,
} from './types.js';

const BATCH_WINDOW_MAX_MESSAGES = 60;
const MAX_CHANNELS_PER_BATCH_CYCLE = 6;
const MIN_CHANNEL_MESSAGES_FOR_IMMEDIATE_BATCH = 25;
const MAX_CHANNEL_WAIT_MS = 2 * HOUR;

interface DistilledScene {
  kind: SceneKind;
  activity: string;
  condition: string;
  obstruction: string;
  consequence: string;
  protectedActivities: string[];
  uncertainty: string;
  relatedStatuteIds: number[];
  indices: number[];
  issueSuggestion: {
    topicKey: string;
    title: string;
    question: string;
    hypothesis: string;
    claimKind: ClaimKind;
    assertion: string;
  } | null;
}

interface BatchDistillationResult {
  status: 'observed_normal' | 'finding' | 'counterexample' | 'insufficient';
  summary: string;
  scenes: DistilledScene[];
}

const VALID_SCENE_KINDS = new Set<SceneKind>([
  'friction',
  'ambiguity',
  'harm',
  'self_heal',
  'chilling',
  'positive_norm',
  'calm',
]);

const VALID_CLAIM_KINDS = new Set<ClaimKind>(['support', 'counter', 'self_heal', 'chilling', 'alternative']);

function validateBatchDistillation(
  raw: unknown,
  maxIdx: number,
  activeStatuteIds: ReadonlySet<number>,
): BatchDistillationResult {
  if (!isRecord(raw)) throw new Error('batch distillation output must be an object');
  const status = raw.status as BatchDistillationResult['status'];
  if (!['observed_normal', 'finding', 'counterexample', 'insufficient'].includes(status)) {
    throw new Error(`invalid batch status: ${String(raw.status)}`);
  }
  const summary = sanitizePublicDocText(String(raw.summary ?? ''), 320) || '公開チャンネルの会話区間を確認しました。';
  const scenes: DistilledScene[] = [];
  if (Array.isArray(raw.scenes)) {
    for (const s of raw.scenes.slice(0, 4)) {
      if (!isRecord(s)) continue;
      const kind = VALID_SCENE_KINDS.has(s.kind as SceneKind) ? (s.kind as SceneKind) : 'calm';
      const activity = sanitizePublicDocText(String(s.activity ?? ''), 140);
      const condition = sanitizePublicDocText(String(s.condition ?? ''), 200);
      const obstruction = sanitizePublicDocText(String(s.obstruction ?? ''), 240);
      const consequence = sanitizePublicDocText(String(s.consequence ?? ''), 240);
      if (!activity) continue;
      const protectedActivities = Array.isArray(s.protectedActivities)
        ? s.protectedActivities
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .map((x) => sanitizePublicDocText(x, 120))
            .filter(Boolean)
            .slice(0, 4)
        : [];
      const uncertainty = sanitizePublicDocText(String(s.uncertainty ?? ''), 200);
      const relatedStatuteIds = Array.isArray(s.relatedStatuteIds)
        ? [...new Set(s.relatedStatuteIds.map(Number))].filter((id) => activeStatuteIds.has(id))
        : [];
      const indices = Array.isArray(s.indices)
        ? [...new Set(s.indices.map(Number))].filter((n) => Number.isInteger(n) && n >= 1 && n <= maxIdx)
        : [];
      let issueSuggestion: DistilledScene['issueSuggestion'] = null;
      if (isRecord(s.issueSuggestion)) {
        const rawKey = typeof s.issueSuggestion.topicKey === 'string' ? s.issueSuggestion.topicKey.trim() : '';
        const title = sanitizePublicDocText(String(s.issueSuggestion.title ?? ''), 80);
        const question = sanitizePublicDocText(String(s.issueSuggestion.question ?? ''), 220);
        const hypothesis = sanitizePublicDocText(String(s.issueSuggestion.hypothesis ?? ''), 240);
        const assertion = sanitizePublicDocText(String(s.issueSuggestion.assertion ?? ''), 220);
        const claimKind = VALID_CLAIM_KINDS.has(s.issueSuggestion.claimKind as ClaimKind)
          ? (s.issueSuggestion.claimKind as ClaimKind)
          : 'support';
        if (rawKey && title && (question || hypothesis) && assertion) {
          issueSuggestion = {
            topicKey: sanitizeTopicKey(rawKey),
            title,
            question: question || `${title}をどう解決し、日常の自由な営みを守るか`,
            hypothesis: hypothesis || assertion,
            claimKind,
            assertion,
          };
        }
      }
      scenes.push({
        kind,
        activity,
        condition: condition || '通常の公開会話',
        obstruction: obstruction || '特段の支障なし',
        consequence: consequence || '平穏に継続',
        protectedActivities,
        uncertainty,
        relatedStatuteIds,
        indices,
        issueSuggestion,
      });
    }
  }
  return { status, summary, scenes };
}

/**
 * Layer 1 -> Layer 2 Generalized Conversation-Batch Observation.
 * Processes each active public channel coherently (never mixing unrelated topics across channels),
 * records every observed range atomically (distinguishing normal, finding, counterexample, and failed),
 * accumulates anonymized L1 scenes (gov3_scenes) with deletion-dependency links,
 * and aggregates independent claims/counter-evidence into L2 issues (gov3_issues + gov3_claims) + public dossiers.
 *
 * Strictly insulated from individual moderation enforcement (never files cases or sanctions).
 */
export async function runConversationBatchObservation(
  guild: Guild,
  cfg: GuildConfig,
  now = Date.now(),
  options: { immediate?: boolean; includeArchiveBackfillHours?: number } = {},
): Promise<{ batchesRecorded: number; scenesRecorded: number; issuesUpdated: number }> {
  if (cfg.status !== 'active') return { batchesRecorded: 0, scenesRecorded: 0, issuesUpdated: 0 };

  const publicChannels = await collectPublicChannelMap(guild, cfg).catch(() => new Map<string, string>());
  if (publicChannels.size === 0) return { batchesRecorded: 0, scenesRecorded: 0, issuesUpdated: 0 };

  const activeStatutes = store.listStatutes(guild.id, true);
  const activeStatuteIds = new Set(activeStatutes.map((s) => s.id));
  const existingIssues = store.listIssues(guild.id, 25);

  let batchesRecorded = 0;
  let scenesRecorded = 0;
  let issuesUpdated = 0;
  const backfillSince = options.includeArchiveBackfillHours
    ? now - options.includeArchiveBackfillHours * HOUR
    : now - 24 * HOUR;

  for (const [channelId, channelName] of publicChannels.entries()) {
    if (batchesRecorded >= MAX_CHANNELS_PER_BATCH_CYCLE) break;
    const lastEnd = store.getChannelLastBatchEnd(guild.id, channelId);
    const sinceTs = lastEnd > 0 ? lastEnd : backfillSince;

    // Collect unread human public messages for THIS conversation space from gov3_activity + read-only archive.sqlite
    const actRows = db
      .prepare<[string, string, number, number, number], { message_id: string; user_id: string; content: string; created_at: number }>(`
        SELECT message_id, user_id, content, created_at
        FROM gov3_activity
        WHERE guild_id=? AND channel_id=? AND created_at>? AND created_at<=? AND content<>''
        ORDER BY created_at ASC, message_id ASC
        LIMIT ?
      `)
      .all(guild.id, channelId, sinceTs, now, BATCH_WINDOW_MAX_MESSAGES);

    const archRows =
      actRows.length < BATCH_WINDOW_MAX_MESSAGES
        ? readChannelArchiveMessagesSince({
            guildId: guild.id,
            channelId,
            allowedPublicChannelIds: new Set(publicChannels.keys()),
            afterCreatedAt: sinceTs,
            upToCreatedAt: now,
            limit: BATCH_WINDOW_MAX_MESSAGES,
          })
        : [];

    const byId = new Map<string, { message_id: string; user_id: string; content: string; created_at: number }>();
    for (const r of archRows) byId.set(r.message_id, r);
    for (const r of actRows) byId.set(r.message_id, r);
    const msgs = [...byId.values()]
      .sort((a, b) => a.created_at - b.created_at || a.message_id.localeCompare(b.message_id))
      .slice(0, BATCH_WINDOW_MAX_MESSAGES);

    if (!msgs.length) continue;

    const firstTs = msgs[0]!.created_at;
    const lastTs = msgs.at(-1)!.created_at;
    const hasSubstantive = msgs.some((m) => isSubstantiveText(m.content));

    if (!hasSubstantive) {
      if (now - firstTs >= MAX_CHANNEL_WAIT_MS || options.immediate) {
        store.recordBatch({
          guildId: guild.id,
          channelId,
          channelName,
          rangeStart: firstTs,
          rangeEnd: lastTs,
          messageCount: msgs.length,
          status: 'observed_normal',
          summary: '短文の雑談・応答のみで特段の摩擦なし。',
          now,
        });
        batchesRecorded++;
      }
      continue;
    }

    const ready =
      options.immediate ||
      msgs.length >= MIN_CHANNEL_MESSAGES_FOR_IMMEDIATE_BATCH ||
      now - firstTs >= MAX_CHANNEL_WAIT_MS;
    if (!ready) continue;

    const speakerTags = new Map<string, string>();
    const anonymized = msgs.map((m, idx) => {
      let tag = speakerTags.get(m.user_id);
      if (!tag) {
        tag = `P${speakerTags.size + 1}`;
        speakerTags.set(m.user_id, tag);
      }
      return {
        idx: idx + 1,
        speaker: tag,
        at: m.created_at,
        text: sanitizePublicDocText(m.content, 320),
      };
    });

    try {
      const distilled = await callStructuredAI<BatchDistillationResult>({
        guildId: guild.id,
        purpose: 'observation.batch_distill',
        thinking: 'disabled',
        instruction: `You are the Community Scene Observer (Layer 1).
Read this single-channel public conversation batch and distill ONLY factual institutional scenes (事例メモ) — NEVER judge individuals, NEVER propose punishments, NEVER quote raw prose verbatim, NEVER include names/IDs/handles.
CRITICAL PRINCIPLES:
1. Record BOTH problems AND healthy signals:
   - "friction" (conflict/confusion), "ambiguity" (unclear rule boundary), "harm" (clear disruption/abuse), "chilling" (a rule deterred innocent activity)
   - "self_heal" (members resolved an issue themselves without rules!), "positive_norm" (healthy culture worth protecting), "calm" (normal peaceful conversation)
2. If the batch is peaceful everyday chat with no notable friction/ambiguity/rule-relevant scene, return status:"observed_normal" and scenes:[] (or 1 "calm"/"positive_norm" scene).
3. Whenever a scene connects to an existing issue in existingIssues, REUSE its exact topicKey so independent batches aggregate into ONE issue instead of duplicating topics! Use ASCII kebab-case topicKeys (e.g. "spam-links", "self-promo-boundary", "legal-vs-speech").
4. Always record protectedActivities (what innocent human activity must NOT be harmed by any future intervention) and uncertainty.
Return JSON:
{
  "status": "observed_normal|finding|counterexample|insufficient",
  "summary": "この区間の簡潔な要約 <=200 chars",
  "scenes": [{
    "kind": "friction|ambiguity|harm|self_heal|chilling|positive_norm|calm",
    "activity": "行われていた日常の営み <=100 chars",
    "condition": "発生条件・状況 <=160 chars",
    "obstruction": "生じた支障や疑問（平穏なら'なし'） <=200 chars",
    "consequence": "起きた結果 <=200 chars",
    "protectedActivities": ["守るべき営み1", "..."],
    "uncertainty": "不確実な点 <=160 chars",
    "relatedStatuteIds": [],
    "indices": [1, 2],
    "issueSuggestion": null OR {
      "topicKey": "ascii-kebab-slug",
      "title": "課題名 <=60 chars",
      "question": "守るべき営みと課題を両立させる問い <=180 chars",
      "hypothesis": "原因仮説 <=200 chars",
      "claimKind": "support|counter|self_heal|chilling|alternative",
      "assertion": "この事例から得られた根拠または反証1文 <=180 chars"
    }
  }]
}`,
        data: {
          channelName,
          activeStatutes: activeStatutes.map((s) => ({ id: s.id, code: s.code, title: s.title, summary: s.summary })),
          existingIssues: existingIssues.map((i) => ({
            topicKey: i.topic_key,
            title: i.title,
            question: i.question,
            status: i.status,
          })),
          messages: anonymized,
        },
        validate: (raw) => validateBatchDistillation(raw, anonymized.length, activeStatuteIds),
      });

      const batchRow = store.recordBatch({
        guildId: guild.id,
        channelId,
        channelName,
        rangeStart: firstTs,
        rangeEnd: lastTs,
        messageCount: msgs.length,
        status: distilled.status as BatchStatus,
        summary: distilled.summary,
        now,
      });
      batchesRecorded++;

      for (const sc of distilled.scenes) {
        const evIds = sc.indices.map((i) => msgs[i - 1]?.message_id).filter((id): id is string => Boolean(id));
        const sceneRow = store.recordScene({
          guildId: guild.id,
          batchId: batchRow.id,
          channelId,
          kind: sc.kind,
          activity: sc.activity,
          condition: sc.condition,
          obstruction: sc.obstruction,
          consequence: sc.consequence,
          protectedActivities: sc.protectedActivities,
          uncertainty: sc.uncertainty,
          relatedStatuteIds: sc.relatedStatuteIds,
          evidenceMessageIds: evIds,
          now,
        });
        scenesRecorded++;

        if (sc.issueSuggestion) {
          const sug = sc.issueSuggestion;
          const prevIssue = existingIssues.find((i) => i.topic_key === sug.topicKey);
          const nextStatus: IssueStatus = prevIssue?.status ?? 'emerging';
          const issueRow = store.upsertIssue({
            guildId: guild.id,
            topicKey: sug.topicKey,
            title: prevIssue?.title ?? sug.title,
            question: prevIssue?.question ?? sug.question,
            protectedActivity: sc.protectedActivities[0] ?? prevIssue?.protected_activity ?? sc.activity,
            hypothesis: sug.hypothesis,
            status: nextStatus,
            relatedStatuteIds: [...(prevIssue?.related_statute_ids ?? []), ...sc.relatedStatuteIds],
            nextReviewAt: prevIssue?.next_review_at ?? now + DAY,
            now,
          });
          // Independent event key: one conversation batch counts as ONE independent observation per issue/claimKind!
          const claim = store.recordClaim({
            guildId: guild.id,
            issueId: issueRow.id,
            sceneId: sceneRow.id,
            kind: sug.claimKind,
            assertion: sug.assertion,
            independentKey: `batch:${batchRow.id}:${channelId}:${sug.claimKind}`,
            sourceMessageIds: evIds,
            now,
          });
          if (claim) {
            issuesUpdated++;
            // Project generalized, de-identified view onto public dossier (Public Membrane)
            const validClaims = store.listValidClaimsForIssue(guild.id, issueRow.id);
            const proPoints = validClaims
              .filter((c) => c.kind === 'support' || c.kind === 'chilling')
              .map((c) => c.assertion)
              .slice(0, 6);
            const conPoints = validClaims
              .filter((c) => c.kind === 'counter' || c.kind === 'self_heal' || c.kind === 'alternative')
              .map((c) => c.assertion)
              .slice(0, 6);
            upsertSanitizedDossier(
              guild.id,
              {
                topicKey: issueRow.topic_key,
                title: issueRow.title,
                status: issueRow.status === 'resolved' ? 'resolved' : issueRow.status === 'dormant' ? 'deferred' : 'open',
                background: `${issueRow.question}（仮説：${issueRow.hypothesis}）`,
                proPoints,
                conPoints,
                historyNote: `公開バッチ観測（独立根拠 ${validClaims.length}件）を更新`,
                assessment: `守るべき営み：${issueRow.protected_activity || '通常の自由な交流'}`,
              },
              now,
            );
          }
        }
      }
    } catch (error) {
      // Non-silence axiom: NEVER advance range on failure; explicitly record failed batch!
      store.recordBatch({
        guildId: guild.id,
        channelId,
        channelName,
        rangeStart: firstTs,
        rangeEnd: lastTs,
        messageCount: msgs.length,
        status: 'failed',
        summary: `観測バッチ失敗：${error instanceof Error ? error.message.slice(0, 180) : String(error)}`,
        now,
      });
      console.error('[gov3] batch observation failed for channel', channelId, error);
    }
  }

  return { batchesRecorded, scenesRecorded, issuesUpdated };
}

/**
 * Proactive Inquiry Trigger (Law 2 + Law 3 + Law 4):
 * Even when ZERO members filed a consultation, checks:
 *   1. L2 Issues with >= 2 independent supporting/chilling claims (or due for scheduled review)
 *   2. L3 Evaluations due for post-enactment verification
 * and emits signals into the legislative inbox so AI actively initiates improvement, reform, or dissolution!
 */
export function enqueueProactiveInquirySignals(guildId: string, now = Date.now()): number {
  let emitted = 0;

  // 1. Check L2 Issues with sufficient independent evidence across batches
  for (const issue of store.listIssues(guildId, 20)) {
    if (issue.status === 'resolved' || issue.status === 'dormant' || issue.status === 'deliberating') continue;
    const claims = store.listValidClaimsForIssue(guildId, issue.id);
    const substantiveCount = claims.filter((c) => c.kind !== 'self_heal' && c.kind !== 'counter').length;
    const counterCount = claims.filter((c) => c.kind === 'counter' || c.kind === 'self_heal').length;
    const hasMultiEvidence = substantiveCount >= 2;
    const dueReview = issue.next_review_at <= now && claims.length >= 1;
    if (!hasMultiEvidence && !dueReview) continue;

    const slot = Math.floor(now / (2 * DAY));
    const sig = store.recordSignal({
      guildId,
      kind: 'system_audit',
      dedupeKey: `proactive-issue:${guildId}:${issue.id}:${slot}`,
      title: `継続課題の自律検討：${issue.title}`,
      body: [
        `問い：${issue.question}`,
        `仮説：${issue.hypothesis}`,
        `守るべき営み：${issue.protected_activity || '通常の自由な交流'}`,
        `独立観測根拠：課題・摩擦・萎縮・境界論点 ${substantiveCount}件 / 反証・自然解決 ${counterCount}件`,
        `主な根拠：${claims.slice(0, 4).map((c) => `[${c.kind}] ${c.assertion}`).join(' ／ ')}`,
      ].join('\n'),
      now,
    });
    if (sig) {
      store.upsertIssue({
        guildId,
        topicKey: issue.topic_key,
        title: issue.title,
        question: issue.question,
        protectedActivity: issue.protected_activity,
        hypothesis: issue.hypothesis,
        status: 'investigating',
        relatedStatuteIds: issue.related_statute_ids,
        nextReviewAt: now + 3 * DAY,
        now,
      });
      emitted++;
    }
  }

  // 2. Check L3 Post-Enactment Evaluations due for outcome verification
  for (const ev of store.listEvaluations(guildId, { dueBefore: now, limit: 10 })) {
    const statute = store.getStatute(ev.statute_id);
    if (!statute || statute.status !== 'active') continue;
    const slot = Math.floor(now / (7 * DAY));
    const sig = store.recordSignal({
      guildId,
      kind: 'post_enactment_review',
      dedupeKey: `eval-check:${guildId}:${ev.statute_id}:${slot}`,
      title: `施行後帰結検証：${statute.title}`,
      body: [
        `規約 #${statute.id}「${statute.title}」の帰結検証時期です。`,
        `目的：${ev.objective}`,
        `期待した改善：${ev.expected_improvements.join('、')}`,
        `監視すべき副作用：${ev.adverse_outcomes.join('、')}`,
        '施行後の事例観測に照らし、維持・明確化・緩和・改正・廃止のいずれが総摩擦を最小化するか検証してください。',
      ].join('\n'),
      now,
    });
    if (sig) {
      store.upsertEvaluation({
        guildId,
        statuteId: ev.statute_id,
        issueId: ev.issue_id,
        objective: ev.objective,
        expectedImprovements: ev.expected_improvements,
        protectedActivities: ev.protected_activities,
        adverseOutcomes: ev.adverse_outcomes,
        status: ev.status,
        nextReviewAt: now + 14 * DAY,
        lastReport: ev.last_report,
        now,
      });
      emitted++;
    }
  }

  return emitted;
}
