import type { JevRecallConversation, JevRecallTurn } from './jev.js';

export interface ArticleRecallPerson { id: string; name: string }

export interface ArticleRecallTurn {
  text: string;
  speaker?: ArticleRecallPerson;
  replyTo?: ArticleRecallPerson;
  mentions?: readonly ArticleRecallPerson[];
}

export interface ArticleRecallConversation {
  current: ArticleRecallTurn;
  recent: readonly ArticleRecallTurn[];
}

const MAX_PEOPLE = 6;
const MAX_RECENT = 3;
const USER_MENTION = /<@!?(\d{15,25})>/gu;
const DISCORD_ID = /\b\d{15,25}\b/gu;

export function prepareRecallConversation(conversation?: ArticleRecallConversation, query?: string) {
  const current = conversation?.current;
  const recent = (conversation?.recent ?? []).filter(turn => turn.text.trim()).slice(-MAX_RECENT);
  const participants = new Map<string, { label: string; name: string }>();
  for (const person of [current?.speaker, current?.replyTo, ...(current?.mentions ?? []),
    ...recent.slice().reverse().map(turn => turn.speaker)]) {
    if (person?.id && !participants.has(person.id)) {
      if (participants.size === MAX_PEOPLE) break;
      participants.set(person.id, { label: `P${participants.size + 1}`, name: person.name });
    }
  }

  const label = (id: string) => participants.get(id)?.label;
  const labels = (ids: readonly string[] | undefined): string[] =>
    [...new Set((ids ?? []).flatMap(id => {
      const code = label(id);
      return code ? [code] : [];
    }))];
  const scrub = (text: string) => text.replace(USER_MENTION, (_, id: string) => `@${label(id) ?? 'ユーザー'}`)
    .replace(DISCORD_ID, (id) => label(id) ?? '[ID]');
  const wireTurn = (turn: ArticleRecallTurn): JevRecallTurn => {
    const speaker = turn.speaker ? label(turn.speaker.id) : undefined;
    const replyTo = turn.replyTo ? label(turn.replyTo.id) : undefined;
    const mentions = labels(turn.mentions?.map(person => person.id));
    return { text: scrub(turn.text), ...(speaker ? { speaker } : {}), ...(replyTo ? { replyTo } : {}),
      ...(mentions.length ? { mentions } : {}) };
  };
  const decision: JevRecallConversation = {
    request: current ? wireTurn(current) : '',
    recent: recent.map(wireTurn),
    ...(participants.size ? { people: [...participants.values()].map(person => ({ ...person, name: scrub(person.name) })) } : {}),
    ...(query ? { query: scrub(query) } : {})
  };
  return { ids: [...participants.keys()], recent: recent.map(turn => turn.text), decision, labels, scrub };
}
