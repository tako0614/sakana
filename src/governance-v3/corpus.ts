import type { Guild } from 'discord.js';
import { callStructuredAI } from './ai.js';
import {
  buildPublicArchiveAtlas,
  ensureDefaultCharter,
  sampleChannelHistoricalWindow,
  sanitizePublicDocText,
  sanitizeTopicKey,
  saveSynthesizedCharter,
  upsertSanitizedDossier,
} from './documents.js';
import { syncLawSiteForGuild } from './lawsite.js';
import { collectPublicChannelMap } from './patrol.js';
import { store } from './schema.js';
import {
  DAY,
  isRecord,
  type BatchStatus,
  type ClaimKind,
  type GuildConfig,
  type IssueStatus,
  type SceneKind,
} from './types.js';

const MAX_CORPUS_CHANNELS = 8;
const WHITEPAPER_REFRESH_INTERVAL_MS = DAY;

interface HistoryDistillationResult {
  status: 'observed_normal' | 'finding' | 'counterexample' | 'insufficient';
  channelRole: string;
  summary: string;
  scenes: Array<{
    kind: SceneKind;
    activity: string;
    condition: string;
    obstruction: string;
    consequence: string;
    protectedActivities: string[];
    uncertainty: string;
    indices: number[];
    issueSuggestion: {
      topicKey: string;
      title: string;
      question: string;
      hypothesis: string;
      claimKind: ClaimKind;
      assertion: string;
    } | null;
  }>;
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

function validateHistoryDistillation(raw: unknown, maxIdx: number): HistoryDistillationResult {
  if (!isRecord(raw)) throw new Error('history distillation must be an object');
  const status = raw.status as HistoryDistillationResult['status'];
  if (!['observed_normal', 'finding', 'counterexample', 'insufficient'].includes(status)) {
    throw new Error(`invalid history status: ${String(raw.status)}`);
  }
  const channelRole = sanitizePublicDocText(String(raw.channelRole ?? ''), 180) || '公開交流チャンネル';
  const summary = sanitizePublicDocText(String(raw.summary ?? ''), 300) || '公開履歴の区間を確認しました。';
  const scenes: HistoryDistillationResult['scenes'] = [];
  if (Array.isArray(raw.scenes)) {
    for (const s of raw.scenes.slice(0, 4)) {
      if (!isRecord(s)) continue;
      const kind = VALID_SCENE_KINDS.has(s.kind as SceneKind) ? (s.kind as SceneKind) : 'positive_norm';
      const activity = sanitizePublicDocText(String(s.activity ?? ''), 140);
      if (!activity) continue;
      const protectedActivities = Array.isArray(s.protectedActivities)
        ? s.protectedActivities
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .map((x) => sanitizePublicDocText(x, 120))
            .filter(Boolean)
            .slice(0, 4)
        : [];
      const indices = Array.isArray(s.indices)
        ? [...new Set(s.indices.map(Number))].filter((n) => Number.isInteger(n) && n >= 1 && n <= maxIdx)
        : [];
      let issueSuggestion: HistoryDistillationResult['scenes'][number]['issueSuggestion'] = null;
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
            question: question || `${title}と自由な営みをどう両立させるか`,
            hypothesis: hypothesis || assertion,
            claimKind,
            assertion,
          };
        }
      }
      scenes.push({
        kind,
        activity,
        condition: sanitizePublicDocText(String(s.condition ?? ''), 200) || '公開履歴上の日常会話',
        obstruction: sanitizePublicDocText(String(s.obstruction ?? ''), 240) || '特段の支障なし',
        consequence: sanitizePublicDocText(String(s.consequence ?? ''), 240) || '通常の交流が継続',
        protectedActivities,
        uncertainty: sanitizePublicDocText(String(s.uncertainty ?? ''), 200),
        indices,
        issueSuggestion,
      });
    }
  }
  return { status, channelRole, summary, scenes };
}

/**
 * Lawful, Incremental Historical Corpus Compiler (archive.sqlite -> L1 Scenes -> L2 Issues/Dossiers).
 * Stratifies top active public channels over 30d and 90d windows, strictly public-channel-only,
 * deleted=0, anonymized speakers, deletion-dependency tracked, and idempotent ($0 once baseline compiled).
 */
export async function runHistoricalCorpusCompilation(
  guild: Guild,
  cfg: GuildConfig,
  now = Date.now(),
  options: { maxStrataPerRun?: number } = {},
): Promise<{ strataCompiled: number; scenesRecorded: number; issuesUpdated: number; remainingStrata: number }> {
  if (cfg.status !== 'active') return { strataCompiled: 0, scenesRecorded: 0, issuesUpdated: 0, remainingStrata: 0 };

  const publicChannels = await collectPublicChannelMap(guild, cfg).catch(() => new Map<string, string>());
  if (publicChannels.size === 0) return { strataCompiled: 0, scenesRecorded: 0, issuesUpdated: 0, remainingStrata: 0 };

  const atlas = buildPublicArchiveAtlas({ guildId: guild.id, allowedPublicChannels: publicChannels, now });
  if (!atlas || !atlas.topChannels.length) {
    return { strataCompiled: 0, scenesRecorded: 0, issuesUpdated: 0, remainingStrata: 0 };
  }

  const allowedSet = new Set(publicChannels.keys());
  const activeStatutes = store.listStatutes(guild.id, true);
  const existingIssues = store.listIssues(guild.id, 30);
  const maxStrata = Math.max(1, Math.min(20, options.maxStrataPerRun ?? 2));

  // Build deterministic list of historical strata across top active public channels (d30 and d90)
  const plan: Array<{
    stratumKey: string;
    channelId: string;
    channelName: string;
    label: string;
    fromMs: number;
    toMs: number;
  }> = [];

  for (const ch of atlas.topChannels.slice(0, MAX_CORPUS_CHANNELS)) {
    if (ch.messages30d >= 10) {
      plan.push({
        stratumKey: `hist:${ch.channelId}:d30`,
        channelId: ch.channelId,
        channelName: ch.channelName,
        label: '直近30日履歴',
        fromMs: now - 30 * DAY,
        toMs: now - DAY,
      });
    }
    if (ch.messages90d > ch.messages30d + 10) {
      plan.push({
        stratumKey: `hist:${ch.channelId}:d90`,
        channelId: ch.channelId,
        channelName: ch.channelName,
        label: '31〜90日前履歴',
        fromMs: now - 90 * DAY,
        toMs: now - 30 * DAY,
      });
    }
  }

  const pendingPlan = plan.filter((item) => store.getChannelLastBatchEnd(guild.id, item.stratumKey) === 0);
  if (!pendingPlan.length) {
    return { strataCompiled: 0, scenesRecorded: 0, issuesUpdated: 0, remainingStrata: 0 };
  }

  let strataCompiled = 0;
  let scenesRecorded = 0;
  let issuesUpdated = 0;

  for (const item of pendingPlan.slice(0, maxStrata)) {
    const msgs = sampleChannelHistoricalWindow({
      guildId: guild.id,
      channelId: item.channelId,
      allowedPublicChannelIds: allowedSet,
      fromMs: item.fromMs,
      toMs: item.toMs,
      subWindows: 3,
      perSubWindow: 15,
    });
    if (!msgs.length) {
      store.recordBatch({
        guildId: guild.id,
        channelId: item.stratumKey,
        channelName: `${item.channelName}（${item.label}）`,
        rangeStart: item.fromMs,
        rangeEnd: item.toMs,
        messageCount: 0,
        status: 'observed_normal',
        summary: '該当期間に十分な未削除公開投稿なし。',
        now,
      });
      strataCompiled++;
      continue;
    }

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
        text: sanitizePublicDocText(m.content, 240),
      };
    });

    try {
      const distilled = await callStructuredAI<HistoryDistillationResult>({
        guildId: guild.id,
        purpose: 'corpus.distill_history',
        thinking: 'disabled',
        instruction: `You are the Historical Corpus Compiler (Copyright Art. 30-4 non-enjoyment statistical/institutional analysis).
Read this stratified public history sample from ONE Discord channel and compile structured institutional knowledge so the governance system understands the WHOLE community's culture, norms, and recurring friction over time.
STRICT RULES:
1. NEVER include usernames, user IDs, personal data, or verbatim prose quotes (>50 chars). Abstract patterns cleanly.
2. ALWAYS capture BOTH:
   - What everyday culture/activities this channel serves and what MUST be protected ("positive_norm" / "self_heal" / protectedActivities), AND
   - Any recurring friction, rule-boundary ambiguity, real harm (spam, scams, doxxing, harassment, off-channel ads, NSFW boundaries, self-harm/safety), or chilling effects ("friction" / "ambiguity" / "harm" / "chilling").
3. Reuse existing topicKeys from DATA.existingIssues whenever a historical pattern belongs to the same ongoing topic!
Return JSON:
{
  "status": "observed_normal|finding|counterexample|insufficient",
  "channelRole": "このチャンネルが果たしている日常の役割 <=150 chars",
  "summary": "この履歴期間から見えた傾向と文化の要約 <=260 chars",
  "scenes": [{
    "kind": "positive_norm|self_heal|friction|ambiguity|harm|chilling|calm",
    "activity": "営み <=100 chars",
    "condition": "状況 <=160 chars",
    "obstruction": "支障や論点（平穏なら'なし'） <=200 chars",
    "consequence": "帰結 <=200 chars",
    "protectedActivities": ["守るべき営み1", "..."],
    "uncertainty": "不確実な点 <=160 chars",
    "indices": [1, 2],
    "issueSuggestion": null OR {
      "topicKey": "ascii-kebab-slug",
      "title": "課題名 <=60 chars",
      "question": "守るべき営みと課題を両立させる問い <=180 chars",
      "hypothesis": "原因仮説 <=200 chars",
      "claimKind": "support|counter|self_heal|chilling|alternative",
      "assertion": "この履歴区間から得られた根拠・反証1文 <=180 chars"
    }
  }]
}`,
        data: {
          channelName: item.channelName,
          periodLabel: item.label,
          activeStatutes: activeStatutes.map((s) => ({ id: s.id, code: s.code, title: s.title })),
          existingIssues: existingIssues.map((i) => ({ topicKey: i.topic_key, title: i.title, status: i.status })),
          messages: anonymized,
        },
        validate: (raw) => validateHistoryDistillation(raw, anonymized.length),
      });

      const batchRow = store.recordBatch({
        guildId: guild.id,
        channelId: item.stratumKey,
        channelName: `${item.channelName}（${item.label}）`,
        rangeStart: msgs[0]!.created_at,
        rangeEnd: msgs.at(-1)!.created_at,
        messageCount: msgs.length,
        status: distilled.status as BatchStatus,
        summary: `【${distilled.channelRole}】${distilled.summary}`,
        now,
      });
      strataCompiled++;

      for (const sc of distilled.scenes) {
        const evIds = sc.indices.map((i) => msgs[i - 1]?.message_id).filter((id): id is string => Boolean(id));
        const sceneRow = store.recordScene({
          guildId: guild.id,
          batchId: batchRow.id,
          channelId: item.channelId,
          kind: sc.kind,
          activity: sc.activity,
          condition: sc.condition,
          obstruction: sc.obstruction,
          consequence: sc.consequence,
          protectedActivities: sc.protectedActivities,
          uncertainty: sc.uncertainty,
          relatedStatuteIds: [],
          evidenceMessageIds: evIds,
          now,
        });
        scenesRecorded++;

        if (sc.issueSuggestion) {
          const sug = sc.issueSuggestion;
          const prev = existingIssues.find((i) => i.topic_key === sug.topicKey);
          const nextStatus: IssueStatus = prev?.status ?? 'emerging';
          const issueRow = store.upsertIssue({
            guildId: guild.id,
            topicKey: sug.topicKey,
            title: prev?.title ?? sug.title,
            question: prev?.question ?? sug.question,
            protectedActivity: sc.protectedActivities[0] ?? prev?.protected_activity ?? sc.activity,
            hypothesis: sug.hypothesis,
            status: nextStatus,
            relatedStatuteIds: prev?.related_statute_ids ?? [],
            nextReviewAt: prev?.next_review_at ?? now + DAY,
            now,
          });
          const claim = store.recordClaim({
            guildId: guild.id,
            issueId: issueRow.id,
            sceneId: sceneRow.id,
            kind: sug.claimKind,
            assertion: sug.assertion,
            independentKey: `${item.stratumKey}:${sug.claimKind}`,
            sourceMessageIds: evIds,
            now,
          });
          if (claim) {
            issuesUpdated++;
            const validClaims = store.listValidClaimsForIssue(guild.id, issueRow.id);
            upsertSanitizedDossier(
              guild.id,
              {
                topicKey: issueRow.topic_key,
                title: issueRow.title,
                status: issueRow.status === 'resolved' ? 'resolved' : issueRow.status === 'dormant' ? 'deferred' : 'open',
                background: `${issueRow.question}（仮説：${issueRow.hypothesis}）`,
                proPoints: validClaims.filter((c) => c.kind === 'support' || c.kind === 'chilling').map((c) => c.assertion).slice(0, 6),
                conPoints: validClaims.filter((c) => c.kind === 'counter' || c.kind === 'self_heal' || c.kind === 'alternative').map((c) => c.assertion).slice(0, 6),
                historyNote: `履歴コーパス（${item.channelName}・${item.label}）から独立根拠を追加`,
                assessment: `守るべき営み：${issueRow.protected_activity || '通常の自由な交流'}`,
              },
              now,
            );
          }
        }
      }
    } catch (error) {
      store.recordBatch({
        guildId: guild.id,
        channelId: item.stratumKey,
        channelName: `${item.channelName}（${item.label}）`,
        rangeStart: item.fromMs,
        rangeEnd: item.toMs,
        messageCount: msgs.length,
        status: 'failed',
        summary: `履歴コンパイル失敗：${error instanceof Error ? error.message.slice(0, 180) : String(error)}`,
        now,
      });
      console.error('[gov3] historical corpus compilation failed for', item.stratumKey, error);
    }
  }

  return {
    strataCompiled,
    scenesRecorded,
    issuesUpdated,
    remainingStrata: Math.max(0, pendingPlan.length - strataCompiled),
  };
}

/**
 * Living Community Whitepaper Synthesizer (Public Archive Atlas + L1 Scenes + L2 Issues + L3 Statutes/Cases -> gov3_charter).
 * Replaces the generic stub with a real, continuously updated community whitepaper grounded in server history,
 * published automatically to https://sakana.takos.jp/whitepaper and read by the autonomous legislator.
 */
export async function synthesizeLivingWhitepaper(
  guild: Guild,
  cfg: GuildConfig,
  now = Date.now(),
  options: { force?: boolean } = {},
): Promise<{ updated: boolean; version: number; length: number }> {
  const current = ensureDefaultCharter(guild.id, now);
  if (cfg.status !== 'active' && !options.force) {
    return { updated: false, version: current.version, length: current.body.length };
  }

  const recentScenes = store.listActiveScenes(guild.id, { limit: 40 });
  const recentBatches = store.listRecentBatches(guild.id, 30);
  const issues = store.listIssues(guild.id, 25);
  const isStub = current.body.length < 750 || !current.body.includes('## 1. コミュニティの全体像');
  const hasNewObservations = recentScenes.some((s) => s.created_at > current.updated_at) ||
    recentBatches.some((b) => b.status !== 'failed' && b.created_at > current.updated_at);
  const duePeriodic = now - current.updated_at >= WHITEPAPER_REFRESH_INTERVAL_MS && hasNewObservations;

  if (!options.force && !isStub && !duePeriodic) {
    return { updated: false, version: current.version, length: current.body.length };
  }
  if (!options.force && recentScenes.length === 0 && recentBatches.length === 0) {
    return { updated: false, version: current.version, length: current.body.length };
  }

  const publicChannels = await collectPublicChannelMap(guild, cfg).catch(() => new Map<string, string>());
  const atlas = buildPublicArchiveAtlas({ guildId: guild.id, allowedPublicChannels: publicChannels, now });
  const constitution = store.getActiveConstitution(guild.id);
  const activeStatutes = store.listStatutes(guild.id, true);
  const dossiers = store.listDossiers(guild.id, { limit: 20 });
  const precedents = store.listPrecedents(guild.id, { limit: 10 });
  const recentBills = store.listBills(guild.id, { limit: 12 });

  const result = await callStructuredAI<{ title: string; body: string }>({
    guildId: guild.id,
    purpose: 'corpus.synthesize_whitepaper',
    thinking: 'enabled',
    maxOutputTokens: 3500,
    instruction: `You are synthesizing the Living Community Whitepaper (コミュニティ運用方針・白書) from real, anonymized public community history so BOTH human members and the autonomous legislator can see the WHOLE community at a glance.
CRITICAL QUALITY & LEGAL RULES:
1. Ground EVERY section in the real data provided (archiveAtlas channel activity, historical/live batch summaries, L1 scenes, L2 issues/claims, active statutes, bills, precedents) — NEVER write vague generic boilerplate!
2. STRICT PRIVACY & COPYRIGHT (APPI + Copyright Art. 30-4): NEVER include usernames, user IDs, personal data, URLs, or verbatim message quotes. Refer only to public channel names (e.g. #雑談, #プログラミング, #リンク共有) and abstracted patterns/statistics.
3. Follow the guild's Constitution (DATA.constitutionSummary) as the supreme normative framework.
4. Write clean, readable Japanese Markdown using EXACTLY these 5 level-2 headings:
   - ## 1. コミュニティの全体像と活動実態
     (Real 30d/90d public scale, major active public channels and what members actually do in each space.)
   - ## 2. 守るべき日常の営みと自律的文化
     (Concrete everyday activities, healthy norms, self-healing interactions observed in history that future rules MUST NOT chill.)
   - ## 3. 履歴横断で見えた継続的摩擦とリスク領域
     (Concrete recurring issues, boundary ambiguities, and real harm patterns synthesized across historical & live batches.)
   - ## 4. 現行規約の評価と法整備の優先指針
     (Honest assessment of active statutes — what works, what lacks effective enforcement or clear boundaries, what gaps remain, and recent legislative progress.)
   - ## 5. 公開記録・プライバシー・上位規範の位置づけ
     (Concise restatement grounded in the Constitution: public-only observation, deletion propagation, anonymized non-enjoyment corpus, private violation review.)
5. Aim for ~1,800–3,500 Japanese characters: thorough, concrete, well-structured bullet points, zero fluff.
Return JSON: {"title":"コミュニティ運用方針・白書","body":"## 1. コミュニティの全体像と活動実態\\n..."}`,
    data: {
      guildName: guild.name ?? '本コミュニティ',
      constitutionSummary: constitution?.content.slice(0, 2200) ?? '',
      archiveAtlas: atlas,
      channelBatchSummaries: recentBatches
        .filter((b) => b.status !== 'failed')
        .slice(0, 24)
        .map((b) => ({
          channelName: b.channel_name,
          messages: b.message_count,
          status: b.status,
          summary: b.summary,
        })),
      scenes: recentScenes.slice(0, 25).map((s) => ({
        kind: s.kind,
        activity: s.activity,
        obstruction: s.obstruction,
        consequence: s.consequence,
        protectedActivities: s.protected_activities,
      })),
      issues: issues.map((i) => ({
        topicKey: i.topic_key,
        title: i.title,
        status: i.status,
        question: i.question,
        protectedActivity: i.protected_activity,
        hypothesis: i.hypothesis,
        claims: store.listValidClaimsForIssue(guild.id, i.id).slice(0, 4).map((c) => `[${c.kind}] ${c.assertion}`),
      })),
      dossiers: dossiers.slice(0, 12).map((d) => ({
        topicKey: d.topic_key,
        title: d.title,
        status: d.status,
        observations: d.observation_count,
        assessment: d.assessment,
      })),
      activeStatutes: activeStatutes.map((s) => ({
        id: s.id,
        code: s.code,
        title: s.title,
        summary: s.summary,
        sanctions: s.spec.offense?.sanctions.map((o) => o.kind) ?? [],
        emergencyDelete: Boolean(s.spec.offense?.emergencyDelete),
      })),
      recentBills: recentBills.map((b) => ({
        id: b.id,
        kind: b.kind,
        status: b.status,
        title: b.title,
      })),
      precedents: precedents.map((p) => ({
        title: p.title,
        outcome: p.outcome,
        takeaway: p.takeaway,
      })),
    },
    validate: (raw) => {
      if (!isRecord(raw)) throw new Error('whitepaper must be an object');
      const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 100) : 'コミュニティ運用方針・白書';
      const body = typeof raw.body === 'string' ? raw.body.trim() : '';
      if (body.length < 300 || !body.includes('## 1.')) {
        throw new Error('whitepaper body must be structured markdown with ## headings (>=300 chars)');
      }
      return { title, body };
    },
  });

  const saved = saveSynthesizedCharter(guild.id, result.title, result.body, now);
  store.audit(guild.id, 'ai', 'corpus.whitepaper_synthesized', 'charter', saved.version, {
    length: saved.body.length,
    issuesCount: issues.length,
    scenesCount: recentScenes.length,
    atlas30dMsgs: atlas?.windowDays30.messages ?? 0,
    atlas90dMsgs: atlas?.windowDays90.messages ?? 0,
  }, now);
  await syncLawSiteForGuild(guild.id).catch(() => {});
  return { updated: true, version: saved.version, length: saved.body.length };
}
