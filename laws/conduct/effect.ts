import { enactmentAt } from '../../host/physics/enactment-history.js';
import { SnowflakeUtil } from 'discord.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { caseCharge, complaintRule, type ComplaintCaseRow } from './complaints.js';
import { sha256Hex } from '../shared/polity-utils.js';
import { INITIAL_SERVER_STATUTES, resolveStatuteForRuleId, type PoliceStatuteDefinition } from './index.js';
import { BANNED_WORDS, FLOOD_EXEMPT_CHANNEL_IDS, POLICE_THRESHOLDS, PROMO_CHANNEL_IDS } from './rules.js';

// A rule becomes enforceable when the running installation first registers it.
// Neither the date of a Git commit nor the time of a later report is that date.
const KEY = 'conduct-in-force:v1';
interface Edition {
  readonly statuteId: string;
  readonly revision: string;
  readonly effectiveAtMs: number;
  readonly commit: string;
}
type Registry = Readonly<Record<string, Edition>>;
export interface EventTime {
  readonly messageId?: string | null;
  readonly occurredAtMs?: number | null;
}
export const effectRule = {
  text: '新しい禁止事項や重い処分は、施行前の投稿には適用しません。判断の基準は元の投稿日時です。',
  declined: '投稿時に適用できるルールを確認できないため、裁判や処分には進みません。',
  release: '制限の根拠となる行為と適用時期を確認できないため、制限を解除します。',
  dismissal: '行為の時点でこの条文が施行されていたことを確認できないため、処分しません。',
  instruction: '各条文の施行前の行為は対象外。過去の会話は文脈に限り、施行前の投稿を新たな違反、回数、加重の根拠に含めない。通報・編集・発見時刻で投稿時刻を置き換えない。',
} as const;
const validMs = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n <= 8_640_000_000_000_000;

function revisionOf(law: PoliceStatuteDefinition): string {
  // Explanatory headings, display order and unrelated releases do not change
  // when a prohibition began. Detector inputs are part of its definition.
  // Filing instructions change who can request a trial. They do not make
  // otherwise unrelated threats or scams newly prohibited.
  const elements = law.elements.filter(line => line !== complaintRule.how && line !== complaintRule.condition);
  const spam = law.detectorRuleIds.includes('police/banned-word');
  const promotion = law.detectorRuleIds.some(rule => rule === 'police/invite-spam' || rule === 'signal/off-channel-promo');
  return sha256Hex(JSON.stringify([
    law.id, elements, law.explicitExemptions, law.enforcementPosture,
    law.detectorRuleIds, law.arrestCriteria, law.sanctionGuideline, law.protectiveGuidance,
    spam && [BANNED_WORDS, FLOOD_EXEMPT_CHANNEL_IDS, POLICE_THRESHOLDS],
    promotion && [PROMO_CHANNEL_IDS, PROMO_CHANNEL_IDS[0] ?? ''],
  ]));
}

function savedEditions(storage: PolityStorage): Registry {
  const state = storage.getLawKv<Registry>('police', KEY);
  return state && typeof state === 'object' && !Array.isArray(state) ? state : {};
}

// A stale process must not borrow an effective date for a different revision.
const installed = new Map<string, string>();
function editions(storage: PolityStorage): Registry {
  const state = savedEditions(storage);
  const active: Record<string, Edition> = {};
  for (const { id } of INITIAL_SERVER_STATUTES) {
    const item = state[id];
    if (item?.statuteId === id && item.revision && item.revision === installed.get(id) &&
        validMs(item.effectiveAtMs) && item.commit) active[id] = item;
  }
  return active;
}

export function activateConduct(storage: PolityStorage, nowMs: number, commit: string): void {
  if (!validMs(nowMs)) throw new Error('行為規範の施行時刻を確認できません。');
  const prior = savedEditions(storage);
  const current: Record<string, Edition> = {};
  for (const law of INITIAL_SERVER_STATUTES) {
    const revision = revisionOf(law);
    installed.set(law.id, revision);
    const old = prior[law.id];
    current[law.id] = old?.statuteId === law.id && old.revision === revision && old.commit && validMs(old.effectiveAtMs)
      ? old : { statuteId: law.id, revision, effectiveAtMs: nowMs, commit: commit || 'local' };
  }
  // Omit repealed articles. Re-adopting an old text begins a new interval.
  if (JSON.stringify(current) !== JSON.stringify(prior)) storage.setLawKv('police', KEY, current, nowMs);
}

// Discord IDs also establish the original time for pre-migration cases. A
// contradictory, later timestamp must never move an older post past a cutoff.
export function eventTime(source: EventTime, nowMs: number): number | null {
  if (!validMs(nowMs)) return null;
  const observed = source.occurredAtMs;
  if (observed != null && (!validMs(observed) || observed > nowMs)) return null;
  const id = source.messageId ?? '';
  const original = /^\d{16,20}$/u.test(id) ? SnowflakeUtil.timestampFrom(id) : null;
  if (original != null && (!validMs(original) || original > nowMs)) return null;
  return original != null ? Math.min(original, observed ?? original) : observed ?? null;
}

export function applicableStatutes(storage: PolityStorage, source: EventTime, nowMs: number): Edition[] {
  const occurredAtMs = eventTime(source, nowMs);
  if (!occurredAtMs) return [];
  if (storage.enactments?.length && !enactmentAt(storage.enactments, occurredAtMs)) return [];
  const active = editions(storage);
  return Object.values(active).filter(e => e.effectiveAtMs <= occurredAtMs);
}

// A legacy unclassified referral is safe only if every possible article was
// already available. Once an article is selected, only that article matters.
export function lawAtEvent(storage: PolityStorage, source: EventTime, ruleId: string, nowMs: number) {
  const occurredAtMs = eventTime(source, nowMs);
  if (!occurredAtMs) return null;
  const enactment = enactmentAt(storage.enactments ?? [], occurredAtMs);
  const available = applicableStatutes(storage, { occurredAtMs }, nowMs);
  const statute = resolveStatuteForRuleId(ruleId);
  if (!statute) return ruleId === 'police/member-report' && available.length === INITIAL_SERVER_STATUTES.length
    ? { occurredAtMs, enactment } : null;
  const edition = available.find(e => e.statuteId === statute.id);
  return edition ? { occurredAtMs, enactment, statuteId: edition.statuteId, appliedLaw: edition } : null;
}

export function referralLaw(input: { ruleId: string; statuteId?: string; arrestRuleId?: string }): string {
  return input.ruleId === 'police/member-report' ? input.statuteId ?? input.arrestRuleId ?? input.ruleId : input.ruleId;
}

export const statuteField = {
  type: ['string', 'null'], enum: [...INITIAL_SERVER_STATUTES.map(law => law.id), null],
  description: '起訴する場合は投稿時に施行済みの該当条文の ID を指定する。不問なら null。',
};

export function timingForCase(storage: PolityStorage, row: { message_id: string | null; created_at_ms: number },
  verdict: { occurredAtMs?: unknown; appliedLaw?: unknown; enactment?: unknown }, ruleId: string) {
  const t = verdict.occurredAtMs;
  if (t != null && !validMs(t)) return null;
  const source = { messageId: row.message_id, occurredAtMs: t };
  const occurredAtMs = eventTime(source, row.created_at_ms);
  if (!occurredAtMs) return null;
  const enactment = enactmentAt(storage.enactments ?? [], occurredAtMs);
  if (verdict.enactment !== undefined) {
    const prior = verdict.enactment as Partial<NonNullable<typeof enactment>> | null;
    if (!enactment || prior?.sequence !== enactment.sequence || prior.commit !== enactment.commit ||
        prior.atMs !== enactment.atMs || prior.kind !== enactment.kind) return null;
  }
  const saved = verdict.appliedLaw as Partial<Edition> | undefined;
  // An older case may predate the required article field. It can be reviewed
  // under a surviving article, but conviction still checks that specific one.
  if (!saved && ruleId === 'police/member-report') {
    return occurredAtMs && applicableStatutes(storage, source, row.created_at_ms).length ? { occurredAtMs, enactment } : null;
  }
  const timing = lawAtEvent(storage, source, ruleId, row.created_at_ms);
  if (saved && (saved.statuteId !== timing?.appliedLaw?.statuteId ||
      saved.commit !== timing?.appliedLaw?.commit || saved.revision !== timing?.appliedLaw?.revision || saved.effectiveAtMs !== timing?.appliedLaw?.effectiveAtMs)) return null;
  return timing;
}

// A final judgment retains its original authority across amendments. Records
// predating this register are reviewed on appeal, never retroactively annulled
// in bulk. A pretrial hold, in contrast, always needs a currently viable case.
export function continuingAuthority(storage: PolityStorage,
  row: ComplaintCaseRow & { created_at_ms: number; status: string }, decision: Record<string, unknown>) {
  const stage = row.status === 'adjudicating' ? decision.trialStage ?? decision.status : row.status;
  if (stage === 'sanctioned') {
    if (!decision.appliedLaw) return true;
    const original = decision.appliedLaw as Partial<Edition>;
    const occurredAtMs = eventTime({ occurredAtMs: Number(decision.occurredAtMs), messageId: row.message_id }, row.created_at_ms);
    return !!occurredAtMs && validMs(original.effectiveAtMs) && original.effectiveAtMs <= occurredAtMs &&
      original.statuteId === decision.statuteId;
  }
  if (stage !== 'awaiting_defense') return false;
  const charge = caseCharge(row, decision);
  return charge.mayDetain && !!timingForCase(storage, row, decision, charge.ruleId);
}

export function effectiveDates(storage: PolityStorage): Record<string, number> {
  return Object.fromEntries(Object.values(editions(storage)).map(e => [e.statuteId, e.effectiveAtMs]));
}

export function effectNotice(storage: PolityStorage): string {
  const active = editions(storage);
  return INITIAL_SERVER_STATUTES.map(law => {
    const from = active[law.id]?.effectiveAtMs;
    return law.id + '　' + (validMs(from) ? new Date(from).toISOString() + ' 施行' : '施行未確認');
  }).join('\n');
}
