import Database from 'better-sqlite3';
import { POLITY_CONFIG, resolveConfigPath } from '../../../../config.js';
import { envMiB, scheduleOptimize, tuneSqlite } from '../../shared/sqlite.js';
import { errorCode, errorMessage, field } from './guards.js';
import type {
  ChannelGap,
  ChannelInput,
  ChannelRow,
  ChannelStatePatch,
  ChannelTailGap,
  CountRow,
  EmbedStatePatch,
  EmbedStateRow,
  GuildIndexStateRow,
  GuildStatePatch,
  MessageRecord,
  MessageRow,
  ReactionRecord,
  SpanRow
} from './types.js';

// メッセージアーカイブは XP 用の database.sqlite とは別ファイルに置く。
// 巨大になりやすく、作り直し (再インデックス) も独立してできるようにするため。
const dbPath = resolveConfigPath(process.env.ARCHIVE_DB_PATH, POLITY_CONFIG.runtime.archiveDbPath, 'archive.sqlite');

// 書き込みが重なったら最大30秒待つ。既定の5秒では、取り込みのページ書き込みと
// 別プロセス (記憶の builder の費用台帳など) が重なったときに SQLITE_BUSY で
// チャンネルごと取り込みが失敗していた (2026-10 の /index build で nsfw が落ちた)。
export const BUSY_TIMEOUT_MS = 30_000;
export const db: Database.Database = new Database(dbPath, { timeout: BUSY_TIMEOUT_MS });
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
// 2.7GB の本体を毎回ディスクから読み直さない (src/sqlite.js)
tuneSqlite(db, { cacheMiB: envMiB('ARCHIVE_SQLITE_CACHE_MIB', 128), mmapMiB: envMiB('ARCHIVE_SQLITE_MMAP_MIB', 4096), label: 'archive' });
scheduleOptimize(db, { label: 'archive' });

/** ロックの取り合いで失敗したか (待てば通る失敗)。 */
export function isBusy(error: unknown): boolean {
  const message = field(error, 'message');
  return /^SQLITE_(BUSY|LOCKED)/.test(String(errorCode(error, 'code') ?? ''))
    || /database (table )?is locked/i.test(typeof message === 'string' ? message : '');
}

export interface RetryBusyOptions {
  attempts?: number;
  delayMs?: number;
  label?: string;
}

/**
 * 30秒待っても書けなかったときに、間を空けてやり直す。待てば通る失敗で
 * 取り込みジョブやチャンネルを死なせない。それ以外の失敗はそのまま投げる。
 */
export async function retryBusy<T>(
  fn: () => T | Promise<T>,
  { attempts = 5, delayMs = 2000, label = 'archive write' }: RetryBusyOptions = {}
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (!isBusy(error) || attempt >= attempts) throw error;
      const wait = Math.min(60_000, delayMs * 2 ** (attempt - 1));
      console.warn(`${label}: database is locked, retrying in ${wait}ms (${attempt}/${attempts - 1})`);
      await new Promise<void>((resolve) => setTimeout(resolve, wait));
    }
  }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS messages (
    message_id TEXT PRIMARY KEY,
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    parent_id TEXT,
    author_id TEXT NOT NULL,
    author_name TEXT NOT NULL DEFAULT '',
    is_bot INTEGER NOT NULL DEFAULT 0,
    content TEXT NOT NULL DEFAULT '',
    extra TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    edited_at INTEGER,
    reply_to TEXT,
    attachment_count INTEGER NOT NULL DEFAULT 0,
    attachment_kinds TEXT NOT NULL DEFAULT '',
    embed_count INTEGER NOT NULL DEFAULT 0,
    sticker_count INTEGER NOT NULL DEFAULT 0,
    link_count INTEGER NOT NULL DEFAULT 0,
    reaction_count INTEGER NOT NULL DEFAULT 0,
    char_count INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0
  );

  CREATE INDEX IF NOT EXISTS idx_msg_live_scope ON messages(deleted, guild_id, channel_id);
  CREATE INDEX IF NOT EXISTS idx_msg_guild_time ON messages(guild_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_msg_channel_time ON messages(channel_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_msg_author_time ON messages(guild_id, author_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_msg_reply ON messages(reply_to);
  CREATE INDEX IF NOT EXISTS idx_msg_reaction ON messages(guild_id, reaction_count);

  CREATE TABLE IF NOT EXISTS message_mentions (
    message_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    PRIMARY KEY (message_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_mention_user ON message_mentions(user_id);

  CREATE TABLE IF NOT EXISTS message_reactions (
    message_id TEXT NOT NULL,
    emoji TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (message_id, emoji)
  );
  CREATE INDEX IF NOT EXISTS idx_reaction_emoji ON message_reactions(emoji);

  -- 誰が押したか。count だけでは「これ誰が👍したの？」に答えられない。
  --
  -- 過去ぶんは埋めない。users.fetch() は絵文字1つにつき API 1回なので、
  -- 既存ログ全体に掛けると取り込み時間もレート制限も跳ね上がる。
  -- リアクションが動いたときに1メッセージぶんだけ記録する (indexer の syncLiveReactions)。
  CREATE TABLE IF NOT EXISTS message_reaction_users (
    message_id TEXT NOT NULL,
    emoji TEXT NOT NULL,
    user_id TEXT NOT NULL,
    PRIMARY KEY (message_id, emoji, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_reaction_user ON message_reaction_users(user_id);

  CREATE TABLE IF NOT EXISTS message_links (
    message_id TEXT NOT NULL,
    url TEXT NOT NULL,
    domain TEXT NOT NULL,
    PRIMARY KEY (message_id, url)
  );
  CREATE INDEX IF NOT EXISTS idx_link_domain ON message_links(domain);

  CREATE TABLE IF NOT EXISTS channels (
    channel_id TEXT PRIMARY KEY,
    guild_id TEXT NOT NULL,
    parent_id TEXT,
    name TEXT NOT NULL DEFAULT '',
    type INTEGER,
    is_thread INTEGER NOT NULL DEFAULT 0,
    is_private INTEGER NOT NULL DEFAULT 0,
    oldest_id TEXT,
    newest_id TEXT,
    complete INTEGER NOT NULL DEFAULT 0,
    message_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    updated_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_channel_guild ON channels(guild_id);
  -- 投稿の一覧と親からの絞り込みはどちらもこの向きで引く
  CREATE INDEX IF NOT EXISTS idx_channel_parent ON channels(guild_id, parent_id);

  CREATE TABLE IF NOT EXISTS guild_index_state (
    guild_id TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'idle',
    mode TEXT,
    started_at INTEGER,
    finished_at INTEGER,
    channels_total INTEGER NOT NULL DEFAULT 0,
    channels_done INTEGER NOT NULL DEFAULT 0,
    messages_indexed INTEGER NOT NULL DEFAULT 0,
    current_channel TEXT,
    last_error TEXT
  );
`);

interface ColumnInfo {
  name: string;
}

/** 表にその列があるか。table はこのファイルの固定の名前だけ (利用者の入力は入らない)。 */
function hasColumn(table: string, column: string): boolean {
  return db.prepare<[], ColumnInfo>(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
}

// CREATE TABLE IF NOT EXISTS では既存の DB に列が増えないので、無いときだけ足す。
//
// applied_tags はフォーラムのタグ。ID ではなく名前を ` タグ1 タグ2 ` の形で持つ
// (前後と区切りに空白を入れて `LIKE '% 名前 %'` で引く。messages.attachment_kinds と同じ作り)。
// 名前で持つのは、ID から名前に直すには親フォーラムの availableTags が要り、
// 検索のたびに Discord のキャッシュを引く羽目になるため。タグ名が変わったら
// 次の取り込みで追随する。
if (!hasColumn('channels', 'applied_tags')) {
  db.exec("ALTER TABLE channels ADD COLUMN applied_tags TEXT NOT NULL DEFAULT ''");
}

// チャンネルの説明文。「#dev って何のチャンネル？」に答えるのに要る。
if (!hasColumn('channels', 'topic')) {
  db.exec("ALTER TABLE channels ADD COLUMN topic TEXT NOT NULL DEFAULT ''");
}

// 全文検索は trigram トークナイザで作る。
// unicode61 だと日本語が単語分割されず「会議」のような部分一致が引けないため。
// external content 方式にして本文の二重保存を避ける。
db.exec(`
  CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    content,
    extra,
    content='messages',
    content_rowid='rowid',
    tokenize='trigram'
  );

  -- 3本とも DROP してから作る。IF NOT EXISTS のままにすると、後で本体を直しても
  -- 既存の DB は古いトリガを持ち続け、症状の出ない食い違いになる。
  DROP TRIGGER IF EXISTS messages_fts_ai;
  CREATE TRIGGER messages_fts_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, content, extra) VALUES (new.rowid, new.content, new.extra);
  END;

  DROP TRIGGER IF EXISTS messages_fts_ad;
  CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content, extra) VALUES ('delete', old.rowid, old.content, old.extra);
  END;

  -- 本文が変わったときだけ張り直す。リアクション数や削除フラグの更新で
  -- FTS を作り直すと、リアクションが付くたびに無駄な書き込みが走るため。
  --
  -- WHEN が要るのは、saveMessages の upsert が中身が同じでも content/extra を
  -- 毎回 SET するから。これが無いと /index update を回すたびに全件の FTS を
  -- 作り直すことになる (UPDATE OF だけでは防げない)。
  DROP TRIGGER IF EXISTS messages_fts_au;
  CREATE TRIGGER messages_fts_au AFTER UPDATE OF content, extra ON messages
  WHEN old.content <> new.content OR old.extra <> new.extra BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content, extra) VALUES ('delete', old.rowid, old.content, old.extra);
    INSERT INTO messages_fts(rowid, content, extra) VALUES (new.rowid, new.content, new.extra);
  END;
`);

// 取り切った区間を明示的に持つ。
//
// 単一カーソル (channels.newest_id) だけだと、bot が落ちている間に流れた分を
// 復帰後の最初の1通がカーソルごと飛び越えてしまい、その穴は二度と埋まらない。
// 「どこからどこまでは実際に取った」を区間で持てば、穴を列挙して塞げる。
db.exec(`
  CREATE TABLE IF NOT EXISTS channel_spans (
    channel_id TEXT NOT NULL,
    from_ms    INTEGER NOT NULL,
    to_ms      INTEGER NOT NULL,
    from_id    TEXT NOT NULL,
    to_id      TEXT NOT NULL,
    PRIMARY KEY (channel_id, from_ms)
  );
  CREATE INDEX IF NOT EXISTS idx_span_channel ON channel_spans(channel_id, from_ms);
`);

// 意味検索用のベクトル。
//
// messages.rowid を主キーにする。権限フィルタと絞り込みは buildSearch() の SQL に
// あるので、「SQL で絞ってから生き残った行のベクトルを引く」形になり、これは JOIN。
// rowid は INTEGER PRIMARY KEY なので追加索引ゼロで最速に引ける。
// FTS5 も content_rowid='rowid' で同じ前提に乗っているので、新しい露出は作らない。
db.exec(`
  CREATE TABLE IF NOT EXISTS embed_models (
    model_id       INTEGER PRIMARY KEY AUTOINCREMENT,
    name           TEXT NOT NULL,
    dim            INTEGER NOT NULL,
    quant          TEXT NOT NULL,
    prefix_query   TEXT NOT NULL DEFAULT '',
    prefix_passage TEXT NOT NULL DEFAULT '',
    max_length     INTEGER NOT NULL DEFAULT 192,
    created_at     INTEGER NOT NULL,
    UNIQUE (name, dim, quant, prefix_query, prefix_passage)
  );

  -- text_len = 0 は「対象外として飛ばした」印。印を残さないとスイープが同じ行を
  -- 毎回引き直し、被覆率も推測になる。
  CREATE TABLE IF NOT EXISTS message_vectors (
    rowid      INTEGER PRIMARY KEY,
    model_id   INTEGER NOT NULL,
    scale      REAL NOT NULL DEFAULT 1,
    vec        BLOB NOT NULL,
    text_len   INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

  -- messages が消えたらベクトルも消す。SQLite は DELETE で空いた rowid を
  -- 使い回すので、残すと別のメッセージに他人のベクトルが付く。
  CREATE TRIGGER IF NOT EXISTS messages_vec_ad AFTER DELETE ON messages BEGIN
    DELETE FROM message_vectors WHERE rowid = old.rowid;
  END;

  -- 本文が「実際に変わったとき」だけ捨てる。WHEN を付けないと saveMessages の
  -- upsert が毎回 content を SET するせいで、/index update を回すたびに
  -- 全ベクトルが消えて数時間の再埋め込みになる。
  CREATE TRIGGER IF NOT EXISTS messages_vec_au AFTER UPDATE OF content ON messages
  WHEN old.content <> new.content BEGIN
    DELETE FROM message_vectors WHERE rowid = old.rowid;
  END;

  -- 会話のまとまり。ベクトル化の単位をこちらに移す。
  --
  -- 1発言ずつ埋めても主張が入らない (Discord では意味がやり取りに散る) うえ、
  -- 10字未満を捨てる規則で実測「発言の半分」が意味検索から消えていた。
  -- 本文は持たない — 境界だけ持って、必要なときに idx_msg_channel_time の
  -- 範囲スキャンで組み立てる (二重保存で数十MB払う価値がない)。
  CREATE TABLE IF NOT EXISTS message_chunks (
    chunk_id   INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id   TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    from_ms    INTEGER NOT NULL,
    to_ms      INTEGER NOT NULL,
    from_id    TEXT NOT NULL,
    to_id      TEXT NOT NULL,
    msg_count  INTEGER NOT NULL,
    text_len   INTEGER NOT NULL,
    built_at   INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chunk_channel ON message_chunks(channel_id, from_ms);
  CREATE INDEX IF NOT EXISTS idx_chunk_guild ON message_chunks(guild_id, from_ms);
  -- /index status と意味検索の被覆は件数と msg_count の合計しか要らない。
  -- これが無いと idx_chunk_guild から行を1件ずつ引いて text_len を見る (行ぶん読む)。
  -- chunk_id は rowid なので索引に含まれ、結合側も索引だけで済む。
  CREATE INDEX IF NOT EXISTS idx_chunk_cover ON message_chunks(guild_id, text_len, msg_count);

  -- まとまりは複数人なので「その人の発言だけ」では絞れない。
  -- 「その人が参加しているまとまり」で絞る (相手の反論込みで読めるのでむしろ good)。
  CREATE TABLE IF NOT EXISTS chunk_authors (
    chunk_id  INTEGER NOT NULL,
    author_id TEXT NOT NULL,
    PRIMARY KEY (chunk_id, author_id)
  );
  CREATE INDEX IF NOT EXISTS idx_chunk_author ON chunk_authors(author_id);

  CREATE TABLE IF NOT EXISTS chunk_vectors (
    chunk_id   INTEGER PRIMARY KEY,
    model_id   INTEGER NOT NULL,
    scale      REAL NOT NULL DEFAULT 1,
    vec        BLOB NOT NULL,
    created_at INTEGER NOT NULL
  );
  -- 「このモデルで埋まった数」を行 (vec の BLOB 込み) を読まずに数える。
  CREATE INDEX IF NOT EXISTS idx_chunkvec_model ON chunk_vectors(model_id);

  -- まとまりを作り直したらベクトルと参加者も捨てる。残すと別の会話に
  -- 前の会話のベクトルが付く (chunk_id は AUTOINCREMENT なので再利用はされないが、
  -- 作り直しで消える行のぶんが孤児として残り続ける)。
  CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON message_chunks BEGIN
    DELETE FROM chunk_vectors WHERE chunk_id = old.chunk_id;
    DELETE FROM chunk_authors WHERE chunk_id = old.chunk_id;
  END;

  CREATE TABLE IF NOT EXISTS embed_state (
    guild_id     TEXT PRIMARY KEY,
    model_id     INTEGER,
    status       TEXT NOT NULL DEFAULT 'idle',
    cursor_rowid INTEGER NOT NULL DEFAULT 0,
    embedded     INTEGER NOT NULL DEFAULT 0,
    skipped      INTEGER NOT NULL DEFAULT 0,
    started_at   INTEGER,
    finished_at  INTEGER,
    swept_at     INTEGER,
    last_error   TEXT,
    enabled      INTEGER NOT NULL DEFAULT 0
  );
`);

// 状態の更新は「列名 = @列名」を組み立てるので、列名はここに挙げたものだけ通す。
// 値は名前付き引数で渡るが、列名は SQL にそのまま埋め込まれるため。
const EMBED_STATE_COLUMNS: ReadonlySet<string> = new Set([
  'model_id', 'status', 'cursor_rowid', 'embedded', 'skipped', 'started_at', 'finished_at', 'swept_at', 'last_error', 'enabled'
]);
const GUILD_STATE_COLUMNS: ReadonlySet<string> = new Set([
  'status', 'mode', 'started_at', 'finished_at', 'channels_total', 'channels_done', 'messages_indexed', 'current_channel', 'last_error'
]);
const CHANNEL_STATE_COLUMNS: ReadonlySet<string> = new Set([
  'guild_id', 'parent_id', 'name', 'type', 'is_thread', 'is_private', 'oldest_id', 'newest_id', 'complete',
  'message_count', 'last_error', 'applied_tags', 'topic'
]);

function patchKeys(patch: object, allowed: ReadonlySet<string>, table: string): string[] {
  const keys = Object.keys(patch);
  for (const key of keys) {
    if (!allowed.has(key)) throw new Error(`${table}: unknown column ${JSON.stringify(key)}`);
  }
  return keys;
}

export function getEmbedState(guildId: string): EmbedStateRow | undefined {
  return db.prepare<[string], EmbedStateRow>('SELECT * FROM embed_state WHERE guild_id = ?').get(guildId);
}

export function setEmbedState(guildId: string, patch: EmbedStatePatch): void {
  db.prepare<[string]>('INSERT OR IGNORE INTO embed_state (guild_id) VALUES (?)').run(guildId);

  const keys = patchKeys(patch, EMBED_STATE_COLUMNS, 'embed_state');
  if (keys.length === 0) return;

  const assignments = keys.map((key) => `${key} = @${key}`).join(', ');
  db.prepare<[EmbedStatePatch & { guild_id: string }]>(`UPDATE embed_state SET ${assignments} WHERE guild_id = @guild_id`)
    .run({ ...patch, guild_id: guildId });
}

export function listEmbedGuilds(): EmbedStateRow[] {
  return db.prepare<[], EmbedStateRow>('SELECT * FROM embed_state WHERE enabled = 1').all();
}

const DISCORD_EPOCH_MS = 1420070400000n;

/**
 * snowflake から生成時刻 (ms) を取り出す。
 *
 * 区間演算を ID の文字列比較でやってはいけない。snowflake は 17〜19 桁あり、
 * 桁数が違うと文字列比較の大小が実際の時系列と逆になる。
 * 数値化しても 2^53 を超えるので BigInt で shift してから ms に落とす。
 */
export function snowflakeToMs(id: string | number | bigint | null | undefined): number | null {
  try {
    return Number((BigInt(String(id)) >> 22n) + DISCORD_EPOCH_MS);
  } catch {
    return null;
  }
}

/**
 * 全文検索の索引が本体と食い違っていないか確かめる。
 *
 * このリポジトリのコード経路では desync しない (messages への書き込みは1本だけで、
 * content/extra は NOT NULL なのでトリガの WHEN 節が NULL で外れることもない)。
 * ただし VACUUM や .dump からの復元は rowid を振り直すので、そのときは
 * 件数だけ正しくて古い行が引けない状態になる。完全に無症状なので検査手段が要る。
 *
 * integrity-check はデータを書き換えない (食い違っていれば例外を投げるだけ)。
 */
export function checkFtsIntegrity(): { ok: true } | { ok: false; error: string } {
  try {
    db.prepare("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')").run();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorMessage(error).slice(0, 300) };
  }
}

/** 索引を本体から作り直す。件数が多いと数分かかる。 */
export function rebuildFts(): void {
  db.prepare("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')").run();
}

const selectMessageRowid = db.prepare<[string], { rid: number }>('SELECT rowid AS rid FROM messages WHERE message_id = ?');

/** スノーフレークから rowid を引く。ベクトル表は rowid で紐づいている。 */
export function messageRowid(messageId: string | number): number | null {
  return selectMessageRowid.get(String(messageId))?.rid ?? null;
}

const selectChannelRange = db.prepare<[{ id: string }], { oldest_id: string | null; newest_id: string | null }>(`
  SELECT
    (SELECT message_id FROM messages WHERE channel_id = @id ORDER BY created_at ASC LIMIT 1) AS oldest_id,
    (SELECT message_id FROM messages WHERE channel_id = @id ORDER BY created_at DESC LIMIT 1) AS newest_id
`);

/**
 * 取り込み済みメッセージの端。
 * created_at で並べる (message_id の文字列比較は桁数を跨ぐと逆転する)。
 */
export function channelMessageRange(channelId: string): { oldestId: string | null; newestId: string | null } {
  const row = selectChannelRange.get({ id: channelId });
  return { oldestId: row?.oldest_id ?? null, newestId: row?.newest_id ?? null };
}

/**
 * ms から snowflake を作る。snowflakeToMs の逆。
 *
 * Discord の検索 API は日付を受けず min_id / max_id しか受けないので、
 * 期間の境目をこの形に直さないと「期間で絞ったつもりの絞れていない結果」になる。
 * 下位 22bit は 0 なので、その ms のいちばん先頭を指す ID になる。
 * Discord 以前 (2015年より前) は表せないので 0 に丸める。
 */
export function msToSnowflake(ms: number | string | bigint | null | undefined): string | null {
  const value = Number(ms);
  if (!Number.isFinite(value)) return null;

  const shifted = BigInt(Math.floor(value)) - DISCORD_EPOCH_MS;
  return shifted <= 0n ? '0' : String(shifted << 22n);
}

const selectOverlappingSpans = db.prepare<[string, number, number], SpanRow>(`
  SELECT from_ms, to_ms, from_id, to_id FROM channel_spans
  WHERE channel_id = ? AND to_ms >= ? AND from_ms <= ?
  ORDER BY from_ms
`);
const deleteSpanStmt = db.prepare<[string, number]>('DELETE FROM channel_spans WHERE channel_id = ? AND from_ms = ?');
const insertSpanStmt = db.prepare<[string, number, number, string, string]>(`
  INSERT OR REPLACE INTO channel_spans (channel_id, from_ms, to_ms, from_id, to_id)
  VALUES (?, ?, ?, ?, ?)
`);

/**
 * 「fromId から toId までは取り切った」を記録する。
 * 既存区間と重なっていれば1本にまとめる (連続取得なら必ず端で重なる)。
 */
export const recordSpan = db.transaction((channelId: string, fromId: string, toId: string): void => {
  let fromMs = snowflakeToMs(fromId);
  let toMs = snowflakeToMs(toId);
  if (fromMs === null || toMs === null) return;

  if (fromMs > toMs) {
    [fromId, toId] = [toId, fromId];
    [fromMs, toMs] = [toMs, fromMs];
  }

  let from = { ms: fromMs, id: fromId };
  let to = { ms: toMs, id: toId };

  for (const span of selectOverlappingSpans.all(channelId, fromMs, toMs)) {
    if (span.from_ms < from.ms) from = { ms: span.from_ms, id: span.from_id };
    if (span.to_ms > to.ms) to = { ms: span.to_ms, id: span.to_id };
    deleteSpanStmt.run(channelId, span.from_ms);
  }

  insertSpanStmt.run(channelId, from.ms, to.ms, from.id, to.id);
});

/**
 * 1ページぶん (発言・取った区間・チャンネルの位置) を1つのトランザクションで書く。
 * ロックを取る回数が減り、途中で失敗しても「保存したのに位置が進んでいない」が起きない
 * (やり直しは同じページを取り直して上書きするだけ)。
 */
export const savePage = db.transaction((
  channelId: string,
  records: readonly MessageRecord[],
  span: readonly [string, string] | null,
  state: ChannelStatePatch | null
): void => {
  saveMessages(records);
  if (span) recordSpan(channelId, span[0], span[1]);
  if (state) updateChannelState(channelId, state);
});

export function listSpans(channelId: string): SpanRow[] {
  return db.prepare<[string], SpanRow>(`
    SELECT from_ms, to_ms, from_id, to_id FROM channel_spans
    WHERE channel_id = ? ORDER BY from_ms
  `).all(channelId);
}

/**
 * 区間の隙間 = 取りこぼしている期間。
 * 末尾 (最後の区間より後) は起動時のキャッチアップが担当するのでここには含めない。
 */
export function channelGaps(channelId: string): ChannelGap[] {
  const spans = listSpans(channelId);
  const gaps: ChannelGap[] = [];

  for (let i = 1; i < spans.length; i += 1) {
    const previous = spans[i - 1];
    const current = spans[i];
    if (!previous || !current) continue; // 添字は範囲内なので来ない
    gaps.push({
      afterId: previous.to_id,
      beforeId: current.from_id,
      fromMs: previous.to_ms,
      toMs: current.from_ms
    });
  }

  return gaps;
}

/**
 * 最後の区間より後に既知のメッセージがあるなら、その間は「取ったと言えない」。
 *
 * 停止中に流れた分は、復帰後の live メッセージが先に入るのでここに現れる。
 * 区間の隙間 (channelGaps) は前後を区間で挟まれた穴しか拾えないので、
 * 末尾はこちらで別に見る必要がある。追いつきが済めば区間が伸びて消える。
 */
export function channelTailGap(channelId: string): ChannelTailGap | null {
  const spans = listSpans(channelId);
  const last = spans.at(-1);
  if (!last) return null;

  const row = db
    .prepare<[string], { at: number | null }>('SELECT MAX(created_at) AS at FROM messages WHERE channel_id = ? AND deleted = 0')
    .get(channelId);

  if (!row?.at || row.at <= last.to_ms) return null;

  return { afterId: last.to_id, fromMs: last.to_ms, toMs: row.at };
}

export function clearSpans(channelId: string): void {
  db.prepare<[string]>('DELETE FROM channel_spans WHERE channel_id = ?').run(channelId);
}

// 正規表現検索用の regexp()。
//
// 以前はここ (メインスレッド) で1行ごとに評価していた。(a+)+$ のようなパターンが
// 長い発言1件で何十秒も返らず、その間 bot 全体が止まっていた (件数の上限では防げない)。
// いまは search.ts の withRegexGuard が使い捨てのワーカー (regex.ts) で評価し、
// 時間切れならワーカーごと止める。メインの接続の regexp() は名前だけ残して評価を断る
// (うっかり regex: 入りの SQL をメインで流しても、止まる代わりにエラーになる)。
//
// 走査件数の上限はワーカー側が持つ。setRegexBudget は互換のために残してある
// (メインの接続では評価しないので、ここで覚えた値は照合に使われない)。
let regexBudget = Infinity;

export function setRegexBudget(limit: number): void {
  regexBudget = limit;
}

export { RegexBudgetExceeded } from './regex.js';

// 引数の数は以前と同じ2つ (SQLite は関数の引数の数で呼び分ける)
db.function('regexp', { deterministic: true }, (_pattern: unknown, _value: unknown) => {
  throw new Error('regexp() is evaluated only in the archive regex worker (see withRegexGuard in archive/search)');
});

// Discord の関係 (返信・転送・スレッド・埋め込み) は structure_json に構造のまま持つ。
if (!hasColumn('messages', 'structure_json')) {
  db.exec("ALTER TABLE messages ADD COLUMN structure_json TEXT NOT NULL DEFAULT '{}'");
}
// 編集・削除の監査。発言が書き換わる直前の版を残す (変わらない再取り込みでは残さない)。
db.exec(`
  CREATE TABLE IF NOT EXISTS message_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT NOT NULL,
    content TEXT NOT NULL, structure_json TEXT NOT NULL, edited_at INTEGER,
    deleted INTEGER NOT NULL, observed_until INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_message_version ON message_versions(message_id, id);
  CREATE TRIGGER IF NOT EXISTS messages_history_au BEFORE UPDATE ON messages
    WHEN old.content IS NOT new.content OR old.edited_at IS NOT new.edited_at OR old.deleted IS NOT new.deleted
  BEGIN
    INSERT INTO message_versions(message_id, content, structure_json, edited_at, deleted, observed_until)
      VALUES(old.message_id, old.content, old.structure_json, old.edited_at, old.deleted, unixepoch('subsec') * 1000);
  END;
`);

// Older audit rows cannot recover discarded embed fields; retain them from this
// migration onward. Install atomically so concurrent ingestion sees no gap.
db.transaction(() => {
  if (!hasColumn('message_versions', 'extra')) {
    db.exec("ALTER TABLE message_versions ADD COLUMN extra TEXT NOT NULL DEFAULT ''");
  }
  const sql = db.prepare<[], { sql: string | null }>("SELECT sql FROM sqlite_master WHERE name='messages_history_au'").get()?.sql ?? '';
  if (!sql.includes('old.extra')) db.exec(`
    DROP TRIGGER IF EXISTS messages_history_au;
    CREATE TRIGGER messages_history_au BEFORE UPDATE ON messages
    WHEN old.content IS NOT new.content OR old.extra IS NOT new.extra
      OR old.edited_at IS NOT new.edited_at OR old.deleted IS NOT new.deleted
      OR json_remove(old.structure_json, '$.observedAt') IS NOT json_remove(new.structure_json, '$.observedAt')
    BEGIN
      INSERT INTO message_versions(message_id, content, extra, structure_json, edited_at, deleted, observed_until)
      VALUES(old.message_id, old.content, old.extra, old.structure_json, old.edited_at, old.deleted, unixepoch('subsec') * 1000);
    END;
  `);
})();

// アーカイブ自身の小さな状態 (key/value)。いまは「全履歴を最後まで列挙できたか」の
// 記録 (archive-full-coverage:<guild>) だけ。
db.exec('CREATE TABLE IF NOT EXISTS archive_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)');

// Atom の会話記憶 (Writer / Dream / 発言ごとの射影と埋め込み) は廃止した。
// 旧版が messages に張ったトリガーは発言の追加・更新・削除のたびに待ち行列へ
// 書き込み、全履歴の取り込みで書き込みを何倍にもして SQLITE_BUSY を招いていた。
// 先にトリガーを外し (残すと消した表を参照して messages への書き込みが失敗する)、
// 次に待ち行列と作業表を捨てる。何度走っても同じ結果になる。
// memory_writer_calls はここでは消さない: ai/cost.js が費用の台帳へ移してから消す。
const RETIRED_MEMORY_TRIGGERS = [
  'messages_memory_ai', 'messages_memory_au', 'messages_memory_ad',
  'messages_writer_insert', 'messages_writer_update', 'messages_writer_delete',
  'dream_admission_message_update', 'dream_admission_human_reply', 'dream_admission_pin',
  'dream_generation_insert', 'dream_generation_update', 'dream_generation_delete'
];
const RETIRED_MEMORY_INDEXES = ['idx_dream_messages_bot_scope', 'idx_dream_messages_reply_target'];
const RETIRED_MEMORY_TABLES = [
  'memory_pending', 'memory_projection_priority',
  'memory_writer_pending', 'memory_writer_inputs', 'memory_writer_runs',
  'dream_admissions', 'dream_jobs', 'dream_channels', 'dream_message_generations',
  'dream_work', 'dream_work_legacy_queue', 'dream_legacy_promotions',
  'dream_reviews', 'dream_review_legacy_audit', 'dream_review_passes',
  'dream_review_targets', 'dream_semantic_reviews', 'dream_scheduler_migrations'
];
interface RetiredObjects {
  projectionState: boolean;
  triggers: string[];
  indexes: string[];
  tables: string[];
}
{
  const present = (type: string, names: readonly string[]): string[] => names.filter((name) =>
    db.prepare<[string, string]>('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get(type, name) !== undefined);
  const retired = (): RetiredObjects => ({
    projectionState: present('table', ['memory_projection_state']).length > 0,
    triggers: present('trigger', RETIRED_MEMORY_TRIGGERS),
    indexes: present('index', RETIRED_MEMORY_INDEXES),
    tables: present('table', RETIRED_MEMORY_TABLES)
  });
  const pending = (found: RetiredObjects): boolean => found.projectionState
    || found.triggers.length > 0 || found.indexes.length > 0 || found.tables.length > 0;
  // 移行済みなら書き込みロックを取らずに抜ける。中では取り直してから判定する
  // (同じファイルを開く別プロセスが先に済ませていることがある)。
  if (pending(retired())) {
    db.transaction(() => {
      const found = retired();
      for (const name of found.triggers) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
      for (const name of found.indexes) db.exec(`DROP INDEX IF EXISTS ${name}`);
      // 全履歴の列挙記録だけは旧表 (memory_projection_state) から引き継ぐ。
      // 他の行 (seeded-v1 / writer-* など) は Atom の作業状態なので捨てる。
      if (found.projectionState) {
        db.exec(`INSERT INTO archive_state(key, value)
          SELECT key, value FROM memory_projection_state WHERE key LIKE 'archive-full-coverage:%'
          ON CONFLICT(key) DO NOTHING`);
        db.exec('DROP TABLE memory_projection_state');
      }
      for (const name of found.tables) db.exec(`DROP TABLE IF EXISTS ${name}`);
    }).immediate();
  }
}

type UpsertMessageParams = Omit<MessageRecord, 'mentions' | 'reactions' | 'links'>;

const upsertMessageStmt = db.prepare<[UpsertMessageParams]>(`
  INSERT INTO messages (
    message_id, guild_id, channel_id, parent_id, author_id, author_name, is_bot,
    content, extra, created_at, edited_at, reply_to,
    attachment_count, attachment_kinds, embed_count, sticker_count, link_count,
    reaction_count, char_count, pinned, deleted, structure_json
  ) VALUES (
    @message_id, @guild_id, @channel_id, @parent_id, @author_id, @author_name, @is_bot,
    @content, @extra, @created_at, @edited_at, @reply_to,
    @attachment_count, @attachment_kinds, @embed_count, @sticker_count, @link_count,
    @reaction_count, @char_count, @pinned, 0, @structure_json
  )
  ON CONFLICT(message_id) DO UPDATE SET
    guild_id = CASE WHEN messages.guild_id = '' THEN excluded.guild_id ELSE messages.guild_id END,
    author_name = excluded.author_name,
    content = excluded.content,
    extra = excluded.extra,
    edited_at = excluded.edited_at,
    reply_to = excluded.reply_to,
    attachment_count = excluded.attachment_count,
    attachment_kinds = excluded.attachment_kinds,
    embed_count = excluded.embed_count,
    sticker_count = excluded.sticker_count,
    link_count = excluded.link_count,
    reaction_count = excluded.reaction_count,
    char_count = excluded.char_count,
    pinned = excluded.pinned,
    deleted = 0,
    structure_json = excluded.structure_json
`);

const deleteMentionsStmt = db.prepare<[string]>('DELETE FROM message_mentions WHERE message_id = ?');
const insertMentionStmt = db.prepare<[string, string]>('INSERT OR IGNORE INTO message_mentions (message_id, user_id) VALUES (?, ?)');
const deleteReactionsStmt = db.prepare<[string]>('DELETE FROM message_reactions WHERE message_id = ?');
const insertReactionStmt = db.prepare<[string, string, number]>('INSERT OR REPLACE INTO message_reactions (message_id, emoji, count) VALUES (?, ?, ?)');
const deleteReactionUsersStmt = db.prepare<[string, string]>('DELETE FROM message_reaction_users WHERE message_id = ? AND emoji = ?');
const insertReactionUserStmt = db.prepare<[string, string, string]>('INSERT OR IGNORE INTO message_reaction_users (message_id, emoji, user_id) VALUES (?, ?, ?)');
const deleteLinksStmt = db.prepare<[string]>('DELETE FROM message_links WHERE message_id = ?');
const insertLinkStmt = db.prepare<[string, string, string]>('INSERT OR IGNORE INTO message_links (message_id, url, domain) VALUES (?, ?, ?)');

function saveOne(record: MessageRecord): void {
  // 子テーブル向けの配列は名前付きパラメータに渡せないので分離する
  const { mentions = [], reactions = [], links = [], ...row } = record;

  upsertMessageStmt.run({ structure_json: '{}', ...row });

  deleteMentionsStmt.run(row.message_id);
  for (const userId of mentions) {
    insertMentionStmt.run(row.message_id, userId);
  }

  deleteReactionsStmt.run(row.message_id);
  for (const reaction of reactions) {
    insertReactionStmt.run(row.message_id, reaction.emoji, reaction.count);
  }

  deleteLinksStmt.run(row.message_id);
  for (const link of links) {
    insertLinkStmt.run(row.message_id, link.url, link.domain);
  }
}

export const saveMessages = db.transaction((records: readonly MessageRecord[]): number => {
  for (const record of records) {
    saveOne(record);
  }
  return records.length;
});

export function saveMessage(record: MessageRecord): void {
  saveMessages([record]);
}

export function markMessageDeleted(messageId: string): void {
  db.prepare<[string]>('UPDATE messages SET deleted = 1 WHERE message_id = ?').run(messageId);
}

export function replaceReactions(messageId: string, reactions: readonly ReactionRecord[]): void {
  const total = reactions.reduce((sum, reaction) => sum + reaction.count, 0);
  // users を渡してきた絵文字だけ入れ替える。渡していない絵文字の記録は残す
  // (取れなかった/上限を超えたぶんを消すと、記録が「無い」に化ける)。
  const withUsers = reactions.flatMap((reaction) => (Array.isArray(reaction.users) ? [{ emoji: reaction.emoji, users: reaction.users }] : []));

  db.transaction(() => {
    deleteReactionsStmt.run(messageId);
    for (const reaction of reactions) {
      insertReactionStmt.run(messageId, reaction.emoji, reaction.count);
    }

    for (const reaction of withUsers) {
      deleteReactionUsersStmt.run(messageId, reaction.emoji);
      for (const userId of reaction.users) {
        insertReactionUserStmt.run(messageId, reaction.emoji, userId);
      }
    }

    db.prepare<[number, string]>('UPDATE messages SET reaction_count = ? WHERE message_id = ?').run(total, messageId);
  })();
}

/** そのメッセージに誰が何を押したか。記録が無ければ空。 */
export function reactionUsers(messageId: string | number): { emoji: string; user_id: string }[] {
  return db
    .prepare<[string], { emoji: string; user_id: string }>('SELECT emoji, user_id FROM message_reaction_users WHERE message_id = ?')
    .all(String(messageId));
}

export function upsertChannel(channel: ChannelInput): void {
  db.prepare<[Required<ChannelInput>]>(`
    INSERT INTO channels (channel_id, guild_id, parent_id, name, type, is_thread, is_private, applied_tags, topic, updated_at)
    VALUES (@channel_id, @guild_id, @parent_id, @name, @type, @is_thread, @is_private, @applied_tags, @topic, @updated_at)
    ON CONFLICT(channel_id) DO UPDATE SET
      guild_id = excluded.guild_id,
      parent_id = excluded.parent_id,
      name = excluded.name,
      type = excluded.type,
      is_thread = excluded.is_thread,
      is_private = excluded.is_private,
      applied_tags = excluded.applied_tags,
      topic = excluded.topic,
      updated_at = excluded.updated_at
  `).run({ updated_at: Date.now(), applied_tags: '', topic: '', ...channel });
}

export function getChannelState(channelId: string): ChannelRow | undefined {
  return db.prepare<[string], ChannelRow>('SELECT * FROM channels WHERE channel_id = ?').get(channelId);
}

export function updateChannelState(channelId: string, patch: ChannelStatePatch): void {
  const keys = patchKeys(patch, CHANNEL_STATE_COLUMNS, 'channels');
  if (keys.length === 0) return;

  const assignments = keys.map((key) => `${key} = @${key}`).join(', ');
  db.prepare<[ChannelStatePatch & { channel_id: string; updated_at: number }]>(
    `UPDATE channels SET ${assignments}, updated_at = @updated_at WHERE channel_id = @channel_id`
  ).run({ ...patch, channel_id: channelId, updated_at: Date.now() });
}

export function listChannelStates(guildId: string): ChannelRow[] {
  return db.prepare<[string], ChannelRow>('SELECT * FROM channels WHERE guild_id = ? ORDER BY message_count DESC').all(guildId);
}

export function getGuildState(guildId: string): GuildIndexStateRow | undefined {
  return db.prepare<[string], GuildIndexStateRow>('SELECT * FROM guild_index_state WHERE guild_id = ?').get(guildId);
}

export function setGuildState(guildId: string, patch: GuildStatePatch): void {
  db.prepare<[string]>('INSERT OR IGNORE INTO guild_index_state (guild_id) VALUES (?)').run(guildId);

  const keys = patchKeys(patch, GUILD_STATE_COLUMNS, 'guild_index_state');
  if (keys.length === 0) return;

  const assignments = keys.map((key) => `${key} = @${key}`).join(', ');
  db.prepare<[GuildStatePatch & { guild_id: string }]>(`UPDATE guild_index_state SET ${assignments} WHERE guild_id = @guild_id`)
    .run({ ...patch, guild_id: guildId });
}

export function isGuildIndexed(guildId: string): boolean {
  return Boolean(getGuildState(guildId));
}

/** COUNT(*) / SUM は必ず1行返るが、型の上では無い場合もあるので 0 に倒す。 */
function countOf(row: CountRow | undefined): number {
  return row?.count ?? 0;
}

export function countMessages(guildId: string): number {
  return countOf(db.prepare<[string], CountRow>('SELECT COUNT(*) AS count FROM messages WHERE guild_id = ?').get(guildId));
}

/**
 * サーバー全体の発言数の概数。チャンネルごとの message_count の合計で、
 * 取り込みジョブが終わった時点の値 (ジョブの間に来た live 発言は次の更新まで入らない)。
 * countMessages は messages の全行を数えるので、100万件では状態表示に使えない。
 */
export function approximateMessageCount(guildId: string): number {
  return countOf(db.prepare<[string], CountRow>('SELECT COALESCE(SUM(message_count), 0) AS count FROM channels WHERE guild_id = ?')
    .get(guildId));
}

export function countChannelMessages(channelId: string): number {
  return countOf(db.prepare<[string], CountRow>('SELECT COUNT(*) AS count FROM messages WHERE channel_id = ?').get(channelId));
}

export function getMessageById(messageId: string): MessageRow | undefined {
  return db.prepare<[string], MessageRow>('SELECT * FROM messages WHERE message_id = ?').get(messageId);
}

export function purgeGuild(guildId: string): void {
  db.transaction(() => {
    db.prepare<[string]>(`
      DELETE FROM message_mentions WHERE message_id IN (SELECT message_id FROM messages WHERE guild_id = ?)
    `).run(guildId);
    db.prepare<[string]>(`
      DELETE FROM message_reactions WHERE message_id IN (SELECT message_id FROM messages WHERE guild_id = ?)
    `).run(guildId);
    db.prepare<[string]>(`
      DELETE FROM message_links WHERE message_id IN (SELECT message_id FROM messages WHERE guild_id = ?)
    `).run(guildId);
    db.prepare<[string]>(`
      DELETE FROM channel_spans WHERE channel_id IN (SELECT channel_id FROM channels WHERE guild_id = ?)
    `).run(guildId);
    // ベクトルは messages_vec_ad トリガで連鎖して消える
    db.prepare<[string]>('DELETE FROM messages WHERE guild_id = ?').run(guildId);
    db.prepare<[string]>('DELETE FROM channels WHERE guild_id = ?').run(guildId);
    db.prepare<[string]>('DELETE FROM guild_index_state WHERE guild_id = ?').run(guildId);
    db.prepare<[string]>('DELETE FROM embed_state WHERE guild_id = ?').run(guildId);
  })();
}
