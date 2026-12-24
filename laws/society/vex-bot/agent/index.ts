// メンションで呼ばれる AI エージェント。
//
//   @bot この議論まとめて
//   @bot どっちが正しい？        (口論しているメッセージにリプライしつつ)
//   @bot たこが前に言ってた実装方針どこ？
//
// 呼ばれた時点で直近の会話を渡してしまうので、多くの場合ツールを1回も呼ばずに答える。

import { DEFAULT_AGENT_ENGINE, agentModelFor, isAgentEngine } from './engines.js';
import {
  AttachmentBuilder,
  ChannelType,
  MessageReferenceType,
  type AnyThreadChannel,
  type Client,
  type GuildMember,
  type Message,
  type MessageMentionOptions,
  type MessageReplyOptions
} from 'discord.js';
import { canBotAttach, canBotSpeak, canManageIndex, getChannelScope, getPublicChannelScope } from '../../archive/lib/permissions.js';
import { memoryReader } from '../../memory-wiki/lib/recall.js';
import { citeControl } from '../../memory-wiki/lib/explore.js';
import { getEpisode, getNode, nameOf } from '../../memory-wiki/lib/store.js';
import type { AgentMemory } from '../../shared/ai/runtime.js';
import { db as archiveDb } from '../../archive/lib/db.js';
import { isChannelAllowed } from '../../archive/lib/search.js';
import { isSelfHosted } from '../mimic/client.js';
import { engineFor } from '../mimic/prefs.js';
import { handleMimicRequest } from '../mimic/respond.js';
import { isBareAck } from './ack.js';
import { governance, type GovernanceReservation } from './boundary.js';
import { closeBrowserSandbox } from './browser.js';
import { failureNotice } from './failure.js';
import { stripAddressNarration } from './narration.js';
import { countsAsLookup, lookupGuard } from './lookup.js';
import { softenUnverifiedQuotes } from './quotes.js';
import { dropRestartedAnswer } from './repeat.js';
import { agentConfig, agentEnabled } from './config.js';
import {
  CHAT_REPLY_CHARS,
  RefTable,
  chunkForDiscord,
  clipChatReply,
  expandCitationsDetailed,
  fromDiscordMessage
} from './format.js';
import { hasUnifiedSocietyAiBridge, runAgent } from './llm.js';
import { buildSystemPrompt, buildUserContent } from './prompt.js';
import { ragExecutionId } from './rag.js';
import {
  finalizeCall,
  getTunable,
  isAgentBanned,
  isAgentReply,
  recordToolCalls,
  costOf,
  releaseCall,
  remainingFor,
  rememberAgentReply,
  reserveCall,
  usdToBudget,
  weighCost,
  type Reservation,
  type TokenUsage
} from './ratelimit.js';
import { SilentIndicator, ThinkingIndicator, isIndicatorMessage, toolLabel, type Indicator } from './thinking.js';
import type { AmbientJoin } from '../vex/ambient.js';
import { isBareNameCall, nameHandling } from '../vex/call.js';
import { vexConfig } from '../vex/config.js';
import { AMBIENT_HINT, CONTINUE_HINT, isPassAnswer } from '../vex/pass.js';
import { articleConversationContext, buildToolset } from './tools.js';
import {
  errorCode,
  errorMessage,
  type AgentContext,
  type AgentMessage,
  type ReferenceState,
  type ReplyChain
} from './types.js';

// 本文中のメンション (@everyone / @here / ロール / ユーザー) は一切通知にしない。
// ユーザーやモデルの文章がそのまま届く場所なので、parse を空にして明示する。
const NO_MENTIONS: MessageMentionOptions = { parse: [], repliedUser: false };

/** 自発参加の費用を数える利用者 ID。人の ID と衝突しない。 */
const AMBIENT_PAYER = 'vex-ambient';

// 回答の1通目だけ、聞いた人に通知を出す。
//
// 全部 NO_MENTIONS にしていたので、30〜60秒待たされた挙句リプライの ping が
// 飛ばず、答えが返ったことに気付けなかった。本文中のメンションは引き続き無効
// (`parse: []`)。誤爆を防ぐのはそちらの役目で、返信先への通知とは別の話。
const PING_ASKER: MessageMentionOptions = { parse: [], repliedUser: true };

// bot が出す定型文の先頭。回答ではないので、次の実行の背景に混ぜない。
// 金額と時刻が可変なので前方一致で見る。
const NOTICE_BUSY = 'いま処理が立て込んでいます';
const NOTICE_USER_LIMIT = '使用量の上限に達しました';
const NOTICE_GLOBAL_LIMIT = 'サーバー全体の使用量の上限に達しました';
const NOTICE_ERROR = 'エージェントの実行に失敗しました';

const NOTICE_HEADS = [NOTICE_BUSY, NOTICE_USER_LIMIT, NOTICE_GLOBAL_LIMIT, NOTICE_ERROR];

/** 1つの Discord 入力を指す4つの ID。 */
export interface ChatRunIdentity {
  guildId: string | null | undefined;
  channelId: string | null | undefined;
  memberId: string | null | undefined;
  messageId: string | null | undefined;
}

export function chatRunId({ guildId, channelId, memberId, messageId }: ChatRunIdentity): string {
  const identity = [guildId, channelId, memberId, messageId].map((value) => String(value ?? '').trim());
  if (identity.some((value) => !value)) throw new Error('Chat run identity requires guild, channel, member and message IDs');
  return `discord-chat:${JSON.stringify(identity)}`;
}

/**
 * その発言が bot の出した定型文か。直近の会話に混ぜないために使う。
 *
 * 経過表示と同じ理由。混ぜると「上限に達しました」が `←自分の発言` として
 * 次の実行の材料になり、モデルが自分の断り文を会話の一部として読む。
 */
export function isAgentNotice(
  message: { authorId?: string; content?: string } | null | undefined,
  selfId: string | null | undefined
): boolean {
  if (!selfId || message?.authorId !== selfId) return false;

  const content = String(message.content ?? '');
  return NOTICE_HEADS.some((head) => content.startsWith(head));
}

// エージェントが投稿した回答の ID。これへのリプライだけを会話の続きとして扱う。
// リプライ元をいちいち fetch すると返信のたびに API を1回叩くので、
// 自分が送ったものを覚えておいて突き合わせる。メモリは速い経路で、実体は DB
// (再起動を挟んでも続けられるように)。
const OWN_REPLY_LIMIT = 500;
const ownReplies = new Set<string>();

function rememberOwnReply(messageId: string | null | undefined, callId?: number): void {
  if (!messageId) return;

  ownReplies.add(messageId);
  // 古いものから落とす (Set は挿入順を保つ)
  for (const oldest of ownReplies) {
    if (ownReplies.size <= OWN_REPLY_LIMIT) break;
    ownReplies.delete(oldest);
  }

  rememberAgentReply(messageId, callId ?? null);
}

/**
 * 入口は2つ。
 *   1. bot への直接メンション
 *   2. エージェントの「回答」へのリプライ (会話の続き)
 *
 * 2 は回答だけ。以前は「bot が書いたメッセージなら続き」と見なす保険を入れていて
 * (再起動でメモリの一覧が消えるため)、経過表示・ウェルカム・上限の断り文・エラー文への
 * リプライでも起動していた。回答の ID を DB に持つことで保険が要らなくなった。
 *
 * @everyone / ロールメンション / リプライの自動メンションでは起動しない。
 */
export function isAgentRequest(message: Message, client: Client): boolean {
  if (!agentEnabled && !hasUnifiedSocietyAiBridge()) return false;
  // bot / webhook の発言では起動しない。自分の回答への返信で自分が起動する輪を作らないため。
  if (!message.guildId || message.author?.bot || message.webhookId) return false;
  if (!client.user) return false;
  // /agentban で使えなくされた人には応えない (メッセージも出さない。上限と違い、運営の判断なので理由は本人に返さない)
  if (isAgentBanned(message.guildId, message.author?.id)) return false;

  const mentioned = message.mentions.has(client.user, {
    ignoreDirect: false,
    ignoreRoles: true,
    ignoreEveryone: true,
    ignoreRepliedUser: true
  });

  if (mentioned) return true;

  // 呼び名が出た発言をメンション扱いにする設定 (VEX_CALL=mention)。相槌でも答える。
  // judge の設定では確定にしない (判定モデルが文脈で決める: src/vex/ambient.ts)
  if (nameHandling(message.content, vexConfig) === 'mention') return true;

  const repliedTo = message.reference?.messageId;
  if (!repliedTo) return false;

  if (!ownReplies.has(repliedTo) && !isAgentReply(repliedTo)) return false;

  // 相槌には反応しない。「ありがとう」のたびに直近30件を積み直して
  // 1回ぶん払うのは高すぎる。メンションは上で通してあるので、明示的に
  // 呼ばれたぶんは相槌でも答える。
  return !isBareAck(message.content);
}

/** Bot へのメンションを外し、本文の空白と改行はそのまま渡す。 */
export function stripMention(content: unknown, clientId: string): string {
  // clientId はスノーフレークだが、正規表現に埋めるので念のため記号を逃がしておく
  const escaped = String(clientId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mention = `<@!?${escaped}>`;
  return String(content ?? '')
    .replace(new RegExp(`^[ \t]*${mention}[ \t]?`), '')
    .replace(new RegExp(mention, 'g'), ' ');
}

const GOVERNANCE_TOPIC_PATTERN = /(憲法|法令|官報|法律|現行法|旧法|法改正|法案|改憲|立法|審議|議案|議会|国会|司法|裁判|判決|判例|採決|否決|違憲|上訴|控訴|処分|制裁|行政行為|統治)/;

/**
 * 統治に関する自然文は、選択中の雑談用mimic modelでは処理しない。
 * mimic modelにはsystem promptもtoolも無く、正本DBを読めないため。
 */
export function isGovernanceAgentTopic(content: unknown): boolean {
  return GOVERNANCE_TOPIC_PATTERN.test(String(content ?? ''));
}

/**
 * ブラウザを「操作」できる人。
 *
 * ManageGuild では出さない。モデレータ権限は普通に何人も持っているのに、
 * 生 CDP と eval は共有 Chrome に載っているログイン済みセッションに届く
 * (Cookie の吸い出しも root でのファイル書き込みも射程に入る)。
 * 名指しの許可リストだけにして、既定では誰も持たない。
 */
function canUseFullBrowser(member: Pick<GuildMember, 'id'>): boolean {
  if (agentConfig.browserFullForAll) return true;
  return agentConfig.browserTrustedUsers.includes(member.id);
}

/** 末尾に出すモデル名。
 *
 * 以前はハイフンを空白にしていたが、自作モデル側が `evex-ft-1-preview` の形なので
 * そちらと揃える。`/model` の表示・フッター・env の値が全部同じ綴りになる。
 */
function modelLabel(model: string = agentConfig.model): string {
  return model;
}

function limitMessage(reservation: Extract<Reservation, { ok: false }>): string {
  if (reservation.scope === 'busy') {
    // 「他の人の質問」とは言わない。自分の2本目でもここに来る。
    return `${NOTICE_BUSY}。少し待ってからもう一度呼んでください。`;
  }

  const at = `<t:${Math.floor(reservation.retryAt / 1000)}:R>`;
  const hours = Math.round(reservation.windowMs / 3_600_000);
  const window = hours === 24 ? '1日' : `${hours}時間`;
  const amount = `$${reservation.usedUsd.toFixed(3)} / $${reservation.limitUsd.toFixed(2)}`;

  return reservation.scope === 'user'
    ? `${NOTICE_USER_LIMIT} (1人あたり${window} ${amount})。${at} に空きます。`
    : `${NOTICE_GLOBAL_LIMIT} (${window} ${amount})。${at} に空きます。`;
}

function attemptLimitMessage(reservation: GovernanceReservation): string {
  const at = reservation.retryAt ? ` <t:${Math.floor(reservation.retryAt / 1000)}:R>に空きます。` : '';
  if (reservation.scope === 'sanction') {
    return `${NOTICE_USER_LIMIT}。現在の判決でエージェント利用が制限されています。${at}`;
  }
  return `${NOTICE_USER_LIMIT} (prompt injection対策の24時間回数枠 ${reservation.used}/${reservation.limit})。${at}`;
}

/**
 * リプライで返す。失敗したらチャンネルに直接送る。
 *
 * 処理中に依頼が消されると `message.reply` は 50035
 * (message_reference[MESSAGE_REFERENCE_UNKNOWN_MESSAGE]) で落ちる。
 * 実測で2回起きていて、そのたびに出来上がった回答を丸ごと捨てていた
 * (エラー文の返信も同じ理由で失敗するので、ユーザーには何も出ないままトークンだけ払う)。
 * 返信先が消えていても答えは残す。
 */
async function replyOrSend(message: Message<true>, payload: MessageReplyOptions, beforeSend?: () => void): Promise<Message<true> | null> {
  beforeSend?.();
  try {
    return await message.reply(payload);
  } catch (error) {
    console.error('reply failed, sending to the channel instead:', errorMessage(error));
    beforeSend?.();
    return await message.channel.send(payload).catch(() => null);
  }
}

/** 長い返事は現在のスレッドか、依頼にすでに付いているスレッドに直接送る。 */
export async function sendLongReply(
  message: Message<true>,
  me: GuildMember,
  payload: MessageReplyOptions & { content: string },
  onSent: (message: Message<true>) => void,
  beforeSend?: () => void
): Promise<boolean> {
  const channel = message.channel;
  let thread: AnyThreadChannel | null = channel.isThread() ? channel : message.thread;
  if (!thread && message.hasThread && (channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement)) {
    thread = await channel.threads.fetch(message.id).catch(() => null);
  }
  if (!thread || thread.locked || !canBotSpeak(thread, me)) return false;
  const inThread = thread.id === channel.id;
  if (!inThread && thread.parentId !== channel.id) return false;

  const chunks = chunkForDiscord(payload.content);
  if (!chunks.length) return false;
  for (const [index, content] of chunks.entries()) {
    const last = index === chunks.length - 1;
    const parts: MessageReplyOptions = {
      content,
      allowedMentions: inThread && index === 0 ? PING_ASKER : NO_MENTIONS,
      ...(last && payload.files?.length ? { files: payload.files } : {}),
      ...(last && payload.components?.length ? { components: payload.components } : {})
    };
    let sent: Message<true> | null;
    if (inThread && index === 0) {
      sent = await replyOrSend(message, parts, beforeSend);
    } else {
      beforeSend?.();
      sent = await thread.send(parts).catch((error: unknown) => {
        console.warn('Could not send in an answer thread:', errorMessage(error));
        return null;
      });
    }
    if (!sent) return false;
    onSent(sent);
  }
  return true;
}

async function fetchRecent(
  channel: Message<true>['channel'],
  { exclude, selfId, limit }: { exclude: Set<string>; selfId: string | undefined; limit: number }
): Promise<AgentMessage[]> {
  if (limit <= 0 || typeof channel.messages?.fetch !== 'function') return [];

  try {
    // 経過表示のぶんだけ多めに取る。捨てる件数が読めないので少し余裕を持たせる。
    const fetched = await channel.messages.fetch({ limit: Math.min(limit + 8, 100) });
    return [...fetched.values()]
      .filter((message) => !exclude.has(message.id))
      .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
      .map((message) => fromDiscordMessage(message, channel.name))
      // 自分の経過表示と断り文は会話ではない。混ぜると枠を食うし、自分の発言として
      // 読まれる。ID で除くだけでは足りない (落ちた実行が消し損ねたぶんが残っている)。
      .filter((message) => !isIndicatorMessage(message, selfId) && !isAgentNotice(message, selfId))
      .slice(-limit);
  } catch (error) {
    console.error('Failed to preload recent messages:', error);
    return [];
  }
}

// 返信でつながっている分だけさかのぼる。
//
// 以前は 1ホップ (message.fetchReference()) だけだった。話題が3つ並行している
// チャンネルではそれで足りない: 直近30件はその混ざったログなので、どの話の続きなのかを
// モデルが推測することになり、答えが混ざる。
// 鎖をたどれば「いまの話題」だけを取り出せる。
const REPLY_CHAIN_LIMIT = 6;

export async function fetchReplyChain(message: Message<true>, channelName?: string | null): Promise<ReplyChain> {
  const chain: AgentMessage[] = [];
  const seen = new Set<string>([message.id]);
  let state: ReferenceState = 'not_applicable';
  let node: Message<true> = message;
  while (node.reference?.messageId && chain.length < REPLY_CHAIN_LIMIT) {
    // A forwarded snapshot is quoted material attached to the sender's message.
    // It is not an interlocutor, nor a hop in this conversation's reply chain.
    if (node.reference.type === MessageReferenceType.Forward || node.messageSnapshots?.size) {
      state = chain.length ? state : 'snapshot';
      break;
    }
    const parentId = node.reference.messageId;
    if (seen.has(parentId)) { state = 'cycle'; break; }
    seen.add(parentId);
    const targetChannelId = node.reference.channelId ?? node.channelId;
    // Never follow a reference into a broader/different audience during preload.
    // The read tool can resolve explicit requests under its permission checks.
    const targetChannel = targetChannelId === message.channelId ? message.channel : undefined;
    if (!targetChannel) {
      state = 'unavailable'; break;
    }
    let parent: Message<true> | undefined = targetChannel.messages?.cache?.get(parentId);
    if (!parent) {
      try { parent = await targetChannel.messages.fetch(parentId); }
      catch (error) { state = Number(errorCode(error)) === 10008 ? 'deleted' : 'unavailable'; break; }
    }
    if (!parent) { state = 'unavailable'; break; }
    chain.push(fromDiscordMessage(parent, parent.channel?.name ?? channelName));
    state = 'resolved';
    node = parent;
  }
  if (chain.length === REPLY_CHAIN_LIMIT && node.reference?.messageId) state = 'depth_limit';
  return Object.assign(chain.reverse(), { referenceState: state });
}

/**
 * options.ambient があるときは「呼ばれていない会話に自分から入る」場合 (src/vex/ambient.ts)。
 * 依頼者は最後に発言した人だが、その人が頼んだわけではないので、
 *   - その人の /model や上限は使わない (既定のエンジン、専用の利用者 ID で数える)
 *   - 経過表示は出さない。上限・失敗・「返す価値が無い」は黙って終える (エラー文も出さない)
 *   - 送る直前に会話が進んでいたら送らない
 */
export async function handleAgentRequest(
  message: Message<true>,
  client: Client<true>,
  options: { ambient?: AmbientJoin } = {}
): Promise<void> {
  const startedAt = performance.now();
  const ambient = options.ambient;
  const guild = message.guild;
  const member = message.member ?? await guild.members.fetch(message.author.id).catch(() => null);

  if (!member) { ambient?.report('failed'); return; }

  // どの入口から来ても (メンション・名前・自発参加) 使えない人には動かない。費用も枠も使わない。
  if (isAgentBanned(guild.id, message.author.id)) { ambient?.report('failed'); return; }

  // /model で自作モデルを選んでいる人はそちらへ回す。
  //
  // 起動条件 (メンション / 回答へのリプライ) は共通にしておきたいので、判定の後・
  // 予約の前で分ける。予約より前なのは、あちらは API を叩かないので費用がゼロで、
  // ドル換算の上限に混ぜると請求と乖離するから。
  const governanceTopic = Boolean(governance.getGovernanceGuild(guild.id))
    && isGovernanceAgentTopic(message.content);
  const chosen = ambient ? DEFAULT_AGENT_ENGINE : engineFor(message.author.id, guild.id);
  // 会話 agent のモデルはその人が /model で選んだもの (ling / glm / qwen / deepseek / mimo)。
  // 自作モデルを選んでいる人が統治の話をしたときは既定のモデルで答える
  const model = agentModelFor(isAgentEngine(chosen) ? chosen : DEFAULT_AGENT_ENGINE);
  // 自作モデル側はどれも「会話の続きを1発言書く」だけ。道具も検索も使えない。
  //
  // 名前を並べていたら evex-1 を足したときに書き足し忘れ、選んだ人が黙って
  // DeepSeek に回っていた (料金も掛かる)。自前で配信しているものは ENDPOINTS に
  // 全部載っているので、そちらを唯一の名簿にする
  if (isSelfHosted(chosen) && !governanceTopic) {
    const recent = await message.channel.messages
      .fetch({ limit: 20 })
      .then((found) => [...found.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp))
      .catch(() => [message]);

    // リプ先も渡す。DeepSeek 側は 6 ホップ辿って渡しているのに、自作モデル側は
    // 直近 20 件だけ見ていた。「/model を変えると挙動が変わり過ぎる」原因のひとつ。
    const chain = await fetchReplyChain(message, message.channel.name).catch(() => []);

    // 記録関数を渡す (import すると agent/index.js ⇄ mimic/respond.js の循環になる)。
    // これが無いと自作モデルの返答にリプしても起動条件に合わず無反応だった。
    await handleMimicRequest(message, client, {
      recent, chain, engine: chosen, remember: rememberOwnReply, selfId: client.user.id
    });
    return;
  }

  // 送れない場所では走らない。
  //
  // 経過表示も回答も送信に失敗するので、最後まで回しても出るものが無い。
  // それでもトークンと同時実行の枠は消費していた (thinking.js は送信失敗を
  // 握り潰して続行し、replyOrSend の2段構えも両方落ちる)。枠を取る前に見る。
  const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
  if (!me || !canBotSpeak(message.channel, me)) {
    console.warn(
      `Skipping an agent request in #${message.channel?.name ?? message.channelId}: the bot cannot speak there.`
    );
    ambient?.report('failed');
    return;
  }

  // 統治サーバーではManageGuildを自動的な信頼根拠にしない。指定されたtrusted roleは
  // 回数枠だけを増やし、ブラウザ操作権や司法・立法権限とは結び付けない。
  // 自発参加は誰かの依頼ではないので、人ごとの試行枠は使わない
  const attempt = ambient ? ({ ok: true, governed: false } as const) : governance.reserveGovernanceAgentAttempt(member, message.id);
  if (!attempt.ok) {
    await replyOrSend(message, { content: attemptLimitMessage(attempt), allowedMentions: NO_MENTIONS });
    return;
  }
  const admin = !ambient && !attempt.governed && canManageIndex(member);
  // 自発参加の費用は専用の利用者として数える (人の枠を食わず、1日の上限で全体の費用が止まる)
  const payer = ambient ? AMBIENT_PAYER : message.author.id;

  const reservation = reserveCall({
    guildId: guild.id,
    channelId: message.channelId,
    userId: payer,
    admin,
    skipUserLimit: attempt.governed
  });

  if (!reservation.ok) {
    if (ambient) ambient.report('failed');
    else await replyOrSend(message, { content: limitMessage(reservation), allowedMentions: NO_MENTIONS });
    return;
  }

  // ここから先は必ず try の中で組み立てる。
  // 確保した枠を返さずに抜けると、同時実行の空きが永久に戻らない。
  // 枠を確保した reserveCall から try に入るまでの間に await も例外もない
  // (枠の返却は finalizeCall か releaseCall のどちらか1回だけ。下の finished で守る)。
  //
  // リクエスト全体のタイムアウトは持たない。止めるのはトークンの予算だけで、
  // 時間で畳むと「払ったのに謝り文だけ返す」ことになる (実際にそうなっていた)。
  // 応答が来ないソケットは llm.js が1回ごとに畳む。
  let finished = false;
  let indicator: Indicator | null = null;
  let ctx: AgentContext | null = null;
  const timings: Record<string, number> = {};
  const recallOutcomes = new Map<string, number>();
  let recallCandidates = 0;
  let recallSelected = 0;
  let recallShown = 0;
  let modelCalls = 0;
  let outcome = 'failed';
  const traceRecall = ({ status, embedMs, searchMs, candidates, selected }: {
    status: string; embedMs: number; searchMs: number; candidates: number; selected: number;
  }): void => {
    recallOutcomes.set(status, (recallOutcomes.get(status) ?? 0) + 1);
    timings.recall_embed = (timings.recall_embed ?? 0) + embedMs;
    timings.recall_search = (timings.recall_search ?? 0) + searchMs;
    recallCandidates += candidates;
    recallSelected += selected;
  };
  const measure = async <T>(phase: string, work: () => Promise<T>): Promise<T> => {
    const start = performance.now();
    try { return await work(); }
    finally { timings[phase] = (timings[phase] ?? 0) + performance.now() - start; }
  };

  // 例外や中断でも、この呼び出しで新たに使ったぶんは残す。
  // 再開前の累計をこの新しい予約に付け替えないため、runAgent が
  // この object に書くのは呼び出し単位の差分だけ。
  const usage: TokenUsage = { prompt_tokens: 0, completion_tokens: 0, prompt_cache_hit_tokens: 0 };

  try {
    const refs = new RefTable();
    const runContext: AgentContext = {
      client,
      guild,
      channel: message.channel,
      member,
      // このサーバーでの bot 自身のメンバー。表示名をモデルに渡すのに要る
      // (ニックネームはサーバーごとに違うので client.user では足りない)。
      me,
      refs,
      images: [],
      extraCostUsd: 0,
      requestMessageId: message.id,
      // 自発参加は誰の依頼でもないので、全員に見えるものだけを読む (最後に発言した人の権限は使わない)
      channelScope: ambient ? getPublicChannelScope(guild) : getChannelScope(guild, member),
      ...(ambient ? { viewer: guild.roles.everyone } : {}),
      // ブラウザを操作できるかは人 (ID の許可リスト) だけで決まる。モデルの出力や
      // 会話の中身からは変えられない。
      browserFull: !ambient && canUseFullBrowser(member),
      // 添付できないだけなら本文は出せるので実行は止めない。撮ったのに貼れない
      // ときだけ、その旨を回答に添える (黙って落とすと撮れたつもりで話が進む)。
      canAttach: canBotAttach(message.channel, me),
      // ツールの中から表示を差し替えられるようにする。キーワード検索から
      // 意味検索へ自動で回すときに数秒止まるので、そこを黙らせない。
      setStatus: (status) => indicator?.setStatus(status)
    };
    ctx = runContext;

    // 経過表示を出しておく。この先の準備 (ブラウザの生存確認や
    // 直近メッセージの取得) にも時間がかかるので、一番先に出す。
    const thinking: Indicator = ambient ? new SilentIndicator() : new ThinkingIndicator(message.channel);
    indicator = thinking;
    await measure('indicator', () => thinking.start());

    const [toolset, { preloaded, replyChain }] = await Promise.all([
      measure('tools_ready', () => buildToolset(runContext)),
      (async () => {
        // 直近を先に取る (鎖のたどり先がキャッシュに載るので API を叩かずに済む)
        const preloaded = await measure('recent', () => fetchRecent(message.channel, {
          exclude: new Set([message.id, thinking.messageId].filter((id): id is string => Boolean(id))),
          selfId: client.user.id,
          limit: agentConfig.preloadMessages
        }));
        const replyChain = await measure('reply_chain', () => fetchReplyChain(message, message.channel.name));
        return { preloaded, replyChain };
      })()
    ]);
    timings.prepared = performance.now() - startedAt;

    // 鎖に入ったものは背景から抜く。同じ発言を2回載せてもトークンだけ増える。
    const inChain = new Set(replyChain.map((entry) => entry.messageId));
    const recent = preloaded.filter((entry) => !inChain.has(entry.messageId));

    // query を省略した意味検索で「いまの会話」を使う
    runContext.recent = recent;
    runContext.thread = replyChain;

    const request = stripMention(message.content, client.user.id);
    const bareCall = !ambient && replyChain.length === 0 && vexConfig.call && isBareNameCall(request);
    const requestMessage = { ...fromDiscordMessage(message), referenceState: replyChain.referenceState };
    const canBorrowContext = requestMessage.structure?.reference.kind === 'none'
      && isChannelAllowed(message.channelId, runContext.channelScope);
    const recallContext = {
      request: bareCall ? '' : request,
      reply: replyChain.at(-1)?.content ?? '',
      recent: canBorrowContext ? recent.filter((entry) => !entry.isBot && !entry.structure?.webhookId && !entry.deleted
        && entry.createdAt <= requestMessage.createdAt && entry.createdAt > requestMessage.createdAt - 15 * 60_000)
        .slice(-3).map((entry) => entry.content) : []
    };
    const { articleRecall } = toolset;
    if (articleRecall) runContext.requestMessage = { ...requestMessage, content: recallContext.request };
    const recall: AgentMemory['read'] = articleRecall
      ? ({ thought, reasoning, readTarget }) => articleRecall.auto({
        conversation: articleConversationContext(runContext),
        thought,
        localThought: reasoning,
        readTarget,
        onTrace: traceRecall
      })
      : toolset.memoryAvailable ? memoryReader(guild.id, {
        ...recallContext,
        callNames: vexConfig.call ? vexConfig.names : [],
        scope: toolset.memoryScope,
        onTrace: ({ status, embedMs, searchMs, candidateCounts, selectedCounts }) => {
          traceRecall({ status, embedMs, searchMs,
            candidates: candidateCounts.episode + candidateCounts.claim + candidateCounts.chunk,
            selected: selectedCounts.episode + selectedCounts.claim + selectedCounts.chunk });
        }
      }) : undefined;
    const userContent = buildUserContent({
      ctx: runContext,
      requestText: request,
      ...(ambient ? { ambientHint: ambient.continuation ? CONTINUE_HINT : AMBIENT_HINT } : {}),
      recent,
      replyChain,
      requestMessage,
      refs
    });
    const system = buildSystemPrompt(runContext, toolset);

    let toolUsed = false;
    const result = await runAgent({
      model,
      guildId: guild.id,
      // 初回も途中も runtime がモデルを呼ぶ前に同じ検索を使う。
      ...(recall ? { memory: { read: async (query) => {
        const memory = await measure('recall', async () => recall(query));
        if (memory) recallShown++;
        return memory;
      } } } : {}),
      // Discord input identity survives a process restart, so an unfinished
      // run resumes from its checkpoint instead of starting over. Completed
      // runs still use the runtime's default reuseCompleted=false behavior if
      // the event is handled again.
      // The runtime fingerprints the prompt and tool schema. An unfinished
      // pre-history chat has a different fingerprint and must not be replayed.
      runId: ragExecutionId(chatRunId({ guildId: guild.id, channelId: message.channelId,
        memberId: member.id, messageId: message.id }), toolset.ragState)
        + (toolset.governanceAvailable ? ':governance-history-v1' : ''),
      system,
      userContent,
      toolset,
      usage,
      onModelElapsed: (elapsedMs) => {
        modelCalls++;
        timings.model = (timings.model ?? 0) + elapsedMs;
      },
      // 予算は実際の請求額 (OpenRouter の usage.cost) で数える。単位はマイクロドル。
      // 1回ぶんの暴走ガードと、その人の残りのうち小さい方。
      // 管理者は残りが Infinity なので、暴走ガードだけが効く。
      budget: Math.min(
        usdToBudget(getTunable('request_usd')),
        remainingFor(payer, admin, { skipUserLimit: attempt.governed })
      ),
      // 時間の壁。トークンが余っていても、同時実行の枠を何時間も押さえさせない。
      // 超えてもツールが外れるだけなので、答えはその場の材料で必ず書かれる。
      deadlineAt: Date.now() + agentConfig.deadlineMs,
      weigh: weighCost,
      // 過去ログなど具体的な事実を聞かれたときだけ、根拠を1回確かめさせる (lookup.ts)。
      ...(!ambient && toolset.definitions.length > 0 ? { validate: lookupGuard({ request, usedTool: () => toolUsed }) } : {}),
      onToolCall: (name, args) => { if (countsAsLookup(name)) toolUsed = true; thinking.setStatus(toolLabel(name, args)); }
    });

    // image の look は別の 1 回の呼び出しなので、実行の usage には入っていない。実費を足して、その人の上限に数える
    const billedUsage = runContext.extraCostUsd > 0
      ? { ...result.invocation.usage, cost: costOf(result.invocation.usage) + runContext.extraCostUsd }
      : result.invocation.usage;
    finalizeCall(reservation.id, {
      status: 'ok',
      rounds: result.invocation.rounds,
      usage: billedUsage
    });
    // 枠は finalizeCall が返した。以降に何が起きても releaseCall で二重に返さない。
    finished = true;
    recordToolCalls(reservation.id, result.used);

    // 回答ができたので経過表示は消す。回答は新しいメッセージとして送るので、
    // 待っている間に会話が進んでいても一番下に出る。
    await thinking.stop();

    // text は runtime が provider の content をそのまま返したもの (空でないことだけ確かめてある)。
    // 文字列でなければ回答として使わない
    const text = typeof result.text === 'string' ? result.text.trim() : '';
    // 自発参加で返す価値が無いと判断した (または何も書けなかった) ときは何も送らない
    if (ambient && (!text || isPassAnswer(text))) {
      outcome = 'passed';
      ambient.report('passed');
      return;
    }
    // 撮った・作ったのに貼れないときは黙らない (画像が出ている前提で読まれる)
    const imageNotice = runContext.images.length > 0 && !runContext.canAttach
      ? '\n\n-# (画像は用意したけど、このチャンネルにファイルを添付する権限が無くて貼れなかった)'
      : '';
    const label = modelLabel(model);
    const body = softenUnverifiedQuotes(stripAddressNarration(dropRestartedAnswer(text), member.displayName), result.observed);
    // 記事の参照は本文で記事名に置き換える。記事を開く操作と発言の出典は回答の下にまとめる。
    const renderReply = (content: string) => {
      const expanded = content ? expandCitationsDetailed(content, refs, {
        label, selfId: client.user.id,
        labels: {
          below: true,
          message: (entry) => citedMessageLabel(guild, entry),
          ...(articleRecall ? { article: (path: string) => articleRecall.citation(path) } : toolset.memoryAvailable ? {
            episode: (id: number) => toolset.memoryScope?.allowEpisode(id) === false ? null : memoryEpisodeLabel(guild.id, id),
            page: (path: string) => toolset.memoryScope?.allowPage(path) === false ? null : memoryPageLabel(guild.id, path)
          } : {})
        }
      }) : null;
      const evidence = expanded ? citeControl(guild.id, expanded, toolset.memoryScope) : null;
      const rendered = expanded?.text ?? 'うまく答えをまとめられませんでした。条件を絞ってもう一度聞いてください。';
      return { content: rendered + imageNotice, ...(evidence ? { components: [evidence] } : {}) };
    };

    // 送る直前にもう一度。調べている間に誰かが話し始めていたら割り込まない
    if (ambient && !(await ambient.stillLatest().catch(() => false))) {
      outcome = 'moved_on';
      ambient.report('moved_on');
      return;
    }

    const files = runContext.canAttach
      ? runContext.images.map((image) => {
        const file = new AttachmentBuilder(image.data, { name: image.name });
        if (image.alt) file.setDescription(image.alt);
        return file;
      })
      : [];
    const onSent = (sent: Message<true>) => {
      timings.first_reply ??= performance.now() - startedAt;
      rememberOwnReply(sent.id, reservation.id);
    };
    const full = renderReply(body);
    const long = full.content.length > CHAT_REPLY_CHARS;
    const attachments = files.length ? { files } : {};
    const beforeSend = toolset.assertCurrent ? () => { toolset.assertCurrent!(); } : undefined;
    if (!long || ambient || !(await sendLongReply(message, me, { ...full, ...attachments }, onSent, beforeSend))) {
      const reply = long ? renderReply(clipChatReply(body, `\n\n-# ${label}`.length + imageNotice.length)) : full;
      const sent = await replyOrSend(message, { ...reply, ...attachments, allowedMentions: ambient ? NO_MENTIONS : PING_ASKER }, beforeSend);
      if (sent) onSent(sent);
    }
    outcome = timings.first_reply === undefined ? 'send_failed' : 'sent';
    ambient?.report('sent');
  } catch (error) {
    console.error('Agent request failed:', error);

    // API 側の障害は数えない。ただし途中まで払ったトークンは記録に残す
    // (9往復してタイムアウトしたぶんを0として捨てると請求と乖離する)。
    if (!finished) releaseCall(reservation.id, usage);

    // エラー文を出す前に経過表示を片付ける
    await indicator?.stop();

    if (ambient) ambient.report('failed');
    else {
      await replyOrSend(message, {
        content: failureNotice(NOTICE_ERROR, error),
        allowedMentions: NO_MENTIONS
      });
    }
  } finally {
    const ms = Object.fromEntries(Object.entries({ ...timings, total: performance.now() - startedAt })
      .map(([phase, duration]) => [phase, Math.round(duration)]));
    console.info('Agent timings', JSON.stringify({
      mode: ambient ? 'ambient' : 'requested', model, modelCalls, outcome,
      inputTokens: usage.prompt_tokens, ms,
      ...(recallOutcomes.size ? {
        recall: { outcomes: Object.fromEntries(recallOutcomes), candidates: recallCandidates, selected: recallSelected, injectedRounds: recallShown }
      } : {})
    }));
    // 取りこぼしの保険。stop() は何度呼んでも安全。
    await indicator?.stop();
    // 隔離タブは実行ごとに捨てる。残すと次の人が中身を読める。
    if (ctx) await closeBrowserSandbox(ctx).catch(() => {});
  }
}

/** 記憶の出来事 (e12) のラベル (出来事の題)。実在しない番号 (モデルの作り話) は null。 */
function memoryEpisodeLabel(guildId: string, id: number): string | null {
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return getEpisode(guildId, id)?.title ?? null;
}

/** 記憶の記事 ([p:people/たこ]) の id とラベル「たこの記事」。中身のある実在の記事だけ (モデルの作り話・空の記事は null)。 */
function memoryPageLabel(guildId: string, path: string): { id: number; label: string } | null {
  const node = getNode(guildId, path);
  if (!node || !node.path || !(node.body || node.summary)) return null;
  return { id: node.id, label: `${nameOf(node.path)}の記事` };
}

/** 発言 ([3]) のラベル「たこのメッセージ」。名前は今のサーバーでの表示名、無ければアーカイブの名前。 */
function citedMessageLabel(guild: { members: { cache: { get(id: string): { displayName?: string } | undefined } } }, entry: { authorId?: string | undefined; messageId: string | null }): string | null {
  const live = entry.authorId ? guild.members.cache.get(entry.authorId)?.displayName : undefined;
  let name = live;
  if (!name && entry.messageId) {
    try { name = archiveDb.prepare<[string], { author_name: string }>('SELECT author_name FROM messages WHERE message_id = ?').get(entry.messageId)?.author_name; } catch { name = undefined; }
  }
  return name ? `${name}のメッセージ` : null;
}
