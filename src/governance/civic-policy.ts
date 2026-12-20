import { readFileSync } from 'node:fs';
import {
  type CivicPolicy,
  type ConstitutionalAuthority,
  type GovernanceRules,
  isRecord,
  type LawInput,
} from './types.js';

const template: unknown = JSON.parse(
  readFileSync(new URL('../../governance/civic/procedure.json', import.meta.url), 'utf8'),
);
if (
  !isRecord(template) || template.schema !== 'sakana.civic-procedure-template/v1' ||
  template.sessionInterval !== '24h' ||
  !isRecord(template.defaults) || !isRecord(template.article) || !isRecord(template.summary)
) {
  throw new Error('通常法の市民採決テンプレートが不正です。');
}
const defaults = template.defaults;
const articleTemplate = template.article;
const summaryTemplate = template.summary;
const sessionInterval = template.sessionInterval;

function defaultInteger(
  key: keyof Pick<
    CivicPolicy,
    'recentDays' | 'discussionHours' | 'reviewHours' | 'proposalsPerDay' | 'ballotHours' | 'maxBallots' | 'hourJst'
  >,
): number {
  const value = defaults[key];
  if (!Number.isSafeInteger(value)) throw new Error(`通常法の市民採決テンプレートの ${key} が不正です。`);
  return value as number;
}

/** New-adoption defaults. Enacted law values remain in the legal snapshot. */
export const CIVIC_LIMITS = Object.freeze({
  recentDays: defaultInteger('recentDays'),
  discussionHours: defaultInteger('discussionHours'),
  reviewHours: defaultInteger('reviewHours'),
  proposalsPerDay: defaultInteger('proposalsPerDay'),
  ballotHours: defaultInteger('ballotHours'),
  maxBallots: defaultInteger('maxBallots'),
  hourJst: defaultInteger('hourJst'),
});

const CIVIC_KEYS = ['version', 'voteMode', 'observerRoleId', ...Object.keys(CIVIC_LIMITS)];
const SNOWFLAKE = /^[1-9]\d{16,19}$/;

/** 手続法の実行定義を一つの確定した版として検証する。 */
export function validateCivicPolicy(value: unknown): CivicPolicy {
  if (
    !isRecord(value) || Object.keys(value).length !== CIVIC_KEYS.length ||
    CIVIC_KEYS.some((key) => !Object.hasOwn(value, key))
  ) {
    throw new Error('parliament.civic: unexpected or missing fields');
  }
  if (value.version !== 1 || (value.voteMode !== 'observer' && value.voteMode !== 'all')) {
    throw new Error('parliament.civic: unsupported version or vote mode');
  }
  if (
    value.voteMode === 'observer'
      ? typeof value.observerRoleId !== 'string' || !SNOWFLAKE.test(value.observerRoleId)
      : value.observerRoleId !== null
  ) {
    throw new Error('parliament.civic: observer role must be a dedicated Discord role in observer mode only');
  }
  for (
    const [key, minimum, maximum] of [
      ['recentDays', 1, 7],
      ['discussionHours', 24, 168],
      ['reviewHours', 25, 336],
      ['proposalsPerDay', 1, 3],
      ['ballotHours', 12, 168],
      ['maxBallots', 1, 5],
      ['hourJst', 0, 23],
    ] as const
  ) {
    if (
      !Number.isSafeInteger(value[key]) || (value[key] as number) < minimum || (value[key] as number) > maximum
    ) {
      throw new Error(`parliament.civic.${key}: integer must be ${minimum}..${maximum}`);
    }
  }
  if ((value.reviewHours as number) <= (value.discussionHours as number)) {
    throw new Error('parliament.civic.reviewHours: review must exceed discussion');
  }
  return structuredClone(value) as unknown as CivicPolicy;
}

validateCivicPolicy({ version: 1, voteMode: 'all', observerRoleId: null, ...CIVIC_LIMITS });

function render(text: unknown, civic: CivicPolicy): string {
  if (typeof text !== 'string' || !text.trim()) throw new Error('通常法の市民採決テンプレートの本文が不正です。');
  const values: Record<string, string> = {
    observerRoleId: civic.observerRoleId ?? '',
    recentDays: String(civic.recentDays),
    discussionHours: String(civic.discussionHours),
    reviewHours: String(civic.reviewHours),
    proposalsPerDay: String(civic.proposalsPerDay),
    ballotHours: String(civic.ballotHours),
    maxBallots: String(civic.maxBallots),
    hourJst: String(civic.hourJst),
  };
  return text.replace(/\{\{([^{}]+)\}\}/g, (_match, key: string) => {
    if (!Object.hasOwn(values, key)) throw new Error(`通常法の市民採決テンプレートの変数 ${key} が不正です。`);
    return values[key]!;
  });
}

/** 旧憲法と未成立の授権だけでは新しい通常法の採決を有効にしない。 */
export function getCivicPolicy(
  constitution: { rules: GovernanceRules | ConstitutionalAuthority | null } | null | undefined,
): CivicPolicy | null {
  const rules = constitution?.rules;
  if (!rules || rules.$schema !== 'sakana.legal-system/v2') return null;
  const civic = rules.parliament.civic;
  return civic === undefined ? null : validateCivicPolicy(civic);
}

/** 成立済み手続法が常時自律ループ（知覚・自律パトロール・待ち時間なしの直通審議）を有効にしているか。 */
export function isAutonomousLoop(
  constitution: { rules: GovernanceRules | ConstitutionalAuthority | null } | null | undefined,
): boolean {
  const rules = constitution?.rules;
  return Boolean(rules && rules.$schema === 'sakana.legal-system/v2' && rules.parliament.autonomousLoop === true);
}

/** 現行手続法の改正案を純粋に構成する。成立・施行は既存の立法手続が担う。 */
export function createCivicAdoptionDraft(procedureLaw: LawInput, civicInput: CivicPolicy): LawInput {
  const civic = validateCivicPolicy(civicInput);
  if (!procedureLaw.provisions?.articles || !procedureLaw.provisions.governance) {
    throw new Error('現行の議会手続法が必要です。');
  }
  const draft = structuredClone(procedureLaw);
  delete draft.id;
  delete draft.content_hash;
  const articles = draft.provisions?.articles;
  const definitions = draft.provisions?.governance;
  if (!articles || !definitions) throw new Error('改正対象の条文を確認できません。');
  const parliament = definitions.filter((entry) => entry.kind === 'regulation' && entry.key === 'parliament');
  if (parliament.length !== 1 || !isRecord(parliament[0]?.value)) {
    throw new Error('現行の議会手続実行定義を確認できません。');
  }
  const previous = parliament[0].value;
  const priorCivicArticle = previous.civic !== undefined ? parliament[0].article : null;
  let articleCode = priorCivicArticle;
  if (!articleCode || !articles.some((entry) => entry.code === articleCode)) {
    articleCode = 'A6';
    if (articles.some((entry) => entry.code === articleCode)) {
      const next = Math.max(
        5,
        ...articles.map((entry) => /^A\d+$/.test(entry.code) ? Number(entry.code.slice(1)) : 0),
      ) + 1;
      articleCode = `A${next}`;
    }
  }
  parliament[0].article = articleCode;
  parliament[0].value = { ...previous, sessionInterval, civic };
  // votes.law is deliberately retained. It remains the all-member rule and the
  // historical rule for ballots that started before this amendment took effect.
  const clause = `${articleCode} ${
    [
      articleTemplate.choice,
      articleTemplate[civic.voteMode],
      articleTemplate.continuity,
      articleTemplate.daily,
      articleTemplate.consultation,
      articleTemplate.review,
    ].map((part) => render(part, civic)).join('') + (previous.openDiscussion ? discussionClause : '') + (previous.standingReview ? standingClause(civic) : '')
  }`;
  const article = articles.find((entry) => entry.code === articleCode);
  if (article) article.text = clause.slice(articleCode.length + 1);
  else articles.push({ code: articleCode, text: clause.slice(articleCode.length + 1) });
  const oldLines = String(draft.text ?? '').split('\n').filter((line) =>
    !(priorCivicArticle && line.startsWith(`${priorCivicArticle} `))
  );
  draft.text = [...oldLines, clause].join('\n').trim();
  draft.summary = render(summaryTemplate[civic.voteMode], civic);
  return draft;
}

const discussionClause = '議題数と同時に議論できる件数に上限を設けない。議題数の設定値は一度に整理する件数の目安とし、残りも順に扱う。';

export function openDiscussionDraft(law: LawInput) {
  const provisions = structuredClone(law.provisions);
  const rule = provisions?.governance?.find(d=>d.kind==='regulation' && d.key==='parliament');
  const article = provisions?.articles?.find(a=>a.code===rule?.article);
  if (!provisions || !article || !rule || !isRecord(rule.value) || rule.value.openDiscussion || !law.text)
    throw Error('議題数の改正対象を特定できません。');
  const policy = validateCivicPolicy(rule.value.civic);
  const old = article.code+' '+article.text;
  const lines = law.text.split('\n');
  if (lines.filter(line=>line===old).length!==1) throw Error('議会手続の条文が一致しません。');
  rule.value.openDiscussion = true;
  article.text += discussionClause;
  return {title:law.title,summary:'議題と並行審議の件数制限をなくし、必要な法整備を並行して進める。同時採決は最大'+policy.maxBallots+'案のままとし、投票資格、審査基準、相談の一人当たりの受付上限は変更しない。',
    provisions,text:lines.map(line=>line===old?line+discussionClause:line).join('\n')};
}

/** 現行議会法に常設調査を追加する改正案。条文と実行定義を同じ変更にする。 */
export function standingReviewDraft(law: LawInput): LawInput {
  if (!law.provisions?.articles || !law.provisions.governance || !law.text) {
    throw new Error('現行の議会手続法が必要です。');
  }
  const draft = structuredClone(law);
  const sourceText = law.text;
  delete draft.id;
  delete draft.content_hash;
  const articles = draft.provisions?.articles;
  const definitions = draft.provisions?.governance;
  if (!articles || !definitions) throw new Error('改正対象の条文を確認できません。');
  const parliament = definitions.filter((entry) => entry.kind === 'regulation' && entry.key === 'parliament');
  if (parliament.length !== 1 || !isRecord(parliament[0]?.value)) {
    throw new Error('現行の議会手続実行定義を確認できません。');
  }
  const definition = parliament[0];
  const previous = definition.value;
  if (!isRecord(previous)) throw new Error('現行の議会手続実行定義を確認できません。');
  const civic = validateCivicPolicy(previous.civic);
  if (previous.openDiscussion !== true) throw new Error('自由討議を定めた市民議会法が必要です。');
  if (previous.standingReview === true) throw new Error('常設調査は既に法定されています。');
  const article = articles.find((entry) => entry.code === definition.article);
  if (!article) throw new Error('改正対象の議会手続条文を確認できません。');
  const oldClause = `${article.code} ${article.text}`;
  const lines = sourceText.split('\n');
  if (lines.filter((line) => line === oldClause).length !== 1) {
    throw new Error('議会手続の条文が一致しません。');
  }
  const clause = standingClause(civic);
  article.text += clause;
  definition.value = { ...previous, standingReview: true };
  draft.text = lines.map((line) => line === oldClause ? line + clause : line).join('\n');
  draft.summary = `日本時間${civic.hourJst}時の日次点検を維持し、新規提案は次の1時間ごとの点検で扱う。未処理の公開相談2件以上と公開法廷の確定結果3件以上を集約する。相談受付上限(${civic.proposalsPerDay}件/人/24時間)、意見・審査・投票期限、observer資格は維持する。`;
  return draft;
}


function standingClause(civic: CivicPolicy) {
  return ` 日本時間${civic.hourJst}時に全体を点検する。ほかの時間帯は1時間ごとの点検で、新規提案1件、未処理の公開相談2件、公開法廷の確定記録3件のいずれかに達したとき、関連する問題をまとめて調べる。同じ記録だけで同じ案を出し直さない。`;
}

const autonomousClause =
  ' 常時自律統治として、公開会話の変化、警察の執行上の不足、確定判決および相談（返信を含む）を随時検知して即時に調査・立件・起草・仮想事例検証・憲法審査まで直通で進め、成立案は直ちに公開採決へ付す。平穏や事案の不在だけを理由に既存の保護を緩めない。';

/** 常設調査済みの議会手続法に、三権閉ループの常時自律統治（autonomousLoop）を追加する純粋な改正案。 */
export function autonomousLoopDraft(law: LawInput): LawInput {
  if (!law.provisions?.articles || !law.provisions.governance || !law.text) {
    throw new Error('現行の議会手続法が必要です。');
  }
  const draft = structuredClone(law);
  const sourceText = law.text;
  delete draft.id;
  delete draft.content_hash;
  const articles = draft.provisions?.articles;
  const definitions = draft.provisions?.governance;
  if (!articles || !definitions) throw new Error('改正対象の条文を確認できません。');
  const parliament = definitions.filter((entry) => entry.kind === 'regulation' && entry.key === 'parliament');
  if (parliament.length !== 1 || !isRecord(parliament[0]?.value)) {
    throw new Error('現行の議会手続実行定義を確認できません。');
  }
  const definition = parliament[0]!;
  const previous = definition.value;
  if (!isRecord(previous)) throw new Error('現行の議会手続実行定義を確認できません。');
  const civic = validateCivicPolicy(previous.civic);
  if (previous.openDiscussion !== true || previous.standingReview !== true) {
    throw new Error('常設調査を定めた市民議会法が必要です。');
  }
  if (previous.autonomousLoop === true) {
    throw new Error('常時自律統治は既に法定されています。');
  }
  const article = articles.find((entry) => entry.code === definition.article);
  if (!article) throw new Error('改正対象の議会手続条文を確認できません。');
  const oldClause = `${article.code} ${article.text}`;
  const lines = sourceText.split('\n');
  if (lines.filter((line) => line === oldClause).length !== 1) {
    throw new Error('議会手続の条文が一致しません。');
  }
  article.text += autonomousClause;
  definition.value = { ...previous, autonomousLoop: true };
  draft.text = lines.map((line) => (line === oldClause ? line + autonomousClause : line)).join('\n');
  draft.summary = `公開会話・警察の執行ギャップ・判決・相談から常時自律的に調査・起草・仮想検証・憲法審査まで直通で進め、${civic.ballotHours}時間の公開採決へ付す。`;
  return draft;
}
