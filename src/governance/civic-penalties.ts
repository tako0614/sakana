import { plainAmendment } from './plain-law.js';
import { CLEANUP_CODE, CLEANUP_GUILD, CLEANUP_TEXT, matchesCleanupLaw } from './civic-cleanup-law.js';
import { getLaw } from './db.js';
import { hasCivicPardonAuthority, readCivicStatute } from './civic-sentencing.js';
import { type CivicPolicy, type ConstitutionPolicy, type GovernanceGuild, isRecord } from './types.js';
import { civicCustodyBindings, civicRoleBindings } from './civic-role-manifest.js';
import { type CivicSentencingContext, validateCivicPenalLaw } from './civic-sentencing.js';
import { canonicalJson, sha256 } from './policy.js';
import { validateCivicPolicy } from './civic-policy.js';
import type { LawArticle, LawInput, LegalDefinition, Offense, RestrictionDefinition } from './types.js';

const LEGACY_SANCTIONS = new Set(['warning', 'restriction', 'timeout', 'kick', 'ban']);
const PENALTY_LANGUAGE =
  /(罰|制裁|処分|違反|犯罪|拘留|拘禁|追放|停止|禁止|してはならない|警告|退会|\b(?:ban|kick|timeout|warning|restriction|punish(?:ment)?|offen[cs]e|sanction)\b)/i;
const NEGATED_PENALTY =
  /(新しい|本法に)?罰則(?:は|を)?(?:設けない|ありません|ない|廃止する|削除する|撤廃する)|(?:制裁|処分)を(?:廃止する|削除する|撤廃する)|処罰しない|制裁しない/g;

function denied(reason: string): never {
  throw new Error(`civic: 登録された機能別処分以外の処罰権限を追加・変更できません (${reason})`);
}

function penaltyText(text: unknown): boolean {
  return typeof text === 'string' && PENALTY_LANGUAGE.test(text.replace(NEGATED_PENALTY, ''));
}

function rows<T>(value: T[] | undefined, label: string): T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) denied(`${label} が配列ではありません`);
  return value;
}

function keyed<T>(value: T[], key: (item: T) => string, label: string): Map<string, T> {
  const result = new Map<string, T>();
  for (const item of value) {
    const id = key(item);
    if (!id || result.has(id)) denied(`${label} の識別子が重複または不明です`);
    result.set(id, item);
  }
  return result;
}

function same(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

function penaltyLines(text: unknown): string[] {
  return typeof text === 'string'
    ? text.split('\n').map((line) => line.trim()).filter((line) => penaltyText(line))
    : [];
}

function civicParliamentOnly(
  next: LegalDefinition,
  old: LegalDefinition,
  articles: Map<string, LawArticle>,
): boolean {
  if (
    next.kind !== 'regulation' || next.key !== 'parliament' ||
    old.kind !== 'regulation' || old.key !== 'parliament' ||
    !next.value || typeof next.value !== 'object' || Array.isArray(next.value) ||
    !old.value || typeof old.value !== 'object' || Array.isArray(old.value)
  ) return false;
  const strip = (value: Record<string, unknown>) => {
    const { civic: _civic, sessionInterval: _session, openDiscussion: _open, standingReview: _standing, autonomousLoop: _auto, ...rest } = value;
    return rest;
  };
  const newValue = next.value as Record<string, unknown>;
  const oldValue = old.value as Record<string, unknown>;
  if (newValue.openDiscussion !== oldValue.openDiscussion &&
      (newValue.openDiscussion !== true || !newValue.civic || !same(oldValue.civic,newValue.civic))) return false;
  if (newValue.standingReview !== oldValue.standingReview &&
      (newValue.standingReview !== true || oldValue.openDiscussion !== true || !same(oldValue.civic,newValue.civic))) return false;
  if (newValue.autonomousLoop !== oldValue.autonomousLoop &&
      (newValue.autonomousLoop !== true || oldValue.standingReview !== true || !same(oldValue.civic,newValue.civic))) return false;
  if (!same(strip(newValue), strip(oldValue))) return false;
  if (newValue.sessionInterval !== oldValue.sessionInterval && newValue.sessionInterval !== '24h') return false;
  if (
    next.article !== old.article && (!articles.has(next.article) || penaltyText(articles.get(next.article)?.text))
  ) return false;
  if (newValue.civic !== undefined) {
    try {
      validateCivicPolicy(newValue.civic);
    } catch {
      return false;
    }
  }
  return true;
}

// An independent research seat with no binding or adjudication outcome cannot
// punish anyone. The legal-system compiler still verifies all tools and seats.
function advisoryOnly(row: LegalDefinition): boolean {
  if (row.kind !== 'institution' || !isRecord(row.value)) return false;
  const { required, mandate, tools } = row.value;
  return isRecord(required) && Object.keys(required).length > 0 &&
    Object.keys(required).every((key) => key === 'record' || key === 'propose') &&
    !penaltyText(mandate) && Array.isArray(tools) &&
    tools.every((tool) =>
      ['read_constitution', 'read_law', 'read_precedent', 'read_governance_history'].includes(tool)
    );
}

export function hasThreeLevels(rules: import('./types.js').GovernanceRules | null | undefined) {
  const states = rules?.workflows.criminalCase.states;
  return states?.appeal?.on.appeal_window === 'final_window' &&
    states.final_window?.handler === 'appeal_window' && states.final_window.on.appeal === 'final_review' &&
    states.final_review?.handler === 'judicial_panel' && states.final_review.config.phase === 'appeal' &&
    !states.final_review.on.appeal_window;
}

export function pardonAuthority(guildId: string, rules?: import('./types.js').GovernanceRules | null) {
  if (rules?.$schema !== 'sakana.legal-system/v2' || rules.recovery || !hasThreeLevels(rules)) return false;
  const ref = rules.sources['regulation:sanctions'];
  if (!ref?.lawId || ref.article !== 'A3') return false;
  const law = getLaw(ref.lawId);
  const root = law && getLaw(law.root_law_id ?? law.id);
  return !!law && law.guild_id === guildId && law.content_hash === ref.hash && root?.guild_id === guildId &&
    root.code === 'GOVERNANCE-ORGANIZATION' && hasCivicPardonAuthority({ ...law, code: root.code });
}

export function civicSentencingContext(
  guild: GovernanceGuild | null,
  policy: ConstitutionPolicy,
  civic: CivicPolicy | null,
  rules?: import('./types.js').GovernanceRules | null,
): CivicSentencingContext {
  return {
    guildId: guild?.guild_id,
    threeLevels: hasThreeLevels(rules),
    permanentLife: !!guild && civic?.voteMode === 'observer' && !!civic.observerRoleId &&
      pardonAuthority(guild.guild_id, rules),
    judiciary: policy.judiciary,
    bindings: guild && civic
      ? [...civicRoleBindings(guild, civic.observerRoleId), ...civicCustodyBindings(guild, civic.observerRoleId)]
      : [],
  };
}

/** Only the narrow civic schema can create new sanctions. No legacy expansion. */
export function assertCivicPenaltyCompatibility(
  draft: LawInput,
  previous: LawInput | null = null,
  context?: CivicSentencingContext,
): void {
  if (previous?.code==='AK-INTEGRITY' && context?.guildId===CLEANUP_GUILD) {
    const replacement=plainAmendment(previous);
    if(replacement && same(replacement,{title:draft.title,text:draft.text,summary:draft.summary,provisions:draft.provisions})) return;
  }
  // Permit only the exact A3 transition; execution definitions and all other clauses stay byte-equivalent.
  if (previous?.code === 'GOVERNANCE-ORGANIZATION' && hasCivicPardonAuthority({ ...draft, code: previous.code })) {
    const priorA3 = previous.provisions?.articles?.find((x) => x.code === 'A3')?.text;
    const replacement = draft.provisions!.articles!.find((x) => x.code === 'A3')!.text;
    if (
      priorA3 && sha256(priorA3) === '9377cd166517477876d460b3549190fcaf2a0a8a496b5e35530911ef106f9992' &&
      draft.title === previous.title &&
      draft.text === previous.text?.replace('A3 ' + priorA3, 'A3 ' + replacement) &&
      same(draft.provisions, {
        ...previous.provisions,
        articles: previous.provisions?.articles?.map((a) => a.code === 'A3' ? { ...a, text: replacement } : a),
      })
    ) return;
  }
  const next = draft.provisions ?? {};
  const prior = previous?.provisions ?? {};
  if (draft.text === CLEANUP_TEXT || rows(next.articles, 'articles').some(a =>
      a.code.startsWith('DUPLICATE_CLEANUP') || a.text === CLEANUP_TEXT)) {
    if (context?.guildId !== CLEANUP_GUILD || !matchesCleanupLaw(draft) ||
        (previous && !matchesCleanupLaw(previous))) denied(CLEANUP_CODE);
  }
  const allowedFields = new Set(['articles', 'offenses', 'sanctionDefinitions', 'governance']);
  for (const [key, value] of Object.entries(next)) {
    if (!allowedFields.has(key) && !same(value, prior[key])) denied(`未知の実行定義 ${key}`);
  }
  if (rows(next.offenses, 'offenses').some((item) => item.civic !== undefined)) {
    if (
      prior.governance?.length || prior.sanctionDefinitions?.length ||
      prior.offenses?.some((item) => item.civic === undefined)
    ) {
      denied('別の制度・権限を処罰法へ置き換えることはできません');
    }
    validateCivicPenalLaw(draft, context);
    if (
      context?.permanentLife &&
      next.offenses?.some((o) =>
        readCivicStatute(o).options.some((s) => s.kind === 'life' && s.reviewSeconds !== null)
      )
    ) denied('新しい終身刑は定期審査なしに限ります');
    return;
  }
  const oldOffenses = keyed(rows(prior.offenses, 'previous.offenses'), (row) => row.code, 'previous.offenses');
  const newOffenses = keyed(rows(next.offenses, 'offenses'), (row) => row.code, 'offenses');
  for (const [code, offense] of newOffenses) {
    const old = oldOffenses.get(code);
    if (!old) denied(`新しい処罰構成要件 ${code}`);
    const withoutSanctions = (row: Offense) => {
      const { sanctions: _sanctions, ...rest } = row;
      return rest;
    };
    if (!same(withoutSanctions(offense), withoutSanctions(old))) denied(`処罰構成要件 ${code} の変更`);
    const oldSanctions = rows(old.sanctions, `previous.${code}.sanctions`);
    const remaining = [...oldSanctions];
    for (const sanction of rows(offense.sanctions, `${code}.sanctions`)) {
      if (!LEGACY_SANCTIONS.has(String(sanction.type))) denied(`未知の制裁 ${code}`);
      const index = remaining.findIndex((entry) => same(entry, sanction));
      if (index < 0) denied(`制裁 ${code} の追加・変更`);
      remaining.splice(index, 1);
    }
  }

  const oldDefinitions = keyed(
    rows(prior.sanctionDefinitions, 'previous.sanctionDefinitions'),
    (row) => row.code,
    'previous.sanctionDefinitions',
  );
  for (
    const [code, definition] of keyed(
      rows(next.sanctionDefinitions, 'sanctionDefinitions'),
      (row: RestrictionDefinition) => row.code,
      'sanctionDefinitions',
    )
  ) {
    if (!same(definition, oldDefinitions.get(code))) denied(`制裁定義 ${code} の追加・変更`);
  }

  const oldArticles = keyed(rows(prior.articles, 'previous.articles'), (row) => row.code, 'previous.articles');
  const newArticles = keyed(rows(next.articles, 'articles'), (row: LawArticle) => row.code, 'articles');
  const governanceKey = (row: LegalDefinition) => `${row.kind}:${row.key}`;
  const oldGovernance = keyed(rows(prior.governance, 'previous.governance'), governanceKey, 'previous.governance');
  for (const [key, definition] of keyed(rows(next.governance, 'governance'), governanceKey, 'governance')) {
    const old = oldGovernance.get(key);
    if (!old && advisoryOnly(definition)) continue;
    if (!old || (!same(definition, old) && !civicParliamentOnly(definition, old, newArticles))) {
      denied(`実行権限 ${key} の追加・変更`);
    }
  }

  for (const [code, article] of newArticles) {
    if (penaltyText(article.text) && !same(article, oldArticles.get(code))) {
      denied(`処罰根拠条文 ${code} の追加・変更`);
    }
  }
  const oldLines = new Set(penaltyLines(previous?.text));
  for (const line of penaltyLines(draft.text)) if (!oldLines.has(line)) denied('処罰本文の追加・変更');
  if (penaltyText(draft.title) && !same(draft.title, previous?.title)) denied('処罰法名の追加・変更');
  if (penaltyText(draft.summary) && !same(draft.summary, previous?.summary)) denied('処罰要旨の追加・変更');
}
