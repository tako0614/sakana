import type { ToolDefinition } from '../../shared/ai/types.js';
import { db as archive } from '../../archive/lib/db.js';
import type { MessageRow } from '../../archive/lib/types.js';
import { formatMessageLines, fromArchiveRow, type FormatOptions, type RefTable } from '../../vex-bot/agent/format.js';
import {
  topLevels, episodesFor, getEpisode, getNode, hasTree, linkedPages, listChildren, loadPublicChannels, nameOf,
  normalizePath, searchEpisodes, searchNodes, sharedEpisodes, type MemoryNode
} from './store.js';
import { headingsOf, sectionOf } from './chunks.js';
import { meaningLines } from './recall.js';
import { scopeAllows, type ChannelScope, type QuoteFilter } from './types.js';
import { meaningOf, type Meaning } from './vectors.js';

// 会話 agent から見た記憶。根は system に常駐させ (毎回同じ文面なのでキャッシュが効く)、
// それより下は memory ツールでたどる: ページ → つながったページ / 関わった出来事 → 根拠の発言。
// 記憶 (要約とページ) は公開チャンネルと管理者が入れたチャンネルから作っていて、そのサーバーの誰に見せてもよい。
// 根拠の発言 (原文) は開くときにもう一度、いま読んでよいチャンネルかどうかを確かめ、
// 依頼した人の範囲 (channelScope / canQuote) が渡されていれば、その人が見られないチャンネルのものは出さない。

const BODY_CHARS = 6000;
const ROOT_PROMPT_CHARS = 2600;
const TZ_MS = 9 * 3_600_000;
const day = (ms: number): string => new Date(ms + TZ_MS).toISOString().slice(0, 10);
const minute = (ms: number): string => new Date(ms + TZ_MS).toISOString().slice(5, 16).replace('T', ' ');

/** 根拠の発言に振る引用番号の表 (agent の RefTable)。add は番号を返す。 */
export interface MemoryRefTable {
  add(entry: {
    guildId: string; channelId: string; channelName: string; messageId: string; authorId: string; authorName: string;
    content: string; createdAt: number;
  }): number | null | undefined;
}

/**
 * memory ツールを呼ぶ文脈。
 *   refs:         agent の RefTable。根拠の発言に引用番号を振る
 *   channelScope: 依頼した人が読めるチャンネル (agent の ctx.channelScope = getChannelScope(guild, member))。
 *                 渡すと、その人が見られないチャンネルの根拠の発言 (本文・引用番号) を出さない
 *   canQuote:     同じ判定を関数で渡す (/memory episode は見ている人の権限で判定する)
 * どちらも無ければ、記憶に入れたチャンネル全部の原文を出す (builder の CLI など、運用者が読むとき)。
 */
export interface MemoryToolContext {
  guildId: string;
  /** Optional read-only archive selected by an editor/runtime; defaults to the bot archive. */
  sourceArchive?: typeof archive;
  /** Optional editor boundary for page and episode projections. */
  allowPage?: (path: string) => boolean;
  allowEpisode?: (id: number) => boolean;
  /** Extra editor boundary for vector results; built-in page/episode limits still apply afterward. */
  filterMeaning?: (result: Meaning) => Meaning;
  allowClaim?: (id: number) => boolean;
  allowChunk?: (chunk: Meaning['chunks'][number]) => boolean;
  /** V3-only, verified current source IDs by paragraph. */
  pageSources?: (path: string) => Array<{ paragraphOrd: number; messageIds: string[] }>;
  refs?: MemoryRefTable | null;
  channelScope?: ChannelScope | null;
  canQuote?: QuoteFilter | null;
  /** Internal agent presentation for Vex. The public /memory command uses runMemoryTool without this. */
  discordPresentation?: Pick<FormatOptions, 'selfId' | 'resolveDisplay'> & { refs: RefTable };
}

/** モデル (または /memory) が渡す引数。どれも文字列のはずだが確かめてから使う。 */
export interface MemoryToolArgs {
  path?: unknown;
  with?: unknown;
  query?: unknown;
  episode?: unknown;
  section?: unknown;
}

export const memoryToolDefinition: ToolDefinition = {
  type: 'function',
  function: {
    name: 'memory',
    description: '記憶 (このサーバーの過去ログを整理したもの) を読む。path でページ (説明・子・本文内リンク・出来事)、'
      + 'path と section でページの中の1つの節だけ、path と with で2つが両方関わった出来事、query で検索、'
      + 'episode で出来事と根拠の発言 (引用番号つき) を開く。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '例: people/たこ。空なら根' },
        section: { type: 'string', description: 'path のページの中の節の見出し (想起の § のあと)。その節だけ開く' },
        with: { type: 'string', description: 'path と一緒に関わったページ' },
        query: { type: 'string', description: '探す語 (スペース区切り)' },
        episode: { type: 'string', description: '出来事の番号。例: e12' }
      }
    }
  }
};

export function hasMemory(guildId: string): boolean {
  try { return hasTree(guildId); } catch { return false; }
}

const episodeLine = (episode: { id: number; kind: string; title: string; at_ms: number }): string =>
  `e${episode.id} ${day(episode.at_ms)}${episode.kind ? ` [${episode.kind}]` : ''} ${episode.title}`;

/** ページの中の1つの節だけ開く。長いページを丸ごと読まずに、見つかった話の周りだけ読める。 */
function openSection(ctx: MemoryToolContext, node: MemoryNode, section: string): string {
  const head = `# ${node.path} § ${section}${node.summary ? ` — ${node.summary}` : ''}`;
  const text = sectionOf(node.body, section) ?? (section === '新しい知識' && node.pending ? node.pending.trim() : sectionOf(node.pending, section));
  if (!text) {
    const headings = [...headingsOf(node.body), ...(node.pending ? ['新しい知識'] : [])];
    return [head, `節「${section}」はありません。`, ...(headings.length ? [`節: ${headings.join(' / ')}`] : []), 'section を外すとページ全体を開けます。'].join('\n');
  }
  return [pageReferences(ctx, head), pageReferences(ctx, text.length > BODY_CHARS ? `${text.slice(0, BODY_CHARS)}\n…(以下略)` : text),
    ...paragraphLinks(ctx, node.path), '', 'ページ全体は section を外して開く。根拠は [e番号] を episode で開く。'].join('\n');
}

/** Keep exact source coordinates beside a V3 article, compact enough for a tool result. */
function paragraphLinks(ctx: MemoryToolContext, path: string): string[] {
  if (!ctx.pageSources) return [];
  const sourceArchive = ctx.sourceArchive ?? archive;
  const verified = ctx.pageSources(path);
  const ids = [...new Set(verified.flatMap((part) => part.messageIds))];
  if (!ids.length) return [];
  const rows = new Map<string, { channel_id: string }>();
  for (let i = 0; i < ids.length; i += 400) {
    const part = ids.slice(i, i + 400);
    const found = sourceArchive.prepare(`SELECT message_id, channel_id FROM messages WHERE guild_id = ? AND deleted = 0
      AND message_id IN (${part.map(() => '?').join(',')})`).all(ctx.guildId, ...part) as Array<{ message_id: string; channel_id: string }>;
    for (const row of found) rows.set(row.message_id, row);
  }
  const lines = verified.map((part, index) => {
    const links = part.messageIds.slice(0, 3).flatMap((id) => {
      const row = rows.get(id);
      return row && quotable(ctx, row.channel_id)
        ? [`[↗](https://discord.com/channels/${ctx.guildId}/${row.channel_id}/${id})`] : [];
    });
    return links.length ? `¶${index + 1} ${links.join(' ')}` : '';
  }).filter(Boolean);
  return lines.length ? [`段落の原文: ${lines.join(' · ')}`] : [];
}

/** Hide a page reference when the caller's editor boundary excludes its target. */
function pageReferences(ctx: MemoryToolContext, text: string): string {
  return text
    .replace(/\[\[([^\]\n]+?)\]\]/g, (whole, inner: string) => {
    const [path = ''] = inner.split('|', 2);
    const target = path.trim().replace(/^\/+|\/+$/g, '');
    return ctx.allowPage && !ctx.allowPage(target) ? '記憶のページ' : whole;
    })
    .replace(/\[e(\d+)\]/g, (whole, rawId: string) => {
      const id = Number(rawId);
      return ctx.allowEpisode && !ctx.allowEpisode(id) ? '' : whole;
    });
}

function openPage(ctx: MemoryToolContext, node: MemoryNode): string {
  const guildId = ctx.guildId;
  const lines = [`# ${node.path || '(根)'}${node.summary ? ` — ${node.summary}` : ''}`];
  if (node.aliases.length) lines.push(`別名: ${node.aliases.join(', ')}`);
  if (node.first_at) {
    const from = day(node.first_at).slice(0, 7);
    const to = day(node.last_at ?? node.first_at).slice(0, 7);
    lines.push(`期間: ${from === to ? from : `${from}〜${to}`}`);
  }
  if (node.body) lines.push('', pageReferences(ctx, node.body.length > BODY_CHARS ? `${node.body.slice(0, BODY_CHARS)}\n…(以下略)` : node.body), ...paragraphLinks(ctx, node.path));
  // 長いページ (v2 の人物の子ページは時期ごとの節で数十万字になる) は頭しか見えないので、節の一覧を添えて section で開けるようにする
  if (node.body.length > BODY_CHARS) {
    const headings = headingsOf(node.body);
    if (headings.length) lines.push('', `節 (section で 1 つずつ開ける): ${headings.slice(0, 60).join(' / ')}${headings.length > 60 ? ` …ほか ${headings.length - 60} 件` : ''}`);
  }
  if (node.pending) lines.push('', 'まだ本文に統合していない新しい知識:', pageReferences(ctx, node.pending.trim().split('\n').slice(0, 20).join('\n')));

  const children = listChildren(guildId, node.path, ctx.allowPage ? 1000 : 200).filter((child) => !ctx.allowPage || ctx.allowPage(child.path));
  if (children.length) {
    lines.push('', `子ページ${children.length > 40 ? ' (重い順に40件)' : ''}:`);
    for (const child of children.slice(0, 40)) {
      lines.push(`- [[${child.path}]] ${child.summary || ''}${child.children ? ` [子${child.children}]` : ''}`.trimEnd());
    }
  }
  const legacyLinks = node.path ? linkedPages(guildId, node.path, 8).filter((link) => !ctx.allowPage || ctx.allowPage(link.path)) : [];
  if (legacyLinks.length) lines.push('', `つながり: ${legacyLinks.map((link) => `[[${link.path}]]`).join(' ')}`);
  const episodes = episodesFor(guildId, node.path, ctx.allowEpisode ? 1000 : 100).filter((episode) => !ctx.allowEpisode || ctx.allowEpisode(episode.id)).slice(0, 8);
  if (episodes.length) {
    lines.push('', '関わった出来事 (重要・新しい順。episode で根拠を開ける):', ...episodes.map((episode) => `- ${episodeLine(episode)}`));
  }
  if (!node.body && !node.pending && children.length === 0) lines.push('', '(まだ中身がありません)');
  return lines.join('\n');
}

interface SourceRow extends MessageRow {
  channel_name: string | null;
}

/** 依頼した人にこのチャンネルの原文を見せてよいか (範囲が渡されていなければ見せる)。 */
function quotable(ctx: MemoryToolContext, channelId: string): boolean {
  if (ctx.channelScope && !scopeAllows(channelId, ctx.channelScope)) return false;
  if (ctx.canQuote && !ctx.canQuote(channelId)) return false;
  return true;
}

function openEpisode(ctx: MemoryToolContext, id: number): string {
  if (ctx.allowEpisode && !ctx.allowEpisode(id)) return `出来事 e${id} はありません。`;
  const episode = getEpisode(ctx.guildId, id);
  if (!episode) return `出来事 e${id} はありません。`;
  const sourceArchive = ctx.sourceArchive ?? archive;
  const channel = sourceArchive.prepare<[string], { name: string }>('SELECT name FROM channels WHERE channel_id = ?').get(episode.channel_id);
  const lines = [
    `e${episode.id} ${day(episode.at_ms)} #${channel?.name ?? episode.channel_id}${episode.kind ? ` [${episode.kind}]` : ''} — ${episode.title}`,
    episode.summary,
    `関わり: ${episode.nodes.filter((path) => !ctx.allowPage || ctx.allowPage(path)).map((path) => `[[${path}]]`).join(' ') || '-'}`
  ];
  const before = episode.before.filter((item) => !ctx.allowEpisode || ctx.allowEpisode(item.id));
  const after = episode.after.filter((item) => !ctx.allowEpisode || ctx.allowEpisode(item.id));
  if (before.length) lines.push(`前の出来事: ${before.map(episodeLine).join(' / ')}`);
  if (after.length) lines.push(`後の出来事: ${after.map(episodeLine).join(' / ')}`);

  // 根拠の発言。いま読んでよいチャンネルで、消されていないものだけ。依頼した人が見られないチャンネルのものは省く
  const open = new Set(loadPublicChannels(ctx.guildId)?.channelIds ?? []);
  const ids = [...new Set([...(episode.highlights ?? []), ...episode.sources])].slice(0, 12);
  const rows = ids.length ? sourceArchive.prepare<string[], SourceRow>(`
    SELECT m.*, c.name AS channel_name
    FROM messages m LEFT JOIN channels c ON c.channel_id = m.channel_id
    WHERE m.guild_id = ? AND m.message_id IN (${ids.map(() => '?').join(',')}) AND m.deleted = 0 ORDER BY m.created_at, m.message_id
  `).all(ctx.guildId, ...ids) : [];
  const readable = rows.filter((row) => open.has(row.channel_id));
  const visible = readable.filter((row) => quotable(ctx, row.channel_id));
  const hidden = readable.length - visible.length;
  if (visible.length === 0) {
    lines.push(hidden ? '根拠の発言: (見られないチャンネルの発言は省きました)' : '根拠の発言: (消されたか、非公開になって開けません)');
  } else {
    const highlighted = new Set(episode.highlights ?? []);
    lines.push('根拠の発言 (★ は決め台詞として残したもの):');
    if (ctx.discordPresentation) {
      // Vex の元発言は会話順で読ませ、強調は注記で添える。
      const messages = visible.map((row) => fromArchiveRow(row, row.channel_name ?? row.channel_id));
      lines.push(formatMessageLines(messages, {
        ...ctx.discordPresentation,
        showChannel: true,
        bodyChars: 300,
        tailOf: (message) => highlighted.has(message.messageId) ? '★ 決め台詞として残した発言' : null
      }));
    } else {
      visible.sort((a, b) => Number(highlighted.has(b.message_id)) - Number(highlighted.has(a.message_id)) || a.created_at - b.created_at);
      for (const row of visible) {
        const ref = ctx.refs?.add({
          guildId: ctx.guildId, channelId: row.channel_id, channelName: row.channel_name ?? row.channel_id,
          messageId: row.message_id, authorId: row.author_id, authorName: row.author_name,
          content: row.content, createdAt: row.created_at
        });
        const text = row.content.replace(/\s*\n\s*/g, ' / ').slice(0, 300);
        lines.push(`${highlighted.has(row.message_id) ? '★ ' : ''}${ref ? `${ref}) ` : ''}${minute(row.created_at)} ${row.author_name}: ${text}`);
      }
    }
    if (hidden) lines.push('(見られないチャンネルの発言は省きました)');
  }
  return lines.join('\n');
}

/**
 * ctx: { guildId, refs?, channelScope?, canQuote? } (MemoryToolContext)。
 * agent から呼ぶときは channelScope に依頼した人の ctx.channelScope を渡す (見られないチャンネルの原文を出さない)。
 */
export function runMemoryTool(ctx: MemoryToolContext, args: MemoryToolArgs = {}): string {
  const guildId = ctx.guildId;
  const episodeId = Number(String(args.episode ?? '').trim().replace(/^e/i, ''));
  if (args.episode && Number.isInteger(episodeId)) return openEpisode(ctx, episodeId);

  const query = String(args.query ?? '').trim();
  if (query) {
    const pages = searchNodes(guildId, query, ctx.allowPage ? 512 : 30).filter((row) => !ctx.allowPage || ctx.allowPage(row.path)).slice(0, 6);
    const episodes = searchEpisodes(guildId, query, ctx.allowEpisode ? 512 : 30).filter((row) => !ctx.allowEpisode || ctx.allowEpisode(row.id)).slice(0, 6);
    if (!pages.length && !episodes.length) return `記憶に「${query}」は見つかりませんでした。原文は search で探せます。`;
    return [
      ...(pages.length ? ['ページ:', ...pages.map((row) => `- [[${row.path}]] ${row.summary || ''}${row.snippet ? `\n  ${row.snippet.replace(/\n/g, ' ')}` : ''}`)] : []),
      ...(episodes.length ? ['出来事:', ...episodes.map((row) => `- ${episodeLine(row)}: ${row.summary.slice(0, 120)}`)] : [])
    ].join('\n');
  }

  const path = String(args.path ?? '').replace(/^\[\[|\]\]$/g, '').replace(/^\/+|\/+$/g, '').trim();
  const node = getNode(guildId, path) ?? (path ? getNode(guildId, normalizePath(path) ?? '') : null);
  if (!node || (path && !node.path) || (ctx.allowPage && !ctx.allowPage(node.path))) {
    const guess = searchNodes(guildId, nameOf(path), ctx.allowPage ? 512 : 20).filter((row) => !ctx.allowPage || ctx.allowPage(row.path)).slice(0, 5);
    return [`ページ ${path} はありません。`, ...(guess.length ? ['近いもの:', ...guess.map((row) => `- [[${row.path}]] ${row.summary || ''}`)] : [])].join('\n');
  }

  const section = String(args.section ?? '').trim();
  const other = String(args.with ?? '').replace(/^\[\[|\]\]$/g, '').trim();
  if (section && !other) return openSection(ctx, node, section);
  if (other) {
    const target = getNode(guildId, other) ?? getNode(guildId, normalizePath(other) ?? '');
    if (!target || (ctx.allowPage && !ctx.allowPage(target.path))) return `ページ ${other} はありません。`;
    const shared = sharedEpisodes(guildId, node.path, target.path, ctx.allowEpisode ? 1000 : 50).filter((episode) => !ctx.allowEpisode || ctx.allowEpisode(episode.id)).slice(0, 15);
    if (!shared.length) return `[[${node.path}]] と [[${target.path}]] が両方関わった出来事は記録にありません。`;
    return [`[[${node.path}]] と [[${target.path}]] が両方関わった出来事 (古い順):`,
      ...shared.map((episode) => `- ${episodeLine(episode)}: ${episode.summary.slice(0, 160)}`)].join('\n');
  }
  return openPage(ctx, node);
}

/**
 * runMemoryTool に、意味の近い記憶を足したもの (agent が使う)。query のときだけ。
 * 言葉が一致しなくても (「レビューを飛ばした」→ ダブスタのページ) 近い話に届くようにする。
 * 埋め込みが間に合わない・ベクトルが無いときは runMemoryTool の結果そのまま。
 */
export async function runMemoryToolWithMeaning(ctx: MemoryToolContext, args: MemoryToolArgs = {}): Promise<string> {
  const base = runMemoryTool(ctx, args);
  const query = String(args.query ?? '').trim();
  if (!query || args.episode) return base;
  const rawMeaning = await meaningOf(ctx.guildId, query, { nodeLimit: 12, episodeLimit: 12, chunkLimit: 16, timeoutMs: 3000,
    ...(ctx.allowPage && ctx.allowEpisode && ctx.allowClaim && ctx.allowChunk
      ? { scope: { allowPage: ctx.allowPage, allowEpisode: ctx.allowEpisode, allowClaim: ctx.allowClaim, allowChunk: ctx.allowChunk } } : {}) });
  if (!rawMeaning) return base;
  const editedMeaning = ctx.filterMeaning ? ctx.filterMeaning(rawMeaning) : rawMeaning;
  const meaning: Meaning = {
    nodes: editedMeaning.nodes.filter((node) => !ctx.allowPage || ctx.allowPage(node.path)).slice(0, 3),
    episodes: editedMeaning.episodes.filter((episode) => !ctx.allowEpisode || ctx.allowEpisode(episode.id)).slice(0, 3),
    chunks: editedMeaning.chunks.filter((chunk) => (!ctx.allowPage || ctx.allowPage(chunk.path))
      && (!ctx.allowEpisode || chunk.episodeIds.every((id) => ctx.allowEpisode?.(id) ?? true))).slice(0, 4)
  };
  // すでに言葉の検索で出たものは繰り返さない
  const fresh: Meaning = {
    nodes: meaning.nodes.filter((node) => !base.includes(`[[${node.path}]]`)),
    episodes: meaning.episodes.filter((episode) => !new RegExp(`(^|\\s)e${episode.id}\\s`).test(base)),
    // 断片はページの中の具体的な話なので、ページが言葉の検索に出ていても出す
    chunks: meaning.chunks
  };
  const lines = meaningLines(fresh, 1200);
  if (lines.length === 0) return base;
  const notFound = base.startsWith('記憶に「');
  return [notFound ? '' : base, '意味が近い記憶 (言葉は一致しないが、話が似ている):', ...lines].filter((line) => line !== '').join('\n');
}

/**
 * system に入れる根。概要と、最上位ごとの重いページの名前だけ。記憶が無ければ空文字。
 * 長さは固定上限で切るので、記憶が育っても毎回の入力は増えない。
 */
export function memoryRootPrompt(guildId: string, scope?: Pick<MemoryToolContext, 'allowPage' | 'allowEpisode'>): string {
  if (!hasMemory(guildId)) return '';
  const root = getNode(guildId, '');
  const lines = !scope && root?.body ? [root.body, ''] : [];
  for (const top of topLevels(guildId)) {
    const children = listChildren(guildId, top, scope?.allowPage ? 1000 : 30).filter((child) => !scope?.allowPage || scope.allowPage(child.path)).slice(0, 30);
    if (children.length === 0) continue;
    let line = `- ${top}/ (${children.length >= 30 ? '30+' : children.length}):`;
    for (const child of children) {
      const name = ` ${nameOf(child.path)},`;
      if (line.length + name.length > 260) { line += ' …'; break; }
      line += name;
    }
    lines.push(line.replace(/,$/, ''));
  }
  const quoted = lines.join('\n').split('\n').map((line) => `> ${line}`).join('\n');
  const text = `## 記憶の目次（参照資料）\n${quoted}`;
  return text.length > ROOT_PROMPT_CHARS ? `${text.slice(0, ROOT_PROMPT_CHARS)}…` : text;
}
