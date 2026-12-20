import { canonicalJson, sha256, validateAutomaticTrigger } from './policy.js';
import { type ConstitutionPolicy, isRecord, type LawInput, type Offense } from './types.js';
import type { CivicFeature, CivicRestrictionBinding } from './civic-role-manifest.js';
import type { SanctionChoice } from './types-service.js';

export const FEATURE_NAMES: Record<CivicFeature, string> = {
  attachments: '添付ファイルの送信',
  threads: 'スレッド・フォーラム投稿の新規作成',
  stream: '画面共有・配信',
  soundboard: 'サウンドボード',
  voice_messages: 'ボイスメッセージ送信',
  invites: '招待の作成',
};
export type SeriousSentence =
  | { kind: 'prison'; profileHash: string; durationSeconds: number; reviewSeconds: null; approvals: number }
  | { kind: 'life'; profileHash: string; durationSeconds: null; reviewSeconds: null; approvals: 0 }
  | { kind: 'life'; profileHash: string; durationSeconds: null; reviewSeconds: number; approvals: number };
export function seriousSentence(s: CivicSentence): s is SeriousSentence {
  return s.kind === 'prison' || s.kind === 'life';
}
export type PreservationRule = {
  kind: 'arrest';
  purpose: 'protect_hearing';
  grounds: string;
  durationSeconds: number;
  reviewSeconds: number;
  profileHash: string;
  scopeChannelIds?: string[];
};
export type CivicSentence =
  | SeriousSentence
  | { kind: 'reprimand' }
  | {
    kind: 'suspended';
    effect: CivicFeature;
    durationSeconds: number;
    probationSeconds: number;
    profileHash: string;
  }
  | { kind: CivicFeature; durationSeconds: number; profileHash: string };

export interface CivicStatute {
  version: 1;
  article: string;
  scope: 'public_messages';
  guidance: string;
  scopeChannelIds?: string[];
  preservation?: PreservationRule;
  options: CivicSentence[];
}

export interface CivicSentencingContext {
  guildId?: string;
  threeLevels?: boolean;
  permanentLife?: boolean;
  bindings: readonly CivicRestrictionBinding[];
  judiciary:
    & Pick<ConstitutionPolicy['judiciary'], 'allowedSanctions' | 'maximumRestrictionSeconds'>
    & Partial<
      Pick<
        ConstitutionPolicy['judiciary'],
        'policeProcedure' | 'defenseMilliseconds' | 'kickApprovals' | 'banApprovals' | 'maximumLifeReviewSeconds'
      >
    >;
}

// Pin the full operative article. Quoting a fragment or changing the vote terms cannot confer authority.
const PARDON_A3_SHA256 = 'e75bd55b258526fd6f42b2f1ffe2efc48e7c0902240e439d9c82c2e61baf7a36';
export function hasCivicPardonAuthority(law: LawInput | null | undefined): boolean {
  if (law?.code !== 'GOVERNANCE-ORGANIZATION' || !Array.isArray(law.provisions?.articles)) return false;
  const matches = law.provisions.articles.filter((article) => article.code === 'A3');
  const text = matches[0]?.text;
  if (matches.length !== 1 || typeof text !== 'string' || sha256(text) !== PARDON_A3_SHA256) return false;
  const published = law.text?.split('\n').filter((line) => /^A3\s/.test(line));
  return published?.length === 1 && published[0] === 'A3 ' + text;
}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error('civic: ' + message);
}
function exact(value: unknown, fields: string[]): asserts value is Record<string, unknown> {
  check(
    isRecord(value) && Object.keys(value).length === fields.length &&
      fields.every((key) => Object.hasOwn(value, key)),
    '法定の項目以外を指定できません。',
  );
}
function feature(value: unknown): asserts value is CivicFeature {
  check(typeof value === 'string' && Object.hasOwn(FEATURE_NAMES, value), 'この機能は制限できません。');
}
function channelIds(value: unknown): asserts value is string[] {
  check(
    Array.isArray(value) && value.length > 0 &&
      value.every((id) => typeof id === 'string' && /^[1-9]\d{16,19}$/.test(id)) &&
      new Set(value).size === value.length,
    '適用チャンネルが不正です。',
  );
}
function seconds(value: unknown, max: number): asserts value is number {
  check(
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 60 && value <= max,
    '期間が法定上限外です。',
  );
}
function humanText(value: unknown, max: number): asserts value is string {
  check(
    typeof value === 'string' && !!value.trim() && value === value.trim() && value.length <= max &&
      !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]|\d{17,20}|<[@#]|@(?:everyone|here|[\w.-]{2,})|https?:\/\/|\b0\d{1,4}[-ー ]?\d{1,4}[-ー ]?\d{3,4}\b|(?:\b(?:ban|kick|timeout)\b|タイムアウト|ロール(?:の)?剥奪|追放|終身刑|拘留|逮捕)/i
        .test(value),
    '条文には一般的な要件と改善方法を記載してください。',
  );
}

/** Strict, court-only alternatives. One harm per law, one capability, one fixed term.
 * A lesser choice can never silently switch to a different restriction. */
function parseCivicStatute(offense: Offense, allowUnboundScope = false): CivicStatute {
  exact(offense, [
    'code',
    'title',
    'elements',
    'sanctions',
    'civic',
    ...(offense.automaticTrigger === undefined ? [] : ['automaticTrigger']),
  ]);
  check(
    /^[A-Z][A-Z0-9_]{0,39}$/.test(offense.code) && Array.isArray(offense.sanctions) &&
      offense.sanctions.length === 0,
    '旧処分と併用できません。',
  );
  humanText(offense.title, 100);
  check(
    Array.isArray(offense.elements) && offense.elements.length >= 1 && offense.elements.length <= 12 &&
      new Set(offense.elements).size === offense.elements.length,
    '各構成要件を一度ずつ記載してください。',
  );
  for (const element of offense.elements) humanText(element, 400);
  if (offense.automaticTrigger !== undefined) {
    exact(offense.automaticTrigger, ['type', 'minimumMessages', 'windowSeconds']);
    check(validateAutomaticTrigger(offense.automaticTrigger), '自動審査の条件が不正です。');
  }
  const value = offense.civic;
  const hasScopeChannelIds = isRecord(value) && Object.hasOwn(value, 'scopeChannelIds');
  const hasPreservation = isRecord(value) && Object.hasOwn(value, 'preservation');
  exact(value, [
    'version',
    'article',
    'scope',
    'guidance',
    'options',
    ...(hasScopeChannelIds ? ['scopeChannelIds'] : []),
    ...(hasPreservation ? ['preservation'] : []),
  ]);
  check(
    value.version === 1 && value.scope === 'public_messages' && typeof value.article === 'string' &&
      /^[A-Z][A-Z0-9_]{0,39}$/.test(value.article),
    '適用対象または根拠条項が不正です。',
  );
  humanText(value.guidance, 300);
  if (value.scopeChannelIds !== undefined) channelIds(value.scopeChannelIds);
  const options = value.options;
  check(Array.isArray(options) && options.length >= 1 && options.length <= 3, '法定選択肢は1〜3件です。');
  exact(options[0], ['kind']);
  check(options[0].kind === 'reprimand', '戒告を最初の選択肢としてください。');
  const parsed: CivicSentence[] = [{ kind: 'reprimand' }];
  if (options.length > 1) {
    const direct: unknown = options[options.length - 1];
    if (isRecord(direct) && (direct.kind === 'life' || direct.kind === 'prison')) {
      exact(direct, ['kind', 'durationSeconds', 'reviewSeconds', 'approvals', 'profileHash']);
      check(
        options.length === 2 && typeof direct.profileHash === 'string' &&
          /^[a-f0-9]{64}$/.test(direct.profileHash) &&
          typeof direct.approvals === 'number' && Number.isSafeInteger(direct.approvals) &&
          direct.approvals >= 0 && direct.approvals <= 100,
        '重大処分には固有の登録と法定承認数が必要です。',
      );
      if (direct.kind === 'prison') {
        seconds(direct.durationSeconds, 365 * 86400);
        check(direct.reviewSeconds === null, '有期刑の終期を変更できません。');
        parsed.push({
          kind: 'prison',
          durationSeconds: direct.durationSeconds,
          profileHash: direct.profileHash,
          reviewSeconds: null,
          approvals: direct.approvals,
        });
      } else {
        check(direct.durationSeconds === null, '無期の指定は明示する必要があります。');
        if (direct.reviewSeconds === null) {
          check(direct.approvals === 0, '永久の終身刑は承認数0の三審制に限ります。');
          parsed.push({
            kind: 'life',
            durationSeconds: null,
            profileHash: direct.profileHash,
            reviewSeconds: null,
            approvals: 0,
          });
        } else {
          seconds(direct.reviewSeconds, 365 * 86400);
          check(direct.reviewSeconds >= 86400, '継続審査には少なくとも一日の期間が必要です。');
          parsed.push({
            kind: 'life',
            durationSeconds: null,
            profileHash: direct.profileHash,
            reviewSeconds: direct.reviewSeconds,
            approvals: direct.approvals,
          });
        }
      }
    } else {
      exact(direct, ['kind', 'durationSeconds', 'profileHash']);
      feature(direct.kind);
      seconds(direct.durationSeconds, 365 * 86400);
      check(
        typeof direct.profileHash === 'string' && /^[a-f0-9]{64}$/.test(direct.profileHash),
        '登録内容のハッシュが不正です。',
      );
      if (options.length === 3) {
        const lesser: unknown = options[1];
        exact(lesser, ['kind', 'effect', 'durationSeconds', 'probationSeconds', 'profileHash']);
        check(
          lesser.kind === 'suspended' && lesser.effect === direct.kind &&
            lesser.durationSeconds === direct.durationSeconds &&
            lesser.profileHash === direct.profileHash,
          '猶予できるのは同じ機能・同じ期間の処分だけです。',
        );
        seconds(lesser.probationSeconds, 365 * 86400);
        parsed.push({
          kind: 'suspended',
          effect: direct.kind,
          durationSeconds: direct.durationSeconds,
          probationSeconds: lesser.probationSeconds,
          profileHash: direct.profileHash,
        });
      }
      parsed.push({ kind: direct.kind, durationSeconds: direct.durationSeconds, profileHash: direct.profileHash });
    }
  }
  let preservation: PreservationRule | undefined;
  if (hasPreservation) {
    const p = value.preservation;
    check(isRecord(p), '保全の根拠が不明です。');
    const bound = Object.hasOwn(p, 'scopeChannelIds');
    exact(p, [
      'kind',
      'purpose',
      'grounds',
      'durationSeconds',
      'reviewSeconds',
      'profileHash',
      ...(bound ? ['scopeChannelIds'] : []),
    ]);
    check(
      p.kind === 'arrest' && p.purpose === 'protect_hearing' && typeof p.profileHash === 'string' &&
        /^[a-f0-9]{64}$/.test(p.profileHash) && parsed.some(seriousSentence),
      '保全は法定の重大事件に限ります。',
    );
    seconds(p.durationSeconds, 86400);
    seconds(p.reviewSeconds, 86400);
    humanText(p.grounds, 300);
    check(allowUnboundScope || bound, '保全対象の適用チャンネルがありません。');
    if (bound) channelIds(p.scopeChannelIds);
    preservation = {
      kind: 'arrest',
      purpose: 'protect_hearing',
      grounds: p.grounds,
      durationSeconds: p.durationSeconds,
      reviewSeconds: p.reviewSeconds,
      profileHash: p.profileHash,
      ...(bound ? { scopeChannelIds: [...p.scopeChannelIds as string[]] } : {}),
    };
  }
  if (parsed.some((option) => option.kind !== 'reprimand')) {
    check(allowUnboundScope || value.scopeChannelIds !== undefined, '登録済み適用チャンネルがありません。');
  }
  return {
    version: 1,
    article: value.article,
    scope: 'public_messages',
    guidance: value.guidance,
    ...(value.scopeChannelIds !== undefined ? { scopeChannelIds: [...value.scopeChannelIds as string[]] } : {}),
    ...(preservation ? { preservation } : {}),
    options: parsed,
  };
}

export function readCivicStatute(offense: Offense): CivicStatute {
  return parseCivicStatute(offense);
}

/** Bind a fresh model draft to every channel in its registered role profile.
 * The model may select a registered feature hash, but may never select channels. */
export function bindCivicScopeChannels(
  offense: Offense,
  context: CivicSentencingContext,
  incumbent?: Offense,
): void {
  const statute = parseCivicStatute(offense, true);
  check(
    !statute.options.some((option) => option.kind === 'life' && option.reviewSeconds !== null),
    '新たな終身刑に旧法の定期審査を指定できません。',
  );
  // A preserved scope in an amendment is acceptable only as an exact copy of the
  // incumbent binding. All scopes are then derived again from the live manifest.
  if (statute.scopeChannelIds !== undefined || statute.preservation?.scopeChannelIds !== undefined) {
    const prior = incumbent?.civic !== undefined && incumbent.code === offense.code
      ? readCivicStatute(incumbent)
      : null;
    const old = prior?.options.find((s) => s.kind !== 'reprimand' && s.kind !== 'suspended');
    const next = statute.options.find((s) => s.kind !== 'reprimand' && s.kind !== 'suspended');
    check(
      prior &&
        (!statute.scopeChannelIds ||
          (old && next && old.kind === next.kind && old.profileHash === next.profileHash &&
            canonicalJson(prior.scopeChannelIds) === canonicalJson(statute.scopeChannelIds))) &&
        (!statute.preservation?.scopeChannelIds ||
          (prior.preservation && prior.preservation.profileHash === statute.preservation.profileHash &&
            canonicalJson(prior.preservation.scopeChannelIds) ===
              canonicalJson(statute.preservation.scopeChannelIds))),
      'モデルが適用チャンネルを指定できません。',
    );
  }
  const restricted = statute.options.find((option) => option.kind !== 'reprimand');
  if (!restricted) return;
  const kind = restricted.kind === 'suspended' ? restricted.effect : restricted.kind;
  const hash = restricted.profileHash;
  const matches = context.bindings.filter((binding) => binding.kind === kind && binding.profileHash === hash);
  check(matches.length === 1, '法律に対応する機能または登録範囲を確認できません。');
  const ids = [...matches[0]!.scopeChannelIds];
  channelIds(ids);
  check(
    !statute.scopeChannelIds || canonicalJson(ids) === canonicalJson(statute.scopeChannelIds),
    '改正前の登録範囲が変更されました。',
  );
  const civic = offense.civic as Record<string, unknown>;
  civic.scopeChannelIds = ids;
  if (statute.preservation) {
    const arrest = context.bindings.filter((binding) =>
      binding.kind === 'arrest' && binding.profileHash === statute.preservation?.profileHash
    );
    check(arrest.length === 1, '保全の登録範囲を確認できません。');
    const target = [...arrest[0]!.scopeChannelIds];
    channelIds(target);
    check(
      !statute.preservation.scopeChannelIds ||
        canonicalJson(target) === canonicalJson(statute.preservation.scopeChannelIds),
      '改正前の保全範囲が変更されました。',
    );
    (civic.preservation as Record<string, unknown>).scopeChannelIds = target;
  }
}

export function sentenceLabel(s: CivicSentence): string {
  if (s.kind === 'reprimand') return '戒告（権限の変更なし）';
  if (s.kind === 'suspended') {
    return `${FEATURE_NAMES[s.effect]}の制限${s.durationSeconds}秒、執行猶予${s.probationSeconds}秒`;
  }
  if (s.kind === 'prison') {
    return `刑務所（指定チャンネルの投稿制限${s.durationSeconds}秒、${
      s.approvals === 0 ? '人間の承認なし' : `独立承認${s.approvals}人`
    }）`;
  }
  if (s.kind === 'life') {
    if (s.reviewSeconds === null) return '終身刑（指定チャンネルの投稿制限、永久、人間の承認なし、定期審査なし）';
    return `終身刑（指定チャンネルの投稿制限、${
      s.approvals === 0 ? '人間の承認なし' : `独立承認${s.approvals}人`
    }、${s.reviewSeconds}秒ごとに司法審査）`;
  }
  return `${FEATURE_NAMES[s.kind]}の制限${s.durationSeconds}秒`;
}

export function civicArticle(offense: Offense): { code: string; text: string } {
  const law = readCivicStatute(offense);
  const trigger = offense.automaticTrigger;
  const profile = law.options.find((s) => s.kind !== 'reprimand');
  const lines = [
    `${law.article}　${offense.title}`,
    '役職を問わず、公開の会話で本人が行った投稿について、以下の全要件が立証された場合に限る。',
    ...offense.elements!.map((element, i) => `（${i + 1}）${element}`),
    isRecord(trigger)
      ? `通報のほか、${trigger.windowSeconds}秒間に${trigger.minimumMessages}件以上の投稿があれば自動で審査を開始できる。件数だけで違反とはしない。`
      : '通報によって審査を開始する。',
    '弁明と裁判を経て、必要最小限の一つを選ぶ。上訴期間中および上訴審中は執行しない。',
    ...law.options.map((s) => `・${sentenceLabel(s)}`),
    '改善の指針　' + law.guidance,
  ];
  if (profile) {
    channelIds(law.scopeChannelIds);
    lines.push('機能制限は次の登録済みチャンネル内に限る。既存の役職は変更しない。');
    lines.push(...law.scopeChannelIds!.map((id) => `適用チャンネル　<#${id}>`));
    lines.push('登録内容のSHA-256　' + profile.profileHash);
  } else check(law.scopeChannelIds === undefined, '戒告のみの法に適用チャンネルを指定できません。');
  if (law.options.some((s) => s.kind === 'suspended')) {
    lines.push(
      '猶予中は権限を制限しない。同じ要件の新たな行為が猶予中にあり、別件の確定判決で同じ機能の実制限が選ばれた場合に限り猶予を取り消す。猶予期間が満了すれば失効する。',
    );
  }
  if (profile && seriousSentence(profile)) {
    lines.push(
      '重大処分は対象チャンネルでの新規投稿、スレッド作成と返信だけを制限する。一般の会話、議会、法令閲覧、裁判への参加を維持する。',
    );
    if (profile.approvals === 0) {
      lines.push(
        '重大処分は独立した三段階の司法手続を必須とする。一審、上訴審、最終審の各段階で、独立した全裁判席が有責と同じ重大処分の必要性を全員一致で認めなければならない。一段階でも一致しない場合は重大処分を選べない。',
      );
      lines.push(
        '本人は上訴審と最終審のそれぞれで、審理前に理由と根拠を提出できる。各裁判所は提出内容と開示済みの証拠を個別に審査し、その段階の全席が理由を示して全員一致した場合に限り次へ進む。人間による承認・拒否・拒否権は設けない。',
      );
    } else {
      lines.push(
        '警察の送致後、一審と上訴審の各有責判断について、法定の全席が同じ重大処分の必要性を認めた場合だけ選べる。',
      );
      lines.push(
        '上訴終了後、組織法の公開承認手続で当事者以外の特別有権者による法定数の承認が必要となる。拒否成立、期限切れまたは確認不能のときは執行しない。',
      );
    }
    if (profile.kind === 'life' && profile.reviewSeconds === null) {
      lines.push(
        '終期を定めず、定期的な延長手続を行わない。組織法A3に基づく個別恩赦が成立すれば残刑を免除する。裁判所の無効判断は恩赦と別に扱う。',
      );
    } else if (profile.kind === 'life') {
      lines.push(
        '終期は定めない。執行の許可は法定上限内の一期間ごとに失効する。本人は各期間の最初の4分の3の間に一度意見を提出できる。最後の4分の1に裁判所が開示資料と本人の意見を審査し、継続の必要性と最小限性を全席が確認した場合だけ次の一期間を許可する。確認できなければ解除し、再開しない。',
      );
    }
  }
  const p = law.preservation;
  if (p) {
    channelIds(p.scopeChannelIds);
    lines.push(
      '保全の個別要件　' + p.grounds,
      `逮捕は有罪認定に用いない。警察が重大事件として送致し、初回の証拠開示と答弁通知から${p.reviewSeconds}秒以内に裁判所の全席が現在の具体的な審理妨害、より軽い手段の不足と答弁手段を確認した場合に限る。`,
      `妨害行為のあった下記チャンネルに限り、新規投稿、スレッド作成と返信を最長${p.durationSeconds}秒制限する。期間の延長・再開をしない。同じ人について当初の保全期限まで別件と重ねない。`,
      '本人の異議、回答完了、答弁期限、不服期限、根拠喪失のいずれかで直ちに終了する。結果を公開し、同事件の有期刑から実際の保全時間を差し引く。',
      ...p.scopeChannelIds.map((id) => `保全チャンネル　<#${id}>`),
      '保全登録のSHA-256　' + p.profileHash,
    );
  }
  return { code: law.article, text: lines.join('\n') };
}

/** Existing votes and judgments bind the original text byte for byte. */
export function matchingCivicArticle(offense: Offense, text: unknown) {
  const legacy = civicArticle(offense);
  if (text === legacy.text) return legacy;
  const numbered = numberedCivicArticle(offense);
  return text === numbered.text ? numbered : draftCivicArticle(offense);
}

function period(seconds: number): string {
  for (const [unit, label] of [[86400, '日'], [3600, '時間'], [60, '分']] as const) {
    if (seconds % unit === 0) return String(seconds / unit) + label;
  }
  return String(seconds) + '秒';
}

function conciseSentence(s: CivicSentence): string {
  switch (s.kind) {
    case 'reprimand': return '戒告';
    case 'life': return '終身刑';
    case 'prison': return '有期刑（' + period(s.durationSeconds) + '）';
    case 'suspended': return FEATURE_NAMES[s.effect] + 'の制限（' + period(s.durationSeconds) + '、執行猶予' + period(s.probationSeconds) + '）';
    default: return FEATURE_NAMES[s.kind] + 'の制限（' + period(s.durationSeconds) + '）';
  }
}

function numberedCivicArticle(offense: Offense) {
  const law = readCivicStatute(offense);
  const profile = law.options.find(s => s.kind !== 'reprimand');
  const trigger = offense.automaticTrigger;
  const numerals = '一 二 三 四 五 六 七 八 九 十 十一 十二'.split(' ');
  const lines = [
    '第一条（' + offense.title + '）',
    '役職を問わず、本人の公開投稿が次の各号のすべてに該当するときに限り、本条を適用する。',
    ...offense.elements!.map((e, i) => '　' + numerals[i] + '　' + e),
  ];
  let n = 1;
  const add = (body: string) => lines.push(String(++n).replace(/\d/g, d => String.fromCharCode(0xff10 + Number(d))) + '　' + body);
  add(isRecord(trigger)
    ? '通報により、又は' + trigger.windowSeconds + '秒間に' + trigger.minimumMessages + '件以上の投稿があったときに自動で審査を開始する。件数のみで違反を認定しない。'
    : '通報により審査を開始する。');
  add('裁判所は本人に弁明の機会を与え、各号の事実がすべて立証されたときに限り、' +
    (profile ? law.options.map(conciseSentence).join('、') + 'のうち必要最小限の一つを科す。' : '戒告を科す。') +
    '上訴期間中及び上訴審中は執行しない。');
  if (profile) {
    channelIds(law.scopeChannelIds);
    const serious = seriousSentence(profile);
    add('制限は' + law.scopeChannelIds!.map(id => '<#' + id + '>').join('、') +
      (serious ? 'での新規投稿、スレッド作成及び返信' : 'での当該機能の利用') + 'に限る。既存の役職は変更しない。一般の会話、議会、法令閲覧及び裁判への参加を保障する。');
    if (serious) {
      check(profile.approvals === 0 && (profile.kind !== 'life' || profile.reviewSeconds === null), '新規の重大処分には三審制を用いてください。');
      add((profile.kind === 'life' ? '終身刑' : '有期刑') + 'は、一審、上訴審及び最終審の各審で、全裁判席が有責及び同一の刑の必要性を理由とともに全員一致で認めた場合に限る。各審は独立して開示証拠と弁明を審査し、本人は後二審の各審理前に理由と根拠を提出できる。人による承認又は拒否の手続は置かない。');
      if (profile.kind === 'life') add('終身刑に終期及び定期審査を設けない。組織法の恩赦規定に基づく個別恩赦により残刑を免除する。裁判所による無効判断を妨げない。');
    }
  } else check(law.scopeChannelIds === undefined, '戒告のみの法に適用チャンネルを指定できません。');
  if (law.options.some(s => s.kind === 'suspended')) {
    add('執行猶予中は制限を行わない。猶予中の新たな同一要件の行為について、別の確定判決で同じ機能の実制限が選ばれた場合に限り、猶予を取り消す。期間満了で失効する。');
  }
  const p = law.preservation;
  if (p) {
    channelIds(p.scopeChannelIds);
    add('逮捕の個別要件は次のとおりとする。' + p.grounds);
    add('重大事件の送致後、初回の証拠開示及び答弁通知から' + period(p.reviewSeconds) + '以内に、裁判所の全席が現に具体的な審理妨害があり、より軽い手段では足りず、答弁手段が確保されていると認めた場合に限り、逮捕できる。逮捕を有罪認定に用いない。');
    add('逮捕による制限は妨害のあった' + p.scopeChannelIds.map(id => '<#' + id + '>').join('、') + 'の新規投稿、スレッド作成及び返信に限り、最長' + period(p.durationSeconds) + 'とする。延長、再開及び当初の期限までの別件との重複を認めない。');
    add('本人の異議、回答完了、答弁期限、不服期限又は根拠の喪失により直ちに解除する。結果を公開し、同事件の有期刑から実際の制限時間を差し引く。');
  }
  lines.push('', '〔改善の指針〕' + law.guidance);
  return { code: law.article, text: lines.join('\n') };
}

// Keep the two earlier renderings immutable for existing votes, cases and appeals.
export function draftCivicArticle(offense: Offense) {
  const law = readCivicStatute(offense);
  const profile = law.options.find(s=>s.kind!=='reprimand');
  const trigger = offense.automaticTrigger;
  const facts = offense.elements!;
  const lines = ['第一条（'+offense.title+'）'];
  if (facts.length === 1) {
    const fact=facts[0]!;
    if (fact==='リンク共有以外のチャンネルに広告を掲載した。自作の記事又はプログラムの共有だけでは広告に当たらない。')
      lines.push('広告は「リンク共有」だけに掲載できる。自作の記事やプログラムを紹介するだけなら広告には当たらない。');
    else if (fact==='本人がこのサーバーを拠点に、具体的な攻撃の実行を呼びかけ、調整し、又は主導した。')
      lines.push('このサーバーを拠点に、具体的な攻撃を呼びかけたり、手配・指揮したりしてはならない。');
    else lines.push(fact);
  }
  else lines.push('次のすべてを満たす場合に限る。',...facts.map((fact,i)=>'（'+(i+1)+'）'+fact));
  if (law.guidance!=='広告はリンク共有に掲載する。' || !lines[1]?.startsWith('広告は「リンク共有」だけに')) lines.push(law.guidance);
  let n=1;
  function add(label:string, body:string) {
    lines.push(String(++n).replace(/\d/g,d=>String.fromCharCode(0xff10+Number(d)))+'　【'+label+'】'+body);
  }
  add('審査', '役職にかかわらず、本人の公開投稿だけを対象とする。'+
    (isRecord(trigger)
      ? '通報があったとき、または'+trigger.windowSeconds+'秒間に'+trigger.minimumMessages+'件以上の投稿があったときに審査を始める。件数だけで違反とはしない。'
      : '通報を受けて審査を始める。'));
  const choices=law.options.map(conciseSentence);
  add('処分','裁判所は本人に弁明の機会を与える。全条件が立証された場合に限り、'+
    (profile ? choices.join('、')+'から必要最小限の一つを選ぶ。' : '戒告する。')+
    '上訴の受付中と審理中は執行しない。');
  if (profile) {
    channelIds(law.scopeChannelIds);
    const serious=seriousSentence(profile);
    add('制限の範囲',law.scopeChannelIds!.map(id=>'<#'+id+'>').join('、')+
      (serious?'での投稿、スレッド作成、返信':'での当該機能')+'だけを制限する。役職は変えず、一般の会話、議会、法令の閲覧、裁判への参加を保障する。');
    if (serious) {
      check(profile.approvals===0 && (profile.kind!=='life'||profile.reviewSeconds===null),'新規の重大処分には三審制を用いてください。');
      add('三審制',(profile.kind==='life'?'終身刑':'有期刑')+'には、一審、上訴審及び最終審の各審で、違反と同じ刑の必要性について理由を示した全員一致の判断を要する。各審は開示された証拠と弁明を独立に審査する。本人は上訴審と最終審の前にも理由と根拠を出せる。人による承認・拒否は行わない。');
      if (profile.kind==='life') add('期間','終身刑に期限と定期審査はない。組織法による個別恩赦で残刑を免除する。裁判所は無効と判断できる。');
    }
  } else check(law.scopeChannelIds===undefined,'戒告のみの法に適用チャンネルを指定できません。');
  if (law.options.some(s=>s.kind==='suspended'))
    add('執行猶予','猶予中は制限しない。猶予中に同じ要件の行為があり、別の確定判決で同じ機能の実制限が決まった場合だけ猶予を取り消す。期間が過ぎれば失効する。');
  // The arrest clauses are shared verbatim. Their deadlines and release grounds are binding.
  if(law.preservation) {
    const prior=numberedCivicArticle(offense).text.split('\n');
    const first=prior.findIndex(line=>line.includes('　逮捕の個別要件'));
    check(first>0,'保全の要件がありません。');
    lines.push(...prior.slice(first,first+4));
  }
  return { code:law.article, text:lines.join('\n') };
}

/** Called again on the exact ballot body and in the enactment transaction. */
export function validateCivicPenalLaw(draft: LawInput, context?: CivicSentencingContext): void {
  const p = draft.provisions;
  check(
    p && Object.keys(p).every((k) => ['articles', 'offenses', 'sanctionDefinitions', 'governance'].includes(k)) &&
      Array.isArray(p.offenses) && p.offenses.length === 1 && Array.isArray(p.articles) &&
      p.articles.length === 1 &&
      Array.isArray(p.sanctionDefinitions) && p.sanctionDefinitions.length === 0 &&
      (p.governance === undefined || (Array.isArray(p.governance) && p.governance.length === 0)),
    '一つの処罰法に別の要件や権限を混ぜることはできません。',
  );
  check(context && context.judiciary.allowedSanctions.includes('warning'), '戒告を定める権限がありません。');
  const offense = p.offenses[0]!;
  const statute = readCivicStatute(offense);
  const profileBound = statute.options.some((option) => option.kind !== 'reprimand');
  if (profileBound) {
    channelIds(statute.scopeChannelIds);
    const restricted = statute.options.find((option) => option.kind !== 'reprimand')!;
    const kind = restricted.kind === 'suspended' ? restricted.effect : restricted.kind;
    const bindings = context?.bindings.filter((row) =>
      row.kind === kind && row.profileHash === restricted.profileHash
    ) ?? [];
    check(
      bindings.length === 1 &&
        canonicalJson(statute.scopeChannelIds) === canonicalJson(bindings[0]!.scopeChannelIds),
      '適用チャンネルが登録範囲と一致しません。',
    );
  } else check(statute.scopeChannelIds === undefined, '戒告のみの法に適用チャンネルを指定できません。');
  if (statute.preservation) {
    const p = statute.preservation;
    const policy = context.judiciary.policeProcedure;
    check(
      policy && p.durationSeconds <= policy.detentionMaximumSeconds &&
        p.durationSeconds * 1000 <= policy.contestMilliseconds &&
        (p.reviewSeconds + p.durationSeconds) * 1000 <= Number(context.judiciary.defenseMilliseconds) &&
        p.scopeChannelIds?.length === 1 && context.bindings.some((b) =>
          b.kind === 'arrest' && b.profileHash === p.profileHash &&
          canonicalJson(b.scopeChannelIds) === canonicalJson(p.scopeChannelIds)
        ),
      '法定の保全期間または登録範囲を確認できません。',
    );
  }
  const article = matchingCivicArticle(offense, draft.text);
  check(
    canonicalJson(p.articles[0]) === canonicalJson(article) && draft.text === article.text &&
      article.text.length <= 4000,
    '公開条文と実行定義が一致しません。',
  );
  humanText(draft.title, 100);
  if (draft.summary !== undefined && draft.summary !== null) humanText(draft.summary.replace(/終身刑/g,'無期限の刑'), 1000);
  else check(Number.isSafeInteger(draft.id) && Number(draft.id) > 0, '法案の要約がありません。');
  for (const option of readCivicStatute(offense).options) {
    if (option.kind === 'reprimand') continue;
    if (seriousSentence(option) && option.approvals === 0) {
      check(context.threeLevels === true, '人間の承認を省く重大処分には三審制の施行が必要です。');
    }
    const kind = option.kind === 'suspended' ? option.effect : option.kind;
    if (option.kind === 'life' && option.reviewSeconds === null) {
      check(context.permanentLife === true, '組織法A3による永久の終身刑と個別恩赦の授権がありません。');
    } else if (option.kind === 'life') {
      check(
        Number(context.judiciary.maximumLifeReviewSeconds) >= option.reviewSeconds,
        '組織法による独立した継続審査の授権がありません。',
      );
    }
    const term = option.kind === 'life' ? option.reviewSeconds : option.durationSeconds;
    check(
      context.judiciary.allowedSanctions.includes('restriction') &&
        (term === null || term <= context.judiciary.maximumRestrictionSeconds) &&
        (!seriousSentence(option) || option.approvals === 0 ||
          option.approvals >=
            Math.max(Number(context.judiciary.banApprovals), Number(context.judiciary.kickApprovals))) &&
        context.bindings.some((r) => r.kind === kind && r.profileHash === option.profileHash),
      '法律に対応する機能または登録範囲を確認できません。',
    );
  }
}

export function civicChoice(statute: CivicStatute, choice: unknown): CivicSentence {
  exact(choice, ['type', 'definitionCode']);
  const result = statute.options.find((option) => option.kind === choice.definitionCode);
  check(choice.type === 'civic' && result, '成立法にない処分・期間は指定できません。');
  return result;
}
export function leastCivicChoice(
  statute: CivicStatute,
  choices: readonly unknown[],
  original?: unknown,
): SanctionChoice {
  check(choices.length > 0, '処分判断がありません。');
  const ceiling = original == null
    ? statute.options.length - 1
    : statute.options.indexOf(civicChoice(statute, original));
  const indices = choices.map((choice) => statute.options.indexOf(civicChoice(statute, choice)));
  check(indices.every((i) => i <= ceiling), '原判断を超える処分はできません。');
  return { type: 'civic', definitionCode: statute.options[Math.min(...indices)]!.kind };
}
