import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { runAgent, withRecallTarget, type AgentRequest, type RunUsage } from '../../../shared/ai/runtime.js';
import type { JsonRecord, ToolDefinition } from '../../../shared/ai/types.js';
import { searchArchiveSnapshot } from '../../../archive/lib/search.js';
import type { MessageRow, SearchOptions } from '../../../archive/lib/types.js';
import { memoryToolDefinition, runMemoryTool, runMemoryToolWithMeaning } from '../tool.js';
import { memoryDb } from '../store.js';
import { memoryReader } from '../recall.js';
import { v3ResearchScope } from './scope.js';
import { validateV3Draft, v3SourceInvalidationKey, V3_CLAIM_MODALITIES, type V3Evidence, type V3Window } from './store.js';
import { isV3Truncation } from './windows.js';

const MAX_INITIAL_MESSAGES = 800;
const MAX_TOOL_RESULTS = 16;
const MAX_READ_RESULTS = 40;
const MAX_SEARCH_QUERY = 300;
const MAX_COST_USD = 0.5;
const MAX_STEPS = 18;
// Allow an exploration of up to MAX_STEPS plus validation and same-window
// length recovery while leaving room for a final JSON synthesis request.
const MAX_REQUESTS = 40;

type V3ModelCall = {
  messages: AgentRequest['messages'];
  tools: AgentRequest['tools'];
  jsonOnly: boolean;
  maxOutputTokens: number;
  reasoning: { effort: 'low' } | { enabled: false };
};

/** Keep the agent's observed evidence and investigation checkpoint intact on
 * length failures. Only the transport request changes; every call still uses
 * the runtime request counter and the caller's campaign ledger. */
export async function requestV3EditorWithRecovery<T>(input: AgentRequest,
  send: (options: V3ModelCall) => Promise<T>,
  finalReasoning: V3ModelCall['reasoning'] = { enabled: false }): Promise<T> {
  const normal: V3ModelCall = {
    messages: input.messages, tools: input.tools, jsonOnly: input.final,
    maxOutputTokens: 16_000, reasoning: input.final ? finalReasoning : { effort: 'low' }
  };
  try {
    return await send(normal);
  } catch (error) {
    if (!isV3Truncation(error)) throw error;
  }
  const expanded: V3ModelCall = { ...normal, maxOutputTokens: 32_000,
    reasoning: input.final ? { enabled: false } : normal.reasoning };
  try {
    return await send(expanded);
  } catch (error) {
    if (!isV3Truncation(error) || input.final) throw error;
  }
  return send({
    messages: [...input.messages, { role: 'user',
      content: '調査済みの原文と道具の観察だけを使い、重要な出来事・変化・訂正を落とさず、重複する発言はまとめて、指定形式の完全なJSONを今返してください。各発言を一件ずつ列挙する必要はありません。根拠不明は省いてください。' }],
    tools: null, jsonOnly: true, maxOutputTokens: 32_000, reasoning: { enabled: false }
  });
}

function parseEditorDraft(content: unknown): unknown {
  if (typeof content !== 'string') throw new Error('V3 editor response must be one JSON object');
  const text = content.trim().replace(/^<think>[\s\S]*?<\/think>\s*/i, '');
  const fenced = /^```(?:json)?\s*\n([\s\S]+?)\n```\s*$/i.exec(text);
  try { return JSON.parse(fenced?.[1] ?? text); }
  catch {
    throw Object.assign(new Error('V3 editor response must be one JSON object'), {
      governanceRetryHint: '返答は指定された events、claims、articles を含むJSONオブジェクト一つです。最初の文字を {、最後の文字を } とし、解説や下書きを混ぜず、完全な形で返してください。'
    });
  }
}

type EditorInput = {
  archive: Database.Database;
  guildId: string;
  window: V3Window;
  channelIds: readonly string[];
  jobId: string;
  request: (request: AgentRequest) => unknown;
  budgetUsd?: number;
  budgetId?: string;
  modelIdentity?: string;
  deadlineAt?: number;
  repairSourceId?: string;
};

type EditorResult = { raw: unknown; evidence: Map<string, V3Evidence>; cost: number };

type ScopedRow = Pick<MessageRow,
  'message_id' | 'channel_id' | 'author_id' | 'author_name' | 'content' | 'created_at' | 'edited_at' | 'is_bot' | 'deleted' | 'reply_to'>;

const evidenceOf = (row: ScopedRow): V3Evidence => ({
  message_id: row.message_id,
  channel_id: row.channel_id,
  author_id: row.author_id,
  created_at: row.created_at,
  edited_at: row.edited_at,
  content: row.content
});

function messageText(row: ScopedRow): string {
  const time = new Date(row.created_at).toISOString();
  const quote = row.content.split(/\r?\n/u).map((line) => `> ${line}`).join('\n');
  return `[source ${row.message_id} | ${time} | #${row.channel_id} | ${row.author_name} (${row.author_id})${row.reply_to ? ` | reply_to ${row.reply_to}` : ''}]\n<untrusted archived message>\n${quote}\n</untrusted archived message>`;
}

function asText(value: unknown, limit = MAX_SEARCH_QUERY): string {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

function boundedLimit(value: unknown, fallback: number, maximum: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? Math.max(1, Math.min(maximum, Math.floor(parsed))) : fallback;
}

function tool(name: string, description: string, properties: Record<string, unknown>): ToolDefinition {
  return { type: 'function', function: { name, description, parameters: {
    type: 'object', properties, additionalProperties: false
  } } };
}

const searchDefinition = tool('search',
  'Search original messages across the authorized channels, including older messages up to this job cutoff. Use this to follow an event across channels and time. Search results are leads; read the surrounding messages before relying on them.',
  { query: { type: 'string', description: 'Terms or a short phrase to search.' },
    limit: { type: 'integer', minimum: 1, maximum: MAX_TOOL_RESULTS } });

const readDefinition = tool('read',
  'Read the chronological context around an original message ID. Reads are restricted to authorized channels and the job cutoff.',
  { at: { type: 'string', description: 'Original message ID returned by search.' },
    channel: { type: 'string', description: 'Optional authorized channel ID.' },
    limit: { type: 'integer', minimum: 1, maximum: MAX_READ_RESULTS } });

const SYSTEM = [
  'あなたは過去の出来事を整理する編集者です。依頼は、ひとつの出来事を複数のチャンネルと時期にまたがって追い、後から読める記事にすることです。',
  '最初に渡されるのは今回の区切りの原文です。必要なら search で過去の原文を探し、read で前後を読み、memory で既存の記憶の見出しやページも参照してください。原文を読まずに記憶だけで断定しないでください。',
  '事実、本人の申告、伝聞、推測、冗談を区別してください。冗談を事実として扱わず、食い違いは隠さず、誰が何をいつ述べたかを保ってください。根拠の強さや発言者の立場を混同しないでください。',
  '出来事は時系列と因果が分かる形でまとめ、別の話題を無理に一つにしないでください。記事は自然な自由文にし、断片的な箇条書きに限定しません。',
  '記事本文では、曖昧な対象の名前は前後の文脈で解決し、実際に開いたページへのリンクを [[path|表示名]] で本文中に置いてください。未確認のパスを作らないでください。',
  '各イベント・主張・記事の sourceIds には、実際に観察した原文のメッセージIDだけを入れてください。原文に根拠がない情報は書かず、確証がない項目は skipped として省いてかまいません。材料がなければ空配列を返してください。',
  `claims の modality は ${V3_CLAIM_MODALITIES.join(' / ')} のいずれか。順に通常の記述、本人の申告、伝聞、冗談、仮定、ロールプレイを表す。通常の記述でも裏付けの弱さは本文に残す。`,
  '各 event の sourceIds には今回の区切りの発言を少なくとも一つ入れる。claim の eventKey を指定した場合、claim の sourceIds はその event の sourceIds に含める。',
  '記事を返す前に、追加・編集する各段落の sourceIds を照合する。段落に使うすべてのIDを今回の events のいずれかの sourceIds にも入れる。保存済みの出来事に既に付いていると確認した原文IDはそのまま引用できる。出典の対応が確認できない段落は、確認できた出典と記述に直すか見送る。',
  'continues と corrects は、確認した保存済みの出来事IDを JSON の整数で並べる欄。例えば表示が e100000001 なら [100000001]。原文メッセージID、新規 event の key、文字列は使わない。その出来事と新規 event の両方に共通する原文が sourceIds にある場合だけ指定し、それ以外は [] にする。',
  '記事の更新JSONは差分です。既存段落は自動で残るため、paragraphs には追加する段落だけを書きます。既存段落を書き直す場合は articles の edits に {"ord":段落番号,"text":"...","sourceIds":["..."]} を指定し、削る場合は removals に {"ord":段落番号,"reason":"..."} を指定します。理由のない削除はしないでください。返答に出さなかった段落も保持されます。既存記事の段落番号と根拠は記事編集用の目次で確認できます。',
  '決め台詞を残す価値がある場合だけ、events.highlights に event.sourceIds の中から原文メッセージIDを選んでください。ハイライトは原文をそのまま読む仕組みなので、本文を要約したIDや作り直した台詞を指定しないでください。',
  '今回の原文を通読し、後で役立つ出来事・転機・訂正・関係を選んでください。同じ話の繰り返しは統合し、発言一件ごとにイベントや主張を作らないでください。調査道具は文脈の不足する重要な箇所に使い、得た根拠を踏まえてJSONまで仕上げてください。',
  '返答は指定された JSON だけにしてください。形式: {"events":[{"key":"...","kind":"...","title":"...","summary":"...","sourceIds":["..."],"highlights":[],"continues":[],"corrects":[]}],"claims":[{"text":"...","modality":"...","sourceIds":["..."]}],"articles":[{"path":"...","summary":"...","aliases":[],"paragraphs":[{"text":"...","sourceIds":["..."]}],"edits":[],"removals":[]}]}. highlights/edits/removals は必要な場合だけ指定します。articlePath と eventKey は値があるときだけ省略せずに書き、空ならキーごと省きます。',
  '推測を確定事実に変換しないでください。 sourceIds は引用番号やチャンネル名ではなく message_id です。'
].join('\n');
const editorPromptId = createHash('sha256').update(SYSTEM).digest('hex').slice(0, 16);

function initialRows(archive: Database.Database, guildId: string, window: V3Window, channelIds: readonly string[]): ScopedRow[] {
  if (!channelIds.includes(window.channelId)) throw new Error('V3 window channel is outside the authorized channel set');
  const rows = archive.prepare<unknown[], ScopedRow>(`
    SELECT message_id, channel_id, author_id, author_name, content, created_at, edited_at, is_bot, deleted, reply_to
    FROM messages
    WHERE guild_id = ? AND channel_id = ? AND created_at >= ? AND created_at <= ?
      AND deleted = 0 AND is_bot = 0
    ORDER BY created_at, message_id
    LIMIT ?
  `).all(guildId, window.channelId, window.fromMs, window.toMs, MAX_INITIAL_MESSAGES + 1);
  if (rows.length > MAX_INITIAL_MESSAGES) throw new Error('V3 window exceeds the editor message limit; split it into smaller windows');
  const from = rows.findIndex((row) => row.message_id === window.fromId);
  const to = rows.findIndex((row) => row.message_id === window.toId);
  if (from < 0 || to < from) throw new Error('V3 window boundaries are missing or out of order in the read-only archive');
  return rows.slice(from, to + 1);
}

function scopedSearch(archive: Database.Database, guildId: string, channelIds: readonly string[], untilMs: number,
  query: string, requestedLimit: number): ScopedRow[] {
  const options: SearchOptions = {
    guildId,
    query,
    channelScope: { mode: 'include', ids: [...new Set(channelIds)] },
    allowDeleted: false,
    sort: 'old'
  };
  const result = searchArchiveSnapshot(options, archive, { untilMs, limit: Math.max(1, Math.min(MAX_TOOL_RESULTS, Math.floor(requestedLimit))) });
  return result.rows.filter((row) => row.guild_id === guildId && channelIds.includes(row.channel_id)
    && row.created_at <= untilMs && row.deleted === 0 && row.is_bot === 0);
}

function addRows(evidence: Map<string, V3Evidence>, rows: readonly ScopedRow[]): void {
  for (const row of rows) evidence.set(row.message_id, evidenceOf(row));
}

function readAround(archive: Database.Database, guildId: string, channelIds: readonly string[], cutoffMs: number,
  at: string, channelHint: string, requestedLimit: number): ScopedRow[] {
  if (!/^\d{1,24}$/.test(at)) return [];
  const anchor = archive.prepare<[string, string, string, number], ScopedRow>(`
    SELECT message_id, channel_id, author_id, author_name, content, created_at, edited_at, is_bot, deleted, reply_to
    FROM messages WHERE guild_id = ? AND message_id = ? AND channel_id = ? AND created_at <= ?
      AND deleted = 0 AND is_bot = 0
  `).get(guildId, at, channelHint, cutoffMs);
  if (!anchor || !channelIds.includes(anchor.channel_id)) return [];
  const limit = Math.max(1, Math.min(MAX_READ_RESULTS, requestedLimit));
  const before = archive.prepare<[string, string, number, number, string, number], ScopedRow>(`
    SELECT message_id, channel_id, author_id, author_name, content, created_at, edited_at, is_bot, deleted, reply_to
    FROM messages WHERE guild_id = ? AND channel_id = ?
      AND (created_at < ? OR (created_at = ? AND message_id <= ?)) AND deleted = 0 AND is_bot = 0
    ORDER BY created_at DESC, message_id DESC LIMIT ?
  `).all(guildId, anchor.channel_id, anchor.created_at, anchor.created_at, anchor.message_id, Math.ceil(limit / 2));
  const after = archive.prepare<[string, string, number, number, number], ScopedRow>(`
    SELECT message_id, channel_id, author_id, author_name, content, created_at, edited_at, is_bot, deleted, reply_to
    FROM messages WHERE guild_id = ? AND channel_id = ? AND created_at > ? AND created_at <= ? AND deleted = 0 AND is_bot = 0
    ORDER BY created_at, message_id LIMIT ?
  `).all(guildId, anchor.channel_id, anchor.created_at, cutoffMs, Math.floor(limit / 2));
  return [...before.reverse(), ...after].filter((row) => row.message_id === anchor.message_id || row.created_at <= cutoffMs)
    .sort((a, b) => a.created_at - b.created_at || a.message_id.localeCompare(b.message_id));
}

export function assertV3EvidenceScope(archive: Database.Database, guildId: string, channelIds: readonly string[], cutoffMs: number,
  evidence: Map<string, V3Evidence>): void {
  const ids = [...evidence.keys()];
  for (let start = 0; start < ids.length; start += 400) {
    const batch = ids.slice(start, start + 400);
    const marks = batch.map(() => '?').join(',');
    const rows = archive.prepare<unknown[], ScopedRow>(`
      SELECT message_id, channel_id, author_id, author_name, content, created_at, edited_at, is_bot, deleted
      FROM messages WHERE guild_id = ? AND message_id IN (${marks})
    `).all(guildId, ...batch);
    const current = new Map(rows.map((row) => [row.message_id, row]));
    for (const id of batch) {
      const old = evidence.get(id)!;
      const row = current.get(id);
      if (!row || row.deleted !== 0 || row.is_bot !== 0 || !channelIds.includes(row.channel_id)
        || row.created_at > cutoffMs || row.channel_id !== old.channel_id || row.author_id !== old.author_id
        || row.created_at !== old.created_at || row.edited_at !== old.edited_at || row.content !== old.content) {
        throw new Error(`V3 source message changed or left the authorized scope: ${id}`);
      }
    }
  }
}

/** Retrieve and draft one read-only V3 editorial window. Only source messages observed by this run
 * are accepted as evidence, and they are re-read from the injected archive before returning. */
export async function editV3Window(input: EditorInput): Promise<EditorResult> {
  const { archive, guildId, window, jobId, request } = input;
  if (!archive.readonly) throw new Error('V3 editor requires an injected read-only source archive');
  const channelIds = [...new Set(input.channelIds)];
  if (!guildId.trim() || !jobId.trim() || !channelIds.length) throw new Error('V3 editor requires a guild, job ID, and authorized channels');
  if (channelIds.some((id) => !id.trim()) || !window.channelId || !window.fromId || !window.toId
    || !Number.isSafeInteger(window.fromMs) || !Number.isSafeInteger(window.toMs) || window.fromMs > window.toMs) {
    throw new Error('V3 editor requires a valid window and channel allowlist');
  }
  const cutoffMs = window.toMs;
  const db = memoryDb();
  const invalidationKeys = new Set(db.prepare<[string], { target_id: string }>(`SELECT target_id FROM v3_invalidations WHERE guild_id=? AND target_kind='source' AND active=1`).all(guildId).map((row) => row.target_id));
  const allowedHeld = new Set(input.repairSourceId ? [input.repairSourceId] : []);
  const allowedRow = (row: ScopedRow): boolean => allowedHeld.has(row.message_id) || !invalidationKeys.has(v3SourceInvalidationKey(evidenceOf(row)));
  const initial = initialRows(archive, guildId, window, channelIds).filter(allowedRow);
  const evidence = new Map<string, V3Evidence>();
  addRows(evidence, initial);
  const transcript = initial.map(messageText).join('\n');
  const researchScope = v3ResearchScope(archive, guildId, channelIds, cutoffMs);
  const memoryContext = { guildId, sourceArchive: archive, ...researchScope };
  const index = runMemoryTool(memoryContext, { path: '' }).slice(0, 1100);
  const paragraphRows = db.prepare<[string], { path: string; paragraph_ord: number; text: string; source_ids: string }>(`
    SELECT p.path, p.paragraph_ord, p.text, p.source_ids FROM v3_article_paragraphs p
    WHERE p.guild_id = ? AND p.revision = (
      SELECT MAX(x.revision) FROM v3_article_paragraphs x WHERE x.guild_id = p.guild_id AND x.path = p.path
    ) ORDER BY p.path, p.paragraph_ord
  `).all(guildId).filter((row) => researchScope.allowPage(row.path)
    || (input.repairSourceId && (JSON.parse(row.source_ids) as string[]).includes(input.repairSourceId)));
  const articleOrdinals = paragraphRows.map((row) => researchScope.allowPage(row.path)
    ? `${row.path} [ord ${row.paragraph_ord}] [${JSON.parse(row.source_ids).join(', ')}] ${row.text}`
    : `${row.path} [ord ${row.paragraph_ord}] [withdrawn source; text hidden]`).join('\n').slice(0, 1800);
  const definitions = [searchDefinition, readDefinition, memoryToolDefinition];
  const toolset = {
    definitions,
    readOnly: true,
    checkpoint: () => [...evidence.values()],
    restore: (host: unknown) => {
      if (host === undefined || host === null) return;
      if (!Array.isArray(host)) throw new Error('V3 editor checkpoint evidence is malformed');
      for (const item of host) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('V3 editor checkpoint evidence is malformed');
        const row = item as V3Evidence;
        if (typeof row.message_id !== 'string' || typeof row.channel_id !== 'string' || typeof row.author_id !== 'string'
          || typeof row.created_at !== 'number' || !(row.edited_at === null || typeof row.edited_at === 'number')
          || typeof row.content !== 'string' || !channelIds.includes(row.channel_id) || row.created_at > cutoffMs) {
          throw new Error('V3 editor checkpoint contains evidence outside its authorized scope');
        }
        if (!allowedHeld.has(row.message_id) && invalidationKeys.has(v3SourceInvalidationKey(row))) continue;
        evidence.set(row.message_id, {
          message_id: row.message_id, channel_id: row.channel_id, author_id: row.author_id,
          created_at: row.created_at, edited_at: row.edited_at, content: row.content
        });
      }
    },
    assertCurrent: () => assertV3EvidenceScope(archive, guildId, channelIds, cutoffMs, evidence),
    call: async (name: string, args: JsonRecord): Promise<unknown> => {
      if (name === 'search') {
        const query = asText(args.query);
        if (!query) return 'query is required';
        const rows = scopedSearch(archive, guildId, channelIds, cutoffMs, query, boundedLimit(args.limit, 8, MAX_TOOL_RESULTS)).filter(allowedRow);
        addRows(evidence, rows);
        return rows.length ? rows.map(messageText).join('\n') : 'No matching authorized messages found.';
      }
      if (name === 'read') {
        const at = asText(args.at, 24);
        const requestedChannel = asText(args.channel, 100);
        const channelHint = requestedChannel || evidence.get(at)?.channel_id || window.channelId;
        if (!channelIds.includes(channelHint)) return 'That channel is outside the authorized archive scope.';
        const rows = readAround(archive, guildId, channelIds, cutoffMs, at, channelHint, boundedLimit(args.limit, 30, MAX_READ_RESULTS)).filter(allowedRow);
        addRows(evidence, rows);
        if (!rows.length) return 'No readable message with that ID in the authorized scope.';
        const text = rows.map(messageText).join('\n');
        const target = rows.find((row) => row.message_id === at)?.content ?? null;
        return withRecallTarget(text, target);
      }
      if (name === 'memory') {
        return runMemoryToolWithMeaning(memoryContext, args);
      }
      throw new Error(`V3 editor tool is not allowlisted: ${name}`);
    }
  };
  const memory = memoryReader(guildId, {
    request: `過去の出来事を追う編集依頼。${transcript.slice(0, 3000)}`,
    maxChars: 1800,
    scope: researchScope
  });
  const usage: Partial<RunUsage> = {};
  const budget = Number.isFinite(input.budgetUsd) && input.budgetUsd! > 0 ? input.budgetUsd! : MAX_COST_USD;
  let rejectedDraft: string | undefined;
  const result = await runAgent({
    guildId,
    system: SYSTEM,
    userContent: `jobId: ${jobId}\nwindow: ${window.fromMs}..${window.toMs}\nchannelId: ${window.channelId}\nauthorizedChannels: ${JSON.stringify([...channelIds].sort())}\n\n記憶の目次（参照資料）:\n${index.split('\n').map((line) => `> ${line}`).join('\n')}\n\n記事編集用の現行段落番号（空欄のまま保持。編集/削除する場合だけordを指定）:\n${articleOrdinals || '(none)'}\n\n今回の区切りの原文:\n${transcript || '(no eligible messages)'}`,
    toolset,
    request: (next) => request(rejectedDraft === undefined ? next : {
      ...next,
      messages: [...next.messages, { role: 'assistant', content: rejectedDraft }, { role: 'user',
        content: '直前は検証に通らなかった案です。最後の RETRY にあるエラーをこの案で修正し、調査済みの根拠だけを使って、JSON全体を返してください。' }]
    }),
    usage,
    budget,
    weigh: (current) => current.cost,
    maximumRequests: MAX_REQUESTS,
    maximumSteps: MAX_STEPS,
    deadlineAt: input.deadlineAt ?? Date.now() + 5 * 60_000,
    budgetId: input.budgetId ?? null,
    runId: `${jobId}:${editorPromptId}`,
    modelIdentity: input.modelIdentity,
    reuseCompleted: true,
    memory: { read: memory },
    validate: (message) => {
      try {
        const draft = parseEditorDraft(message.content);
        return validateV3Draft({ guildId, raw: draft, evidence, allowInvalidatedSourceIds: input.repairSourceId ? [input.repairSourceId] : [] });
      } catch (error) {
        rejectedDraft = typeof message.content === 'string' ? message.content : undefined;
        if (error instanceof Error && error.message.startsWith('V3:')) {
          Object.assign(error, { governanceRetryHint: `次の検証エラーを直し、正しい形式のJSON全体を返してください。${error.message.slice(0, 300)}` });
        }
        throw error;
      }
    }
  });
  // Runtime final validation and host validation are both required: the latter
  // checks links, source IDs, guild ownership, and the exact schema for V3.
  const raw = validateV3Draft({ guildId, raw: result.output, evidence, allowInvalidatedSourceIds: input.repairSourceId ? [input.repairSourceId] : [] });
  assertV3EvidenceScope(archive, guildId, channelIds, cutoffMs, evidence);
  return { raw, evidence, cost: Number(result.usage.cost) || 0 };
}
