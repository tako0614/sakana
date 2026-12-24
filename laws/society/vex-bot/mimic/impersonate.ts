// 「その人として喋らせる」本体。載っている世代で手が変わる。
//
//   evex-1    / 上位48人   <|sN|> を差す
//   evex-ft-1 / 147人      `-akku-:` のように表示名を置く
//   どちらも外の人          本人の実発言を例に見せて、役で続けさせる
//
// 前2つは深い。「にゃい」のような癖は本人の全期間から出てくる (重みに入っている)。
// 例を見せる方は数件から表面 (語彙・長さ・テンション) を真似るだけなので浅いが、
// 対象が全員になるうえ直近の口癖と話題が乗る。
//
// evex-ft-1 が個人を持てるのは、コーパスの話者ラベルを表示名にしたから。
// 最初は相対の役 (A/B/C) にしていて、そのときは原理的に不可能だった —
// 実測で役 A の中身は 1,062 人ぶんで、最多の人でも 10.4% (全体シェア 9.4% とほぼ同じ)。

import { continuationOf, endpointFor, generate, roleScheme } from './client.js';
import {
  assignPlainRoles, buildPlainPrompt, isUnusableReply, labelFor, plainOwnTurns, plainText, type PlainTurn
} from './plain.js';
import { buildPrompt, messageText, ownTurns, type PromptTurn } from './serialize.js';
import { episodeBody, episodeChannel, episodePrompt, episodeSpeaker, episodeRoles, type EpisodeRequest } from './episode.js';
import { exampleTurns, hasOptedOut, tokenFor, type ChannelScope, type ExampleTurn } from './speakers.js';

/** どちらの手で作ったか。'token' / 'label' は重みに焼き付いた本人、'examples' は実発言から真似。 */
export type ImpersonateHow = 'token' | 'label' | 'examples' | 'empty' | 'opted-out';

export interface ImpersonateOptions {
  guildId?: string | null;
  channelScope?: ChannelScope | null;
  topic?: string | null;
  channelId?: string | null;
  askerId?: string | null;
  engine?: string;
}

interface BuiltPrompt {
  prompt: string;
  how: ImpersonateHow;
  trailing: string;
  episode?: EpisodeRequest;
}

type PromptOptions = Required<Pick<ImpersonateOptions, 'topic' | 'guildId' | 'channelScope'>>;

// 短すぎる返答は引き直す。CPU で数秒かかるので回数は絞る。
// respond.js と同じ既定 (3 字だと「うーん」「草」が通って単語だけの返答が流れる)
const MIN_CHARS = Number(process.env.MIMIC_MIN_CHARS ?? 8);
const MAX_TRIES = Number(process.env.MIMIC_MAX_TRIES ?? 3);

/**
 * 載っている世代がどちらの形式か。
 *
 * evex-1 / evex-2 は独自の制御記号、evex-ft-1 は素の日本語。取り違えるとモデルが
 * 一度も見ていない入力を受け取り、例外を出さずに静かに崩れる (evex-1 に <|a|> を
 * 渡して実際に壊した)。既定は推論サーバーの申告から判定し、env で上書きできる。
 */
export async function mimicFormat(engine = 'evex-3.5'): Promise<'plain' | 'tokens' | 'episode'> {
  const { format } = endpointFor(engine);
  if (format === 'plain' || format === 'tokens' || format === 'episode') return format;

  const scheme = await roleScheme(engine);
  // 申告が取れないときは素の形式とみなす。llama.cpp で配信する evex-ft-1 は
  // server.py の /health を持たない
  return scheme?.roles?.length ? 'tokens' : 'plain';
}

/** その人の話者トークンが使えるか (上位48人 かつ 独自トークンの世代)。 */
export async function canUseToken(userId: string, engine = 'evex-3.5'): Promise<boolean> {
  const format = await mimicFormat(engine);
  if (format === 'episode') {
    const token = episodeSpeaker(userId);
    const scheme = await roleScheme(engine);
    return Boolean(token && scheme?.speakers.includes(token));
  }
  if (format !== 'tokens') return false;

  const scheme = await roleScheme(engine);
  // 相対の役だけの世代 (evex-2) は個人に紐づかないので不可
  if (!scheme?.speakers?.length) return false;

  const token = tokenFor(userId);
  return Boolean(token && scheme.speakers.includes(token));
}

/** 独自トークン形式のプロンプト。 */
async function tokenPrompt(
  userId: string, { topic, engine, guildId, channelScope }: PromptOptions & { engine: string }
): Promise<BuiltPrompt> {
  const scheme = await roleScheme(engine);
  const token = tokenFor(userId);
  const other = scheme?.overflow ?? '<|other|>';

  if (token && scheme?.speakers?.includes(token)) {
    // 本命。お題があれば誰かが振った形にして、その人に答えさせる
    const turns = topic ? [{ token: other, reply: false, content: messageText(topic) }] : [];
    return { prompt: buildPrompt(turns, token), how: 'token', trailing: token };
  }

  // 48人の外。実発言を例に出して、同じ調子の続きを書かせる
  const examples = exampleTurns(userId, { guildId, channelScope });
  const turns: PromptTurn[] = [];
  for (const example of examples) {
    if (example.prompt) turns.push({ token: other, reply: false, content: messageText(example.prompt) });
    turns.push({ token: other, reply: Boolean(example.prompt), content: messageText(example.reply) });
  }
  if (topic) turns.push({ token: other, reply: false, content: messageText(topic) });

  return {
    prompt: buildPrompt(turns, other),
    how: examples.length ? 'examples' : 'empty',
    trailing: other
  };
}

/** 素の日本語形式 (evex-ft-1) のプロンプト。 */
function plainPrompt(
  userId: string,
  { topic, channelId, askerId, guildId, channelScope }: PromptOptions & Required<Pick<ImpersonateOptions, 'channelId' | 'askerId'>>
): BuiltPrompt {
  const label = labelFor(userId);
  // 話しかける側も、ラベルを持っていれば本人の名前で置く。学習データは
  // 名前持ちと役が混在した会話なので、この形はそのまま分布の中にある
  // 役が1つなら必ず 'A' が振られる (assignPlainRoles は既定の役から順に配る)
  const asker = (askerId && labelFor(askerId)) || (assignPlainRoles(['asker']).get('asker') ?? 'A');

  if (label) {
    // 本命。ラベルを置くだけで、重みに入っている本人の口調が出る。
    // 147人ぶんの発言 (全体の 96.6%) がこの形で学習されている
    const turns = topic ? [{ role: asker, content: plainText(topic) }] : [];
    return {
      prompt: buildPlainPrompt(turns, { channelId, trailingRole: label }),
      how: 'label',
      trailing: label
    };
  }

  // 147人の外。実発言を例に出して、同じ調子の続きを書かせる。
  // 本人には役を割り当てる — 学習していない名前を置くと、モデルが一度も見ていない
  // ラベルになって崩れる
  // 'target' は最初に並べたので必ず先頭の役 ('A') になる
  const me = assignPlainRoles(['target', 'asker']).get('target') ?? 'A';
  const examples = exampleTurns(userId, { guildId, channelScope });
  const turns: PlainTurn[] = [];
  for (const example of examples) {
    if (example.prompt) turns.push({ role: asker, content: plainText(example.prompt) });
    turns.push({ role: me, content: plainText(example.reply) });
  }
  if (topic) turns.push({ role: asker, content: plainText(topic) });

  return {
    prompt: buildPlainPrompt(turns, { channelId, trailingRole: me }),
    how: examples.length ? 'examples' : 'empty',
    trailing: me
  };
}

export function episodeImpersonatePrompt(userId: string, { topic, channelId, guildId, channelScope, askerId }: PromptOptions &
  { channelId: string | null; askerId: string | null }): BuiltPrompt {
  const named = episodeSpeaker(userId);
  // Seven pairs plus a topic stay within the 15 context turns of export-episodes.mjs.
  const examples = named ? [] : exampleTurns(userId, { guildId, channelScope, limit: 7 });
  return episodeImpersonateFromExamples(userId, examples, { topic, channelId, askerId });
}

/** Historical prompt authors are unavailable in exampleTurns; do not assign them the live asker's identity. */
export function episodeImpersonateFromExamples(userId: string, examples: readonly ExampleTurn[],
  { topic, channelId, askerId }: { topic: string | null; channelId: string | null; askerId: string | null }): BuiltPrompt {
  const named = episodeSpeaker(userId);
  const liveAsker = askerId ?? '__episode_live_asker__';
  const historicalAsker = (i: number): string => `__episode_historical_asker_${i}__`;
  const authors: string[] = [];
  for (const [i, example] of examples.entries()) {
    if (example.prompt) authors.push(historicalAsker(i));
    authors.push(userId);
  }
  if (topic) authors.push(liveAsker);
  authors.push(userId);
  const roles = episodeRoles(authors);
  const speaker = (id: string): string => episodeSpeaker(id) ?? roles.get(id) ?? '<|z|>';
  const turns: EpisodeRequest['turns'] = [];
  for (const [i, example] of examples.entries()) {
    const parent = example.prompt ? `e${turns.length}` : null;
    if (example.prompt) turns.push({ id: parent!, speaker: speaker(historicalAsker(i)), text: example.prompt, reply_to: null });
    turns.push({ id: `e${turns.length}`, speaker: speaker(userId), text: example.reply, reply_to: parent });
  }
  if (topic) turns.push({ id: `e${turns.length}`, speaker: speaker(liveAsker), text: topic, reply_to: null });
  const target = speaker(userId);
  const episode: EpisodeRequest = {
    turns, target, channel: episodeChannel(channelId), reply_to: topic ? turns.at(-1)?.id ?? null : null
  };
  return { prompt: episodePrompt(episode), episode, how: named ? 'token' : examples.length ? 'examples' : 'empty', trailing: target };
}

/**
 * その人として1発言書かせる。
 *
 * 返すのは { text, how }。how は 'token' / 'label' (どちらも重みに焼き付いた本人) か
 * 'examples' (実発言を例に真似) で、どちらで作ったかを表示に出す —
 * 深さが違うので、見た人が期待を合わせられる方がいい。
 */
export async function impersonate(
  userId: string,
  { guildId = null, channelScope = null, topic = null, channelId = null, askerId = null, engine = 'evex-3.5' }: ImpersonateOptions = {}
): Promise<{ text: string | null; how: ImpersonateHow }> {
  if (hasOptedOut(userId)) {
    return { text: null, how: 'opted-out' };
  }

  const format = await mimicFormat(engine);
  const built = format === 'plain'
    ? plainPrompt(userId, { topic, channelId, askerId, guildId, channelScope })
    : format === 'episode'
      ? episodeImpersonatePrompt(userId, { topic, channelId, guildId, channelScope, askerId })
    : await tokenPrompt(userId, { topic, engine, guildId, channelScope });

  if (built.how === 'empty') return { text: null, how: 'empty' };

  // 同じ人の連投は残し、他人が喋り出したら切る。末尾に置いたラベルが要る
  const cut = format === 'plain'
    ? (text: string) => plainOwnTurns(text, built.trailing)
    : format === 'episode' ? episodeBody : (text: string) => ownTurns(text, built.trailing);

  // 旧形式は既存の長さ基準で引き直す。episode は短い相槌も自然な本文なので、
  // 最初の使用可能な1件をそのまま採用する。
  let text = '';
  for (let attempt = 0; attempt < MAX_TRIES; attempt += 1) {
    const result = await generate({
      prompt: built.prompt, episode: built.episode, engine, stopLabel: built.trailing
    });
    const got = cut(format === 'episode'
      ? (typeof result.completion === 'string' ? result.completion : '')
      : continuationOf(result.text, built.prompt));
    if (!got || isUnusableReply(got)) continue;
    if (format === 'episode') { text = got; break; }
    if (got.length > text.length) text = got;
    if (text.length >= MIN_CHARS) break;
  }

  return { text: text || null, how: built.how };
}
