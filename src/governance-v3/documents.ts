import Database from 'better-sqlite3';
import { store } from './schema.js';
import {
  DAY,
  type BillRecord,
  type CaseRecord,
  type CharterRecord,
  type DossierRecord,
  type DossierStatus,
  type PrecedentRecord,
  type StatuteRecord,
} from './types.js';

/**
 * Mandatory legal priority & non-legal-advice disclaimer (弁護士法72条・プロバイダ責任制限法・APPI対策).
 * Always preserved in the Living Charter and on every page of sakana.takos.jp.
 */
export const LEGAL_DISCLAIMER_JA =
  '本システムの規約・文書・審査記録はコミュニティ自主規約の運用支援を目的とした参考記録であり、法的助言・法律事務・公的な司法判断を行うものではありません。現実の日本法・Discord利用規約・サーバー運営者の法的対応義務が常に最優先されます。';

const DEFAULT_CHARTER_TITLE = 'コミュニティ運用方針・白書';

const DEFAULT_CHARTER_SECTIONS = [
  '## 1. 共同体の基本方針と守るべき営み',
  '・構成員が安心して雑談、相談、技術・創作の共有、建設的な批評や遊びを続けられる余地を守ることを最優先とします。',
  '・上位規範（憲法・基本法）に定める外部法およびプラットフォーム規約の優先原則に従い、自主規約は共同体の摩擦を減らすために必要な最小限にとどめます。',
  '',
  '## 2. 公開記録の整理とプライバシー原則',
  '・観測対象は公開チャンネルおよび公開スレッドの発言のみとし、非公開チャンネル・DM・個別の弁明内容は参照しません。',
  '・削除されたメッセージは依存する事例記録から連動して無効化します。',
  '・公開資料には個人名・ユーザーID・連絡先・発言原文の転載を含めず、抽象化した論点と適用基準のみを掲載します。',
  '',
  '## 3. 実効的かつ公正なモデレーション原則',
  '・違反疑いは前後文脈と関連履歴を調査したうえで非公開で当事者へ通知し、非公開の弁明と再審査の機会を保障します。',
  '・明白な被害や反復違反には、該当投稿の削除・緊急保全・タイムアウト・機能制限等を被害と累犯に応じて実効的に適用します。',
].join('\n');

const MAX_CHARTER_BODY_LEN = 8000;
const MAX_DOSSIER_BG_LEN = 360;
const MAX_DOSSIER_POINT_LEN = 140;
const MAX_DOSSIER_ASSESSMENT_LEN = 260;

/**
 * Deterministic Legal & Privacy Sanitizer (APPI PII scrubber + Copyright Art. 30-4 verbatim-quote guard).
 * Strips mentions, raw Discord snowflakes, handles, emails, phone numbers, URLs, and long verbatim quotes
 * before storing or publishing ANY governance reference document.
 */
export function sanitizePublicDocText(text: string, maxLen = 600): string {
  const cleaned = String(text ?? '')
    // Control and bidirectional override characters
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ')
    // Discord timestamps
    .replace(/<t:\d+(?::[a-z])?>/gi, '［時刻］')
    // Discord mentions & raw 17-22 digit snowflakes
    .replace(/<[@#][!&]?\d+>|@(?:everyone|here)|(?<!\d)\d{17,22}(?!\d)/gi, '［非表示］')
    // URLs (prevent leaking invite links, tokens, personal pages)
    .replace(/https?:\/\/[^\s<>]+/gi, '［リンク省略］')
    // Email addresses
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '［連絡先省略］')
    // Phone numbers (JP & international formats: 090-1234-5678, 03-1234-5678, +81-90-..., 09012345678)
    .replace(/(?:\+81[-\s]?|0)\d{1,4}[-\s]?\d{1,4}[-\s]?\d{3,4}/g, '［連絡先省略］')
    // Social / Discord @handles (after emails already removed)
    .replace(/(?<![A-Za-z0-9._%+-])@[A-Za-z0-9_.-]{2,32}\b/g, '［アカウント非表示］')
    // Long verbatim quotes (>50 chars inside Japanese or ASCII quotation marks -> copyright Art. 30-4 guard)
    .replace(/「[^」]{51,}」/g, '［長文引用省略］')
    .replace(/『[^』]{51,}』/g, '［長文引用省略］')
    .replace(/"[^"\n]{61,}"/g, '［長文引用省略］')
    // Collapse excess horizontal whitespace while preserving intentional paragraph newlines
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return cleaned.slice(0, maxLen).trim();
}

export function sanitizeTopicKey(raw: string): string {
  const slug = String(raw ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || 'general-topic';
}

// ---- Living Charter (運用方針・白書) ----

export function ensureDefaultCharter(guildId: string, now = Date.now()): CharterRecord {
  const existing = store.getCharter(guildId);
  if (existing) return existing;
  return store.saveCharter(guildId, DEFAULT_CHARTER_TITLE, DEFAULT_CHARTER_SECTIONS, now);
}

export function resetCharterToDefault(guildId: string, now = Date.now()): CharterRecord {
  return store.saveCharter(guildId, DEFAULT_CHARTER_TITLE, DEFAULT_CHARTER_SECTIONS, now);
}

/**
 * Save a full history-compiled Living Whitepaper (gov3_charter) while deterministically
 * scrubbing PII, IDs, handles, URLs, and >50-char verbatim quotes line-by-line.
 */
export function saveSynthesizedCharter(
  guildId: string,
  title: string,
  rawBody: string,
  now = Date.now(),
): CharterRecord {
  const cleanTitle = sanitizePublicDocText(title, 120) || DEFAULT_CHARTER_TITLE;
  const cleanLines = String(rawBody ?? '')
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return '';
      if (/^#{1,3}\s+/.test(trimmed)) {
        const prefix = trimmed.match(/^#{1,3}\s+/)![0];
        const heading = sanitizePublicDocText(trimmed.slice(prefix.length), 120).replace(/\n+/g, ' ');
        return heading ? `${prefix}${heading}` : '';
      }
      return sanitizePublicDocText(trimmed, 420).replace(/\n+/g, ' ');
    });
  const body = cleanLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_CHARTER_BODY_LEN);
  if (body.length < 80) return ensureDefaultCharter(guildId, now);
  return store.saveCharter(guildId, cleanTitle, body, now);
}

/**
 * Append or refresh the concise "現在の運用メモ" section of the Living Charter while guaranteeing
 * that the mandatory legal disclaimer and privacy principles remain permanently intact.
 */
export function updateCharterOperatingNote(guildId: string, note: string, now = Date.now()): CharterRecord {
  const current = ensureDefaultCharter(guildId, now);
  const cleanNote = sanitizePublicDocText(note, 260).replace(/\n+/g, ' ');
  if (!cleanNote || cleanNote.length < 8) return current;

  const marker = '## 4. 現在の運用上の留意点';
  const baseIdx = current.body.indexOf(marker);
  const baseBody = (baseIdx >= 0 ? current.body.slice(0, baseIdx) : current.body).trim();
  const existingNotes =
    baseIdx >= 0
      ? current.body
          .slice(baseIdx + marker.length)
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l.startsWith('・'))
      : [];

  const bullet = `・${cleanNote}`;
  if (existingNotes.includes(bullet)) return current;
  const nextNotes = [...existingNotes, bullet].slice(-6);
  const nextBody = `${baseBody}\n\n${marker}\n${nextNotes.join('\n')}`.slice(0, MAX_CHARTER_BODY_LEN);
  return store.saveCharter(guildId, current.title, nextBody, now);
}

// ---- Structured Topic Dossiers (論点台帳) ----

function mergeUniquePoints(existing: readonly string[], incoming: readonly string[], maxItems = 6): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...existing, ...incoming]) {
    const clean = sanitizePublicDocText(raw, MAX_DOSSIER_POINT_LEN).replace(/\n+/g, ' ');
    if (!clean || clean.length < 4) continue;
    const key = clean.normalize('NFKC').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out.slice(-maxItems);
}

export interface DossierUpdateInput {
  topicKey: string;
  title: string;
  status?: DossierStatus;
  background?: string;
  proPoints?: string[];
  conPoints?: string[];
  historyNote?: string | null;
  assessment?: string;
}

export function upsertSanitizedDossier(
  guildId: string,
  input: DossierUpdateInput,
  now = Date.now(),
): DossierRecord | null {
  const topicKey = sanitizeTopicKey(input.topicKey);
  const existing = store.getDossier(guildId, topicKey);
  const title = sanitizePublicDocText(input.title || existing?.title || '', 70).replace(/\n+/g, ' ');
  if (!title) return existing;

  const status: DossierStatus =
    input.status && ['open', 'resolved', 'deferred'].includes(input.status)
      ? input.status
      : existing?.status ?? 'open';
  const background =
    sanitizePublicDocText(input.background || existing?.background || '', MAX_DOSSIER_BG_LEN).replace(/\n+/g, ' ') ||
    title;
  const proPoints = mergeUniquePoints(existing?.pro_points ?? [], input.proPoints ?? [], 6);
  const conPoints = mergeUniquePoints(existing?.con_points ?? [], input.conPoints ?? [], 6);
  const assessment = sanitizePublicDocText(input.assessment || existing?.assessment || '', MAX_DOSSIER_ASSESSMENT_LEN).replace(
    /\n+/g,
    ' ',
  );

  const history = [...(existing?.history ?? [])];
  if (input.historyNote) {
    const cleanHist = sanitizePublicDocText(input.historyNote, 180).replace(/\n+/g, ' ');
    if (cleanHist && history.at(-1)?.note !== cleanHist) {
      history.push({ at: now, note: cleanHist });
    }
  }

  return store.upsertDossier({
    guildId,
    topicKey,
    title,
    status,
    background,
    proPoints,
    conPoints,
    history: history.slice(-10),
    assessment,
    now,
  });
}

/**
 * Deterministically record a finalized bill outcome (enacted / vetoed / withdrawn) in the Topic Dossier
 * at $0 AI cost so future legislative cycles retain full institutional memory and never repeat rejected drafts.
 */
export function recordBillOutcomeInDossiers(
  guildId: string,
  bill: BillRecord,
  outcomeNote: string,
  now = Date.now(),
): DossierRecord | null {
  const topicKey = sanitizeTopicKey(bill.spec?.code ?? `bill-${bill.id}`);
  const status: DossierStatus =
    bill.status === 'enacted' ? 'resolved' : bill.status === 'vetoed' ? 'deferred' : 'open';
  const existing = store.getDossier(guildId, topicKey);
  const conPoints =
    bill.status === 'vetoed'
      ? ['オブザーバー投票で拒否権が行使されたため、対象範囲や必要性の再検討が必要。']
      : [];
  const proPoints =
    bill.status === 'enacted' ? [`議案 #${bill.id} として合意・成立（${bill.summary}）。`] : [];
  return upsertSanitizedDossier(
    guildId,
    {
      topicKey,
      title: existing?.title ?? bill.title,
      status,
      background: existing?.background ?? bill.rationale ?? bill.summary,
      proPoints,
      conPoints,
      historyNote: outcomeNote,
      assessment:
        bill.status === 'vetoed'
          ? '同内容での再提案は避け、懸念点やより適切な範囲・運用方針を整理したうえで必要性を再評価する。'
          : bill.status === 'enacted'
            ? '現行規約として施行済み。運用状況と副作用を事後点検で監視する。'
            : existing?.assessment ?? '継続検討中の論点。',
    },
    now,
  );
}

// ---- Anonymized Precedents / Boundary Criteria (適用基準集) ----

/**
 * Deterministically distill an anonymized interpretation/boundary guide from a finalized review ($0 AI cost).
 * Contains ZERO user IDs, ZERO usernames, and ZERO private defense quotes!
 */
export function recordPrecedentFromCase(
  c: CaseRecord,
  statute: StatuteRecord | null,
  now = Date.now(),
): PrecedentRecord | null {
  if (!['finalized', 'acquitted'].includes(c.status)) return null;
  const isConstitutional = c.kind === 'constitutional';
  const outcome = isConstitutional
    ? statute?.status === 'unconstitutional'
      ? '規約無効（適合性審査）'
      : '規約有効（適合性審査）'
    : c.status === 'acquitted'
      ? '規約違反なし（該当なし）'
      : '規約違反あり（措置確定）';

  const latestStage = c.verdicts.at(-1)?.stage;
  const stageVerdicts = latestStage ? c.verdicts.filter((v) => v.stage === latestStage) : c.verdicts;
  const topReasons = stageVerdicts
    .map((v) => sanitizePublicDocText(v.reasons[0] ?? '', 140))
    .filter(Boolean)
    .slice(0, 2);

  const offense = statute?.spec.offense ?? null;
  const violationPattern = isConstitutional
    ? sanitizePublicDocText(`対象規約「${statute?.title ?? '不明'}」の適合性審査：${c.summary}`, 240)
    : sanitizePublicDocText(
        offense ? `${offense.title}（${offense.elements.slice(0, 2).join('／')}）` : c.summary,
        240,
      );
  const protectedBoundary = isConstitutional
    ? sanitizePublicDocText(topReasons.join('／') || '憲法上の一般性・明確性・比例原則に照らして判断。', 240)
    : sanitizePublicDocText(
        offense?.exceptions.slice(0, 2).join('／') || '通常の議論・冗談・引用・相談は保護対象。',
        240,
      );
  const takeaway = sanitizePublicDocText(
    topReasons.join('／') || (c.status === 'acquitted' ? '要件不充足または保護例外に該当するため措置対象外。' : '客観要件と保護例外を照合のうえ必要最小限の措置を適用。'),
    260,
  );
  const title = sanitizePublicDocText(
    isConstitutional
      ? `適合性審査：${statute?.title ?? `規約 #${c.statute_id ?? c.id}`}`
      : `${statute?.title ?? '規約審査'} — ${outcome}`,
    80,
  );

  return store.upsertPrecedent({
    guildId: c.guild_id,
    statuteId: c.statute_id,
    caseId: c.id,
    title,
    outcome,
    violationPattern,
    protectedBoundary,
    takeaway,
    now,
  });
}

// ---- Lawful Read-Only Public Archive Reader (Recency-Bias Fix + Art. 30-4 Analysis Input) ----

let archiveDbHandle: Database.Database | null | undefined;
let archiveDbPathOverride: string | null | undefined;

export function setArchiveDbPathForTests(path: string | null): void {
  if (archiveDbHandle) {
    try {
      archiveDbHandle.close();
    } catch {
      // ignore
    }
  }
  archiveDbHandle = undefined;
  archiveDbPathOverride = path;
}

function getReadOnlyArchiveDb(): Database.Database | null {
  if (archiveDbPathOverride === null) return null;
  if (archiveDbHandle !== undefined) return archiveDbHandle;
  const path = archiveDbPathOverride ?? process.env.ARCHIVE_DB_PATH ?? 'archive.sqlite';
  try {
    const conn = new Database(path, { readonly: true, fileMustExist: true, timeout: 5000 });
    // Confirm the messages table actually exists before caching
    const tbl = conn.prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='messages'").get();
    if (!tbl) {
      conn.close();
      archiveDbHandle = null;
      return null;
    }
    archiveDbHandle = conn;
    return conn;
  } catch {
    archiveDbHandle = null;
    return null;
  }
}

export interface PublicThreadContext {
  channelId: string;
  channelName: string;
  starter: { text: string; createdAt: number } | null;
  preceding: Array<{ speaker: string; text: string; createdAt: number }>;
}

/**
 * Fetch thread starter + up to 4 preceding public messages for each channel/thread in a patrol batch.
 * Strictly enforces:
 *   1. Read-only archive access ($0 Discord API cost)
 *   2. Public-channel-only privacy wall (channelId MUST be in live allowedPublicChannelIds)
 *   3. Deleted-message exclusion (deleted = 0)
 *   4. Speaker anonymization (C1, C2...) + PII scrubbing
 */
export function fetchPublicThreadContext(input: {
  guildId: string;
  channels: Array<{ channelId: string; channelName: string; beforeCreatedAt: number; isThread: boolean }>;
  allowedPublicChannelIds: ReadonlySet<string>;
}): PublicThreadContext[] {
  const adb = getReadOnlyArchiveDb();
  if (!adb || !input.channels.length) return [];

  const results: PublicThreadContext[] = [];
  const speakerMap = new Map<string, string>();
  const tagOf = (uid: string) => {
    let t = speakerMap.get(uid);
    if (!t) {
      t = `C${speakerMap.size + 1}`;
      speakerMap.set(uid, t);
    }
    return t;
  };

  const starterStmt = adb.prepare<
    [string, string],
    { message_id: string; author_id: string; content: string; created_at: number }
  >(`
    SELECT message_id, author_id, content, created_at
    FROM messages
    WHERE guild_id=? AND channel_id=? AND deleted=0 AND content<>''
    ORDER BY created_at ASC, message_id ASC
    LIMIT 1
  `);

  const precedingStmt = adb.prepare<
    [string, string, number, number],
    { message_id: string; author_id: string; content: string; created_at: number }
  >(`
    SELECT message_id, author_id, content, created_at
    FROM messages
    WHERE guild_id=? AND channel_id=? AND deleted=0 AND is_bot=0 AND content<>'' AND created_at<?
    ORDER BY created_at DESC, message_id DESC
    LIMIT ?
  `);

  for (const ch of input.channels.slice(0, 8)) {
    // Hard privacy wall: NEVER query any channel not verified as currently public
    if (!input.allowedPublicChannelIds.has(ch.channelId)) continue;
    try {
      let starter: PublicThreadContext['starter'] = null;
      let starterMsgId: string | null = null;
      if (ch.isThread) {
        const s = starterStmt.get(input.guildId, ch.channelId);
        if (s && s.created_at < ch.beforeCreatedAt) {
          const clean = sanitizePublicDocText(s.content, 360);
          if (clean) {
            starter = { text: clean, createdAt: s.created_at };
            starterMsgId = s.message_id;
          }
        }
      }
      const prevRows = precedingStmt
        .all(input.guildId, ch.channelId, ch.beforeCreatedAt, 4)
        .filter((r) => r.message_id !== starterMsgId)
        .reverse();
      const preceding = prevRows
        .map((r) => ({
          speaker: tagOf(r.author_id),
          text: sanitizePublicDocText(r.content, 220),
          createdAt: r.created_at,
        }))
        .filter((r) => r.text.length > 0);

      if (starter || preceding.length > 0) {
        results.push({
          channelId: ch.channelId,
          channelName: ch.channelName,
          starter,
          preceding,
        });
      }
    } catch {
      // Never block patrol on optional archive enrichment
    }
  }
  return results;
}

export function fetchUserRecentPublicArchivePosts(input: {
  guildId: string;
  userId: string;
  allowedPublicChannels: ReadonlyMap<string, string>;
  sinceMs: number;
  limit?: number;
}): Array<{ messageId: string; channelId: string; channelName: string; at: number; text: string }> {
  const adb = getReadOnlyArchiveDb();
  if (!adb || input.allowedPublicChannels.size === 0) return [];
  const allowedIds = [...input.allowedPublicChannels.keys()].slice(0, 200);
  const limit = Math.max(1, Math.min(30, input.limit ?? 15));
  try {
    const rows = adb
      .prepare<unknown[], { message_id: string; channel_id: string; content: string; created_at: number }>(`
        SELECT message_id, channel_id, content, created_at
        FROM messages
        WHERE guild_id=? AND author_id=? AND deleted=0 AND is_bot=0 AND created_at>=?
          AND channel_id IN (${allowedIds.map(() => '?').join(',')})
        ORDER BY created_at DESC
        LIMIT ?
      `)
      .all(input.guildId, input.userId, input.sinceMs, ...allowedIds, limit);
    return rows.map((r) => ({
      messageId: r.message_id,
      channelId: r.channel_id,
      channelName: input.allowedPublicChannels.get(r.channel_id) ?? r.channel_id,
      at: r.created_at,
      text: r.content.slice(0, 260),
    }));
  } catch {
    return [];
  }
}

export function readChannelArchiveMessagesSince(input: {
  guildId: string;
  channelId: string;
  allowedPublicChannelIds: ReadonlySet<string>;
  afterCreatedAt: number;
  upToCreatedAt: number;
  limit?: number;
}): Array<{ message_id: string; user_id: string; content: string; created_at: number }> {
  const adb = getReadOnlyArchiveDb();
  if (!adb || !input.allowedPublicChannelIds.has(input.channelId)) return [];
  const limit = Math.max(1, Math.min(100, input.limit ?? 60));
  try {
    const rows = adb
      .prepare<[string, string, number, number, number], { message_id: string; author_id: string; content: string; created_at: number }>(`
        SELECT message_id, author_id, content, created_at
        FROM messages
        WHERE guild_id=? AND channel_id=? AND deleted=0 AND is_bot=0 AND content<>''
          AND created_at>? AND created_at<=?
        ORDER BY created_at ASC, message_id ASC
        LIMIT ?
      `)
      .all(input.guildId, input.channelId, input.afterCreatedAt, input.upToCreatedAt, limit);
    return rows.map((r) => ({
      message_id: r.message_id,
      user_id: r.author_id,
      content: r.content.slice(0, 1200),
      created_at: r.created_at,
    }));
  } catch {
    return [];
  }
}

export interface ArchiveTopicDigest {
  keywords: string[];
  windowDays: number;
  matchedMessages: number;
  distinctSpeakers: number;
  distinctChannels: number;
  excerpts: Array<{ speaker: string; channelName: string; text: string }>;
}

const STOP_KEYWORDS = new Set([
  '法律',
  '規約',
  '現行規約',
  '対象規約',
  '自主規約',
  'ルール',
  '議論',
  '提案',
  '相談',
  '確認',
  '対応',
  '問題',
  '運用',
  '点検',
  '改善',
  '改善点',
  '禁止',
  '制限',
  'サーバー',
  'チャンネル',
  'メンバー',
  'フィードバック',
  '確定審査',
  '審査案件',
  '保護例外',
  '現状維持',
  '条文',
  '過不足',
  '曖昧',
  '独立発言者',
  '定着',
  '新規',
  '施行',
  '経過',
  '整理',
  '文脈',
  '方針',
  '違反',
  '措置',
  '審査',
  '案件',
  '理由',
  '確認',
  '必要',
]);

function extractSearchKeywords(texts: readonly string[]): string[] {
  const counts = new Map<string, number>();
  const add = (tok: string, weight = 1) => {
    if (!tok || tok.length < 2 || STOP_KEYWORDS.has(tok) || /^\d+$/.test(tok)) return;
    counts.set(tok, (counts.get(tok) ?? 0) + weight);
  };
  for (let idx = 0; idx < texts.length; idx++) {
    const raw = texts[idx];
    const recencyWeight = Math.max(0.5, 1.5 - idx * 0.15);
    const clean = sanitizePublicDocText(String(raw ?? '').replace(/\[独立発言者:[^\]]*\]/g, ' '), 400);
    // Extract meaningful Japanese kanji/katakana runs (2-8 chars) or ASCII words (3-16 chars)
    const tokens = clean.match(/[一-龯々]{2,8}|[ァ-ヴー]{3,10}|[A-Za-z0-9_-]{3,16}/g) ?? [];
    for (const tok of tokens) {
      add(tok, recencyWeight);
      // Also index 2-char prefix of longer kanji compounds (e.g. 現実法違反 -> 現実, 個人情報保護 -> 個人)
      if (/^[一-龯々]{4,8}$/.test(tok)) {
        add(tok.slice(0, 2), recencyWeight * 0.75);
        add(tok.slice(0, 3), recencyWeight * 0.75);
      }
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .map(([k]) => k)
    .slice(0, 12);
}

/**
 * Ephemeral Copyright Art. 30-4 non-enjoyment analytical digest over the past 30 days of PUBLIC channels.
 * Strictly read-only, deleted=0, is_bot=0, public-channel-only, anonymized speakers, NEVER republished verbatim.
 */
export function searchPublicArchiveDigest(input: {
  guildId: string;
  signalTexts: readonly string[];
  allowedPublicChannels: ReadonlyMap<string, string>;
  windowDays?: number;
  now?: number;
}): ArchiveTopicDigest | null {
  const adb = getReadOnlyArchiveDb();
  if (!adb || input.allowedPublicChannels.size === 0) return null;
  const keywords = extractSearchKeywords(input.signalTexts);
  if (!keywords.length) return null;

  const windowDays = input.windowDays ?? 30;
  const sinceMs = (input.now ?? Date.now()) - windowDays * DAY;
  const allowedIds = [...input.allowedPublicChannels.keys()].slice(0, 200);
  const likeClauses = keywords.map(() => 'content LIKE ?').join(' OR ');
  const likeParams = keywords.map((k) => `%${k}%`);

  try {
    const rows = adb
      .prepare<unknown[], { channel_id: string; author_id: string; content: string; created_at: number }>(`
        SELECT channel_id, author_id, content, created_at
        FROM messages
        WHERE guild_id=? AND deleted=0 AND is_bot=0 AND created_at>=?
          AND channel_id IN (${allowedIds.map(() => '?').join(',')})
          AND (${likeClauses})
        ORDER BY created_at DESC
        LIMIT 80
      `)
      .all(input.guildId, sinceMs, ...allowedIds, ...likeParams);

    if (!rows.length) return null;
    const speakerTags = new Map<string, string>();
    const channelSet = new Set<string>();
    const perSpeakerUsed = new Map<string, number>();
    const excerpts: ArchiveTopicDigest['excerpts'] = [];

    for (const r of rows) {
      channelSet.add(r.channel_id);
      let tag = speakerTags.get(r.author_id);
      if (!tag) {
        tag = `S${speakerTags.size + 1}`;
        speakerTags.set(r.author_id, tag);
      }
      // 1-person-fair-representation: cap excerpts per unique speaker at 2
      const used = perSpeakerUsed.get(r.author_id) ?? 0;
      if (used < 2 && excerpts.length < 10) {
        const clean = sanitizePublicDocText(r.content, 130).replace(/\n+/g, ' ');
        if (clean.length >= 10) {
          excerpts.push({
            speaker: tag,
            channelName: input.allowedPublicChannels.get(r.channel_id) ?? '公開チャンネル',
            text: clean,
          });
          perSpeakerUsed.set(r.author_id, used + 1);
        }
      }
    }

    return {
      keywords,
      windowDays,
      matchedMessages: rows.length,
      distinctSpeakers: speakerTags.size,
      distinctChannels: channelSet.size,
      excerpts,
    };
  } catch {
    return null;
  }
}

export function summarizePublicChannelActivity(input: {
  guildId: string;
  allowedPublicChannels: ReadonlyMap<string, string>;
  windowDays?: number;
  now?: number;
}): Array<{ channelId: string; channelName: string; messages: number; distinctSpeakers: number }> {
  const adb = getReadOnlyArchiveDb();
  if (!adb || input.allowedPublicChannels.size === 0) return [];
  const windowDays = Math.max(1, Math.min(30, input.windowDays ?? 7));
  const sinceMs = (input.now ?? Date.now()) - windowDays * DAY;
  const allowedIds = [...input.allowedPublicChannels.keys()].slice(0, 200);
  try {
    const rows = adb
      .prepare<unknown[], { channel_id: string; msg_count: number; speaker_count: number }>(`
        SELECT channel_id, COUNT(*) AS msg_count, COUNT(DISTINCT author_id) AS speaker_count
        FROM messages
        WHERE guild_id=? AND deleted=0 AND is_bot=0 AND created_at>=?
          AND channel_id IN (${allowedIds.map(() => '?').join(',')})
        GROUP BY channel_id
        ORDER BY msg_count DESC
        LIMIT 25
      `)
      .all(input.guildId, sinceMs, ...allowedIds);
    return rows.map((r) => ({
      channelId: r.channel_id,
      channelName: input.allowedPublicChannels.get(r.channel_id) ?? r.channel_id,
      messages: Number(r.msg_count),
      distinctSpeakers: Number(r.speaker_count),
    }));
  } catch {
    return [];
  }
}

export interface PublicArchiveAtlas {
  windowDays30: { messages: number; distinctSpeakers: number; activeChannels: number };
  windowDays90: { messages: number; distinctSpeakers: number; activeChannels: number };
  topChannels: Array<{
    channelId: string;
    channelName: string;
    messages30d: number;
    messages90d: number;
    speakers90d: number;
  }>;
}

/**
 * Deterministic ($0 AI cost) public-channel-only server atlas using indexed (guild_id, created_at).
 * Strictly filters deleted=0, is_bot=0, and verified live public channels.
 */
export function buildPublicArchiveAtlas(input: {
  guildId: string;
  allowedPublicChannels: ReadonlyMap<string, string>;
  now?: number;
}): PublicArchiveAtlas | null {
  const adb = getReadOnlyArchiveDb();
  if (!adb || input.allowedPublicChannels.size === 0) return null;
  const now = input.now ?? Date.now();
  const since30 = now - 30 * DAY;
  const since90 = now - 90 * DAY;
  const allowedSet = new Set(input.allowedPublicChannels.keys());
  try {
    // Fast indexed scan over last 90d on idx_msg_guild_time(guild_id, created_at)
    const chRows90 = adb
      .prepare<[string, number], { channel_id: string; msg_count: number; speaker_count: number }>(`
        SELECT channel_id, COUNT(*) AS msg_count, COUNT(DISTINCT author_id) AS speaker_count
        FROM messages
        WHERE guild_id=? AND created_at>=? AND deleted=0 AND is_bot=0
        GROUP BY channel_id
      `)
      .all(input.guildId, since90)
      .filter((r) => allowedSet.has(r.channel_id));

    const chRows30Map = new Map<string, { messages: number; speakers: number }>();
    const chRows30 = adb
      .prepare<[string, number], { channel_id: string; msg_count: number; speaker_count: number }>(`
        SELECT channel_id, COUNT(*) AS msg_count, COUNT(DISTINCT author_id) AS speaker_count
        FROM messages
        WHERE guild_id=? AND created_at>=? AND deleted=0 AND is_bot=0
        GROUP BY channel_id
      `)
      .all(input.guildId, since30)
      .filter((r) => allowedSet.has(r.channel_id));
    for (const r of chRows30) {
      chRows30Map.set(r.channel_id, { messages: Number(r.msg_count), speakers: Number(r.speaker_count) });
    }

    const total30 = chRows30.reduce((acc, r) => acc + Number(r.msg_count), 0);
    const total90 = chRows90.reduce((acc, r) => acc + Number(r.msg_count), 0);
    const allowedIds = [...allowedSet].slice(0, 200);
    const distinct30 = allowedIds.length
      ? (adb
          .prepare<unknown[], { n: number }>(`
            SELECT COUNT(DISTINCT author_id) AS n FROM messages
            WHERE guild_id=? AND created_at>=? AND deleted=0 AND is_bot=0
              AND channel_id IN (${allowedIds.map(() => '?').join(',')})
          `)
          .get(input.guildId, since30, ...allowedIds)?.n ?? 0)
      : 0;
    const distinct90 = allowedIds.length
      ? (adb
          .prepare<unknown[], { n: number }>(`
            SELECT COUNT(DISTINCT author_id) AS n FROM messages
            WHERE guild_id=? AND created_at>=? AND deleted=0 AND is_bot=0
              AND channel_id IN (${allowedIds.map(() => '?').join(',')})
          `)
          .get(input.guildId, since90, ...allowedIds)?.n ?? 0)
      : 0;

    const topChannels = chRows90
      .map((r) => ({
        channelId: r.channel_id,
        channelName: input.allowedPublicChannels.get(r.channel_id) ?? r.channel_id,
        messages30d: chRows30Map.get(r.channel_id)?.messages ?? 0,
        messages90d: Number(r.msg_count),
        speakers90d: Number(r.speaker_count),
      }))
      .sort((a, b) => b.messages90d - a.messages90d)
      .slice(0, 15);

    return {
      windowDays30: { messages: total30, distinctSpeakers: Number(distinct30), activeChannels: chRows30.length },
      windowDays90: { messages: total90, distinctSpeakers: Number(distinct90), activeChannels: chRows90.length },
      topChannels,
    };
  } catch {
    return null;
  }
}

/**
 * Sample representative, evenly-spaced, anonymized public messages from a single public channel
 * across [fromMs, toMs] using idx_msg_channel_time(channel_id, created_at).
 */
export function sampleChannelHistoricalWindow(input: {
  guildId: string;
  channelId: string;
  allowedPublicChannelIds: ReadonlySet<string>;
  fromMs: number;
  toMs: number;
  subWindows?: number;
  perSubWindow?: number;
}): Array<{ message_id: string; user_id: string; content: string; created_at: number }> {
  const adb = getReadOnlyArchiveDb();
  if (!adb || !input.allowedPublicChannelIds.has(input.channelId)) return [];
  const subWindows = Math.max(1, Math.min(5, input.subWindows ?? 3));
  const perSub = Math.max(5, Math.min(20, input.perSubWindow ?? 15));
  const span = Math.max(1, input.toMs - input.fromMs);
  const step = span / subWindows;
  const byId = new Map<string, { message_id: string; user_id: string; content: string; created_at: number }>();
  try {
    const stmt = adb.prepare<
      [string, string, number, number, number],
      { message_id: string; author_id: string; content: string; created_at: number }
    >(`
      SELECT message_id, author_id, content, created_at
      FROM messages
      WHERE channel_id=? AND guild_id=? AND created_at>=? AND created_at<?
        AND deleted=0 AND is_bot=0 AND length(content)>=12
      ORDER BY created_at DESC
      LIMIT ?
    `);
    for (let i = 0; i < subWindows; i++) {
      const start = Math.floor(input.fromMs + i * step);
      const end = Math.floor(i === subWindows - 1 ? input.toMs : input.fromMs + (i + 1) * step);
      const rows = stmt.all(input.channelId, input.guildId, start, end, perSub).reverse();
      for (const r of rows) {
        byId.set(r.message_id, {
          message_id: r.message_id,
          user_id: r.author_id,
          content: r.content.slice(0, 600),
          created_at: r.created_at,
        });
      }
    }
    return [...byId.values()].sort((a, b) => a.created_at - b.created_at);
  } catch {
    return [];
  }
}

// ---- Holistic Governance Context Bundle (passed to Legislature & Judiciary) ----

export interface HolisticGovernanceContext {
  charter: { version: number; title: string; body: string };
  dossiers: Array<{
    topicKey: string;
    title: string;
    status: DossierStatus;
    background: string;
    proPoints: string[];
    conPoints: string[];
    recentHistory: string[];
    assessment: string;
    observations: number;
  }>;
  issues: Array<{
    id: number;
    topicKey: string;
    title: string;
    question: string;
    protectedActivity: string;
    hypothesis: string;
    status: string;
    supportClaims: string[];
    counterClaims: string[];
  }>;
  recentScenes: Array<{
    kind: string;
    activity: string;
    obstruction: string;
    consequence: string;
  }>;
  evaluations: Array<{
    statuteId: number;
    objective: string;
    status: string;
    lastReport: string;
  }>;
  precedents: Array<{
    id: number;
    statuteId: number | null;
    title: string;
    outcome: string;
    violationPattern: string;
    protectedBoundary: string;
    takeaway: string;
  }>;
  recentBillOutcomes: Array<{
    id: number;
    title: string;
    status: string;
    summary: string;
    approvals: number;
    vetoes: number;
  }>;
}

export function buildHolisticGovernanceContext(guildId: string, now = Date.now()): HolisticGovernanceContext {
  const charter = ensureDefaultCharter(guildId, now);
  const dossiers = store.listDossiers(guildId, { limit: 12 });
  const issues = store.listIssues(guildId, 12);
  const scenes = store.listActiveScenes(guildId, { limit: 15, sinceMs: now - 14 * DAY });
  const evaluations = store.listEvaluations(guildId, { limit: 12 });
  const precedents = store.listPrecedents(guildId, { limit: 10 });
  const closedBills = store
    .listBills(guildId, { limit: 20 })
    .filter((b) => b.status === 'enacted' || b.status === 'vetoed' || b.status === 'rejected')
    .slice(0, 8);

  return {
    charter: { version: charter.version, title: charter.title, body: charter.body },
    dossiers: dossiers.map((d) => ({
      topicKey: d.topic_key,
      title: d.title,
      status: d.status,
      background: d.background,
      proPoints: d.pro_points,
      conPoints: d.con_points,
      recentHistory: d.history.slice(-4).map((h) => h.note),
      assessment: d.assessment,
      observations: d.observation_count,
    })),
    issues: issues.map((iss) => {
      const claims = store.listValidClaimsForIssue(guildId, iss.id);
      return {
        id: iss.id,
        topicKey: iss.topic_key,
        title: iss.title,
        question: iss.question,
        protectedActivity: iss.protected_activity,
        hypothesis: iss.hypothesis,
        status: iss.status,
        supportClaims: claims.filter((c) => c.kind === 'support' || c.kind === 'chilling').map((c) => c.assertion).slice(0, 4),
        counterClaims: claims.filter((c) => c.kind === 'counter' || c.kind === 'self_heal').map((c) => c.assertion).slice(0, 4),
      };
    }),
    recentScenes: scenes.map((s) => ({
      kind: s.kind,
      activity: s.activity,
      obstruction: s.obstruction,
      consequence: s.consequence,
    })),
    evaluations: evaluations.map((e) => ({
      statuteId: e.statute_id,
      objective: e.objective,
      status: e.status,
      lastReport: e.last_report,
    })),
    precedents: precedents.map((p) => ({
      id: p.id,
      statuteId: p.statute_id,
      title: p.title,
      outcome: p.outcome,
      violationPattern: p.violation_pattern,
      protectedBoundary: p.protected_boundary,
      takeaway: p.takeaway,
    })),
    recentBillOutcomes: closedBills.map((b) => ({
      id: b.id,
      title: b.title,
      status: b.status,
      summary: b.summary,
      approvals: b.votes.filter((v) => v.choice === 'approve').length,
      vetoes: b.votes.filter((v) => v.choice === 'veto').length,
    })),
  };
}
