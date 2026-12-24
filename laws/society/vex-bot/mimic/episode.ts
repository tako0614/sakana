// evex-6-luna uses the export-episodes.mjs view layout. Its private identity
// registries belong to this model version; never reuse mimic-v35/speakers.json.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { POLITY_CONFIG, resolveConfigPath } from '../../../../config.js';
import { messageText } from './serialize.js';
import { hasOptedOut } from './speakers.js';

export interface EpisodeTurn {
  id: string;
  speaker: string;
  text: string;
  reply_to: string | null;
}

export interface EpisodeRequest {
  turns: EpisodeTurn[];
  target: string;
  channel: string;
  reply_to: string | null;
}

type RegistryRow = { userId?: unknown; id?: unknown; token?: unknown; rank?: unknown };

function registry(file: string, expected: RegExp, count: number, hash: string,
                  overflow: string | null = null, onRows?: (rows: RegistryRow[]) => void): Map<string, string> {
  let raw: unknown;
  try {
    const bytes = readFileSync(file);
    if (createHash('sha256').update(bytes).digest('hex') !== hash) throw new Error('hash mismatch');
    raw = JSON.parse(bytes.toString('utf8'));
  }
  catch { throw new Error(`evex-6-luna private registry unavailable: ${file}`); }
  if (!Array.isArray(raw) || raw.length < count) throw new Error(`evex-6-luna registry incomplete: ${file}`);
  const result = new Map<string, string>();
  const used = new Set<string>();
  for (const item of raw as RegistryRow[]) {
    const id = item.userId ?? item.id;
    const token = item.token;
    if ((typeof id !== 'string' && typeof id !== 'number') || !String(id)
        || typeof token !== 'string' || !expected.test(token)
        || result.has(String(id)) || (token !== overflow && used.has(token))
        || !Number.isInteger(item.rank)
        || (token !== overflow && token !== `<|${overflow === null ? 's' : 'c'}${item.rank}|>`)) {
      throw new Error(`evex-6-luna registry invalid: ${file}`);
    }
    result.set(String(id), token);
    used.add(token);
  }
  onRows?.(raw as RegistryRow[]);
  return result;
}

let speakerRegistry: Map<string, string> | null = null;
let channelRegistry: Map<string, string> | null = null;
let speakerChoices: Array<{ userId: string; name: string; count: number }> | null = null;

function speakers(): Map<string, string> {
  return speakerRegistry ??= registry(
    resolveConfigPath(process.env.MIMIC_V6_SPEAKERS, POLITY_CONFIG.vex.mimicV6Speakers, 'mimic-v6-luna-private/speakers.json'),
    /^<\|s(?:0|[1-9][0-9]*)\|>$/, 147,
    'ed455fbb50244401924c1df766e082ed5c07fae1c9b26bc0c04abde7630db8f7', null,
    (rows) => {
      speakerChoices = rows.map((row) => ({
        userId: String(row.userId),
        name: typeof (row as RegistryRow & { name?: unknown }).name === 'string'
          ? (row as RegistryRow & { name: string }).name : '',
        count: typeof (row as RegistryRow & { count?: unknown }).count === 'number'
          ? (row as RegistryRow & { count: number }).count : 0
      })).sort((a, b) => b.count - a.count);
    });
}

function channels(): Map<string, string> {
  return channelRegistry ??= registry(
    resolveConfigPath(process.env.MIMIC_V6_CHANNELS, POLITY_CONFIG.vex.mimicV6Channels, 'mimic-v6-luna-private/channels.json'),
    /^<\|c(?:[0-9]|1[0-5])\|>$|^<\|cx\|>$/, 16,
    'c0340faff3d4593c762516e3f808ad223affadc2bd800d9e125ce83d62b6a1f9', '<|cx|>');
}

export function episodeSpeaker(userId: string | null): string | null {
  return userId && !hasOptedOut(userId) ? speakers().get(userId) ?? null : null;
}

export function episodeSpeakers(): Array<{ userId: string; name: string; count: number }> {
  speakers(); // validate the pinned private registry before reading display metadata
  return (speakerChoices ?? []).filter((row) => !hasOptedOut(row.userId));
}

export function episodeChannel(channelId: string | null): string {
  const registry = channels();
  if (!channelId) return '<|cx|>';
  return registry.get(channelId) ?? '<|cx|>';
}

/** Assign relative roles only to participants without a learned speaker token. */
export function episodeRoles(authorIds: readonly (string | null)[], selfId: string | null = null,
                             asToken: string | null = null): Map<string | null, string> {
  const roles = new Map<string | null, string>();
  for (const authorId of authorIds) {
    if (roles.has(authorId) || episodeSpeaker(authorId) || (asToken && authorId === selfId)) continue;
    const rank = roles.size;
    roles.set(authorId, rank < 8 ? `<|${'abcdefgh'[rank]}|>` : '<|z|>');
  }
  return roles;
}

export function episodePrompt(request: EpisodeRequest): string {
  const refs = new Map(request.turns.map((turn, i) => [turn.id, `m${i}`]));
  const parts = [request.channel, '<|conv|>'];
  request.turns.forEach((turn, i) => {
    parts.push(`m${i} `, turn.speaker);
    if (turn.reply_to !== null) parts.push('<|re|>', refs.get(turn.reply_to) ?? 'unknown');
    parts.push('<|body|>', messageText(turn.text));
  });
  parts.push(request.target);
  if (request.reply_to !== null) parts.push('<|re|>', refs.get(request.reply_to) ?? 'unknown');
  parts.push('<|body|>');
  return parts.join('');
}

/** The episode model predicts one body followed by <|end|>. */
export function episodeBody(text: unknown): string {
  return String(text ?? '')
    .split(/<\|(?:end|conv|body|re|s\d+|[a-hz]|c\d+|cx)\|>/, 1)[0]
    ?.replace(/<nl>/g, '\n').replace(/<code>/g, '```\n').replace(/<\/code>/g, '\n```')
    .replace(/<file>/g, '(画像)').replace(/<url>/g, '(リンク)')
    .replace(/<mention>/g, '(だれか)').replace(/<channel>/g, '(チャンネル)')
    .replace(/<time>/g, '(時刻)').trim() ?? '';
}
