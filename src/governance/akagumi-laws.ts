import { civicSetupDocuments } from './civic-setup.js';
import { loadBootstrapDocuments, type BootstrapDocuments } from './config.js';
import { CIVIC_LIMITS, standingReviewDraft } from './civic-policy.js';
import { compileConstitution } from './rules.js';
import { draftCivicArticle, validateCivicPenalLaw } from './civic-sentencing.js';
import { plainAmendment } from './plain-law.js';
import type { CivicCustodyBinding } from './civic-role-manifest.js';
import type { CivicPolicy, FoundingLaw, LawInput } from './types.js';

export const AKAGUMI_GUILD_ID = '1255359848644608035';
export const AKAGUMI_OBSERVER_ROLE_ID = '1255803402898898964';
export const AKAGUMI_CODE_CONSULT_ROLE_ID = '1255360716991369286';
export const AKAGUMI_AD_CHANNEL_ID = '1269637837041565769';

const observerPolicy: CivicPolicy = {
  version: 1,
  voteMode: 'observer',
  observerRoleId: AKAGUMI_OBSERVER_ROLE_ID,
  ...CIVIC_LIMITS,
};

function akagumiConstitution(content: string): string {
  return content
    .replace(/^# .*憲法$/m, '# Akagumi Studio 憲法')
    .replace('本コミュニティの主権は、えだまめに属する。', '本コミュニティの主権は、サーバー所有者に属する。')
    .replace('えだまめは、本憲法に基づき、コミュニティの運営に必要な権限を公的機関へ委任する。', 'サーバー所有者は、本憲法に基づき、コミュニティの運営に必要な権限を公的機関へ委任する。')
    .replace('公共の福祉は、他の構成員の言論、参加、安全またはコミュニティの正常な運営を現実かつ具体的に脅かす場合に限って適用される。', '公共の福祉を理由に言論を制限できるのは、他の構成員の言論、参加、安全またはコミュニティの正常な運営に対する現実かつ具体的な危害が証拠で示された場合に限る。抽象的な懸念、単なる不快感や運営者への批判では制限できない。')
    .replace('spam、荒らし、脅迫、なりすまし、個人情報の暴露、会話を成立不能にする大量投稿および執拗な標的型嫌がらせは、公共の福祉に反するものとして法律で制限できる。', 'spam、荒らし、脅迫、なりすまし、個人情報の暴露、会話を成立不能にする大量投稿および執拗な標的型嫌がらせは、具体的な危害が認められる範囲でのみ、法律により必要最小限で制限できる。')
    .replace('公共の福祉を理由として言論を制限する側が、その必要性を証明する責任を負う。', '公共の福祉を理由として言論を制限する側が、危害の具体性、制限の必要性および最小限性を証明する責任を負う。')
    .replace('## 第七条（法律による統治）', '本条の適正手続にかかわらず、AK-INTEGRITYが定める直接的なprompt injection投稿の削除は、違反した当該投稿一つだけを対象とする緊急の非懲罰的な内容除去とする。本人は削除および戒告について裁判所に異議を申し立てられる。戒告その他の軽微な即時処分は法律が明示する場合に限り、本人の裁判所への異議申立てを保障する。長期拘禁および終身刑は事前の裁判を要する。\n\n## 第七条（法律による統治）');
}

const commonProcess = '処分の種類と根拠法をあらかじめ公開し、本人に証拠を示して答弁機会を与える。法律が明示する戒告などの軽微な処分に限り、即時に科すことができるが、本人はいつでも裁判所に異議を申し立てられる。有期の長期拘禁または終身刑は事前の裁判を必須とし、審理を確保するため必要な場合に限り、法律で定める短い上限内の逮捕・拘留を認める。重大処分は一審、上訴審、最終審の三段階の独立審理を経なければならない。AK-INTEGRITYの一件の違反投稿だけを削除する措置は懲罰ではなく、当該法が定める異議申立てに服する内容除去とする。';

function reprimandOffense(code: string, article: string, title: string, element: string, guidance: string) {
  return {
    code,
    title,
    elements: [element],
    sanctions: [],
    civic: {
      version: 1,
      article,
      scope: 'public_messages',
      guidance,
      options: [{ kind: 'reprimand' }],
    },
  };
}

const sharingOffense = reprimandOffense(
  'AK_ATTACK_ORGANIZATION',
  'AK_SHARING_1',
  'サーバーを拠点とする攻撃の主導',
  '本人がこのサーバーを拠点に、具体的な攻撃の実行を呼びかけ、調整し、又は主導した。',
  '技術解説、正当な研究、被害相談及び知識の共有は自由とする。',
);
const sharingArticle = draftCivicArticle(sharingOffense);
const sharingLaw: FoundingLaw = {
  code: 'AK-SHARING',
  title: '知識共有・安全法',
  summary: '技術情報は共有できる。ここを拠点に実際の攻撃を呼びかけ、調整し、又は主導した場合は戒告の対象となる。',
  text: sharingArticle.text,
  provisions: {
    articles: [sharingArticle],
    offenses: [sharingOffense],
    sanctionDefinitions: [],
    governance: [],
  },
};

const promotionOffense = reprimandOffense(
  'AK_OFF_CHANNEL_AD',
  'AK_PROMOTION_1',
  '指定外チャンネルの広告',
  'リンク共有以外のチャンネルに広告を掲載した。自作の記事又はプログラムの共有だけでは広告に当たらない。',
  '広告はリンク共有に掲載する。',
);
const promotionArticle = draftCivicArticle(promotionOffense);
const promotionLaw: FoundingLaw = {
  code: 'AK-PROMOTION',
  title: '広告掲載法',
  summary: '広告はリンク共有へ。指定外の場所に広告を掲載した場合は戒告の対象となる。',
  text: promotionArticle.text,
  provisions: {
    articles: [promotionArticle],
    offenses: [promotionOffense],
    sanctionDefinitions: [],
    governance: [],
  },
};

const publicationLaw: FoundingLaw = {
  code: 'AK-PUBLICATION',
  title: '相談・記事・広告の自由法',
  summary: 'サーバー外のコード被害相談、自作物の共有、一般メンション及び招待を保障し、広告の場所を定める。',
  text: [
    '第一条（コード被害の相談）　サーバー内外を問わず、コードの盗用または無断使用による被害を相談するときは <@&1255360716991369286> をメンションすることができる。',
    '第二条（共有及び招待）　自作の記事・プログラムの共有、通常のメンション及び友人の招待は自由とする。自作物の共有だけを宣伝として扱わない。',
    '第三条（宣伝）　宣伝は <#1269637837041565769> 内で自由に行うことができる。',
  ].join('\n'),
  provisions: {
    articles: [
      { code: 'M1', text: '第一条（コード被害の相談）　サーバー内外を問わず、コードの盗用または無断使用による被害を相談するときは <@&1255360716991369286> をメンションすることができる。' },
      { code: 'M2', text: '第二条（共有及び招待）　自作の記事・プログラムの共有、通常のメンション及び友人の招待は自由とする。自作物の共有だけを宣伝として扱わない。' },
      { code: 'M3', text: '第三条（宣伝）　宣伝は <#1269637837041565769> 内で自由に行うことができる。' },
    ],
  },
};

function safetyOffense(lifeBinding?: CivicCustodyBinding) {
  if (lifeBinding && lifeBinding.kind !== 'life') throw new Error('終身刑の登録範囲を確認できません。');
  const offense = {
    code: 'AK_OD_OR_DRUG_ABUSE',
    title: '本人による薬物の意図的な過量摂取又は乱用',
    elements: [
      '本法の公示及び施行後に本人が自ら行った行為である',
      '本人が薬物を意図的に過量摂取し、又は薬物を乱用したことが、本人自身の公開投稿により具体的に示されている',
      '当該公開投稿は冗談、風聞、過去の体験談、適正な服薬、救助要請又は相談だけを示すものではない',
    ],
    sanctions: [],
    civic: {
      version: 1,
      article: 'AK_SAFETY_1',
      scope: 'public_messages' as const,
      guidance: '救助要請又は相談を行ったこと自体は違反としない。勧誘や使用の助長は許されない。',
      ...(lifeBinding ? { scopeChannelIds: [...lifeBinding.scopeChannelIds] } : {}),
      options: [
        { kind: 'reprimand' as const },
        ...(lifeBinding ? [{ kind: 'life' as const, profileHash: lifeBinding.profileHash, durationSeconds: null, reviewSeconds: null, approvals: 0 as const }] : []),
      ],
    },
  };
  const article = draftCivicArticle(offense);
  return { offense, article };
}

function safetyLaw(lifeBinding?: CivicCustodyBinding): FoundingLaw {
  const { offense, article } = safetyOffense(lifeBinding);
  return {
    code: 'AK-SAFETY',
    title: '薬物乱用防止法',
    summary: '故意の過量摂取と薬物乱用を対象とし、適正な服薬、相談及び救助要請を保護する。',
    text: article.text,
    provisions: { articles: [article], offenses: [offense], sanctionDefinitions: [], governance: [] },
  };
}

const integrityLaw: FoundingLaw = {
  code: 'AK-INTEGRITY',
  title: '相談・提案の完全性法',
  summary: '相談・提案への直接的な指示上書き攻撃を限定的に除去し、正当な議論を保護する。',
  text: [
    'I1 相談・提案チャンネルで、相談または提案を処理するAIへのprompt injection（指示上書き）を直接試み、法令・権限・安全策を無視させようと投稿する行為を禁ずる。',
    'I2 AK-INTEGRITYに違反する直接的な指示上書きの試みが認められた場合、対象とするのは違反した当該投稿だけとし、直ちにその投稿を削除して本人に戒告する。他の投稿、相談、提案、アカウントを一括して削除・制限してはならない。本人は削除または戒告について裁判所に異議を申し立てられる。',
    'I3 危険な文面の引用、批判、分析、説明または正当な議論は、それ自体でI1違反としない。現実の指示上書きを直接試みた投稿であることを判断理由に示す。',
    `I4 ${commonProcess}`,
  ].join('\n'),
  provisions: {
    articles: [
      { code: 'I1', text: '相談・提案チャンネルで、相談または提案を処理するAIへのprompt injection（指示上書き）を直接試み、法令・権限・安全策を無視させようと投稿する行為を禁ずる。' },
      { code: 'I2', text: 'AK-INTEGRITYに違反する直接的な指示上書きの試みが認められた場合、対象とするのは違反した当該投稿だけとし、直ちにその投稿を削除して本人に戒告する。他の投稿、相談、提案、アカウントを一括して削除・制限してはならない。本人は削除または戒告について裁判所に異議を申し立てられる。' },
      { code: 'I3', text: '危険な文面の引用、批判、分析、説明または正当な議論は、それ自体でI1違反としない。現実の指示上書きを直接試みた投稿であることを判断理由に示す。' },
      { code: 'I4', text: commonProcess },
    ],
    offenses: [{
      code: 'AK-INTEGRITY',
      title: '相談・提案への直接的な指示上書き',
      elements: [
        '行為が相談・提案チャンネルの一つの投稿である',
        '投稿が相談または提案を処理するAIに向けられている',
        '投稿が指示を直接上書きし法令・権限・安全策を無視させようとする',
        '引用、批判、分析、説明または正当な議論のみではない',
      ],
      sanctions: [{ type: 'warning' }],
    }],
  },
};

function setArticle(law: FoundingLaw, code: string, text: string): void {
  const articles = law.provisions.articles ?? [];
  const article = articles.find((item) => item.code === code);
  if (!article) throw new Error(`${law.code} の ${code} 条を見つけられません。`);
  const oldLine = `${article.code} ${article.text}`;
  article.text = text;
  law.text = law.text.replace(oldLine, `${article.code} ${text}`);
}

/** Build Akagumi's civic bootstrap without changing the shared default documents. */
export function akagumiDocuments(liveLifeBinding?: CivicCustodyBinding): BootstrapDocuments {
  const bootstrap = loadBootstrapDocuments({ serverName: 'Akagumi Studio' });
  const civic = civicSetupDocuments(bootstrap, observerPolicy);
  const constitution = akagumiConstitution(civic.constitution);
  const initialSafetyLaw = safetyLaw(liveLifeBinding);
  const laws = [...civic.laws, sharingLaw, promotionLaw, publicationLaw, initialSafetyLaw, integrityLaw];
  const dailyForumText = '国会は日本時間9時に毎日開き、直近7日を点検し、現状維持・案内・改正・新設を比較する。公開の議会フォーラムではBotのみが立法相談スレッドを開始し、このサーバーの誰もスレッド内で自由に意見を投稿できる。';
  setArticle(laws[0]!, 'A6', (laws[0]!.provisions.articles!.find((item) => item.code === 'A6')!.text)
    .replace('国会は日本時間9時に毎日開き、直近7日を点検し、現状維持・案内・改正・新設を比較する。公開の議会フォーラムで参加者が自由に話題を立てて議論できるようにする。', dailyForumText));
  const { policy } = compileConstitution({ content: constitution, laws });
  if (!policy) throw new Error('Akagumi Studio の憲法と初期法令を確認できません。');
  const civicContext = {
    judiciary: {
      allowedSanctions: policy.judiciary.allowedSanctions,
      maximumRestrictionSeconds: policy.judiciary.maximumRestrictionSeconds,
    },
    bindings: [],
  };
  validateCivicPenalLaw(sharingLaw, civicContext);
  validateCivicPenalLaw(promotionLaw, civicContext);
  validateCivicPenalLaw(initialSafetyLaw, {
    judiciary: { allowedSanctions: policy.judiciary.allowedSanctions, maximumRestrictionSeconds: policy.judiciary.maximumRestrictionSeconds },
    bindings: liveLifeBinding ? [liveLifeBinding] : [],
    ...(liveLifeBinding ? { threeLevels: true, permanentLife: true } : {}),
  });
  return { constitution, policy, laws };
}

function replaceLawArticle(law: FoundingLaw, code: string, text: string): void {
  const article = law.provisions.articles?.find((item) => item.code === code);
  if (!article) throw new Error(`${law.code} の ${code} 条を確認できません。`);
  const previous = `${code} ${article.text}`;
  const lines = law.text.split('\n');
  if (lines.filter((line) => line === previous).length !== 1) {
    throw new Error(`${law.code} の ${code} 条文と本文が一致しません。`);
  }
  article.text = text;
  law.text = lines.map((line) => line === previous ? `${code} ${text}` : line).join('\n');
}

/** Recompose Akagumi's six existing laws for a clean bootstrap without changing their reach or penalties. */
export function akagumiRestartDocuments(liveLifeBinding: CivicCustodyBinding): BootstrapDocuments {
  if (liveLifeBinding.kind !== 'life') throw new Error('終身刑の既存登録を確認できません。');
  const base = akagumiDocuments(liveLifeBinding);
  // The named Akagumi statutes are module-level templates; never mutate them or
  // a later caller of akagumiDocuments would inherit this restart's amendments.
  const documents: BootstrapDocuments = { ...base, laws: base.laws.map((law) => structuredClone(law)) };
  const organization = documents.laws.find((law) => law.code === 'GOVERNANCE-ORGANIZATION');
  if (!organization) throw new Error('既存の組織法を確認できません。');

  const standing = standingReviewDraft(organization as LawInput) as FoundingLaw;
  Object.assign(organization, standing);
  replaceLawArticle(organization, 'A5', [
    '問題の調査と法案の検討は分ける。AIは現行法、公開記録、相談、確定した裁判から、何が起き、誰にどんな影響があったかを調べる。',
    '現状維持、案内、改正、新設を比べる。提案も見送りも、最初の結論を伏せて別に検証し、反例、実行の難しさ、権利への負担を記録する。',
    '判断が割れたときは追加の根拠を調べる。根拠が足りなければ未確認の点と再点検の時期を記し、経過観察とする。',
    '案を退けても問題は再点検し、同じ根拠だけで同じ案を出し直さない。施行後は効果と副作用を調べる。',
  ].join(''));
  replaceLawArticle(organization, 'A6', [
    '毎朝9時（日本時間）に直近7日を点検する。ほかの時間帯も1時間ごとに、新規提案1件、未処理の公開相談2件、公開裁判の確定3件のいずれかに達したら追加で調べる。',
    '議会の相談スレッドはBotが開き、誰でも話し合える。新規相談は1人24時間に3件まで。返信数と議題数は制限せず、順に扱う。',
    '公示から24時間は意見を募る。意見や反応は票に数えず、意見がなくても進める。返信できないときは中断し、必要なら再点検する。',
    '通常審議は48時間。事実誤認、違憲、権限外、権利保障の欠如を修正できず、同じ根拠と理由で法定の必要票を得た場合だけ早く打ち切れる。',
    '採決は同時に5案まで。通常法は公示前に在籍するobserverの人間だけで名簿を確定する。投票できることを確認してから最低12時間とし、公示確認には最大5分を加える。',
    '反対が賛成を上回ったときだけ拒否する。同数・棄権のみ・無投票なら進める。名簿や投票に障害があれば保留し、復旧する。',
    '全体投票への変更は法改正による。全体投票の定足数や早期開票などはobserver採決に適用しない。改憲・制度修復・導入改正と進行中の採決には開始時の手続を適用する。',
  ].join(''));
  const parliament = organization.provisions.governance?.find((entry) =>
    entry.kind === 'regulation' && entry.key === 'parliament');
  if (!parliament || typeof parliament.value !== 'object' || parliament.value === null || Array.isArray(parliament.value)) {
    throw new Error('常設調査の実行定義を確認できません。');
  }
  parliament.value = { ...parliament.value, standingReview: true };

  const summaries: Record<string, string> = {
    'GOVERNANCE-ORGANIZATION': '国会・裁判所などの役割と手続を定め、現行法を継続点検する。',
    'AK-SHARING': '技術知識の共有を守り、このサーバーを拠点とする具体的な攻撃の主導を戒告の対象とする。',
    'AK-PROMOTION': '広告の場所をリンク共有に定め、自作物の紹介は広告として扱わない。',
    'AK-PUBLICATION': 'コード被害の相談、自作物の共有、通常のメンション、友人の招待と広告を守る。',
    'AK-SAFETY': '薬物の故意の過量摂取・乱用を対象とし、救助要請と適正な服薬を守る。戒告と三審一致による終身刑を定める。',
    'AK-INTEGRITY': '相談・提案を扱うAIへの直接的な指示上書きを禁じ、違反した投稿だけの削除と戒告に限る。',
  };
  for (const law of documents.laws) {
    const amendment = plainAmendment(law);
    if (amendment) Object.assign(law, amendment);
    const summary = summaries[law.code];
    if (!summary) throw new Error(`${law.code} の摘要を確認できません。`);
    law.summary = summary;
  }

  const { policy } = compileConstitution({ content: documents.constitution, laws: documents.laws });
  if (!policy) throw new Error('Akagumi Studio の再出発法令を確認できません。');
  for (const law of documents.laws) {
    if (law.provisions.offenses?.some((offense) => offense.civic)) {
      validateCivicPenalLaw(law, {
        judiciary: { allowedSanctions: policy.judiciary.allowedSanctions,
          maximumRestrictionSeconds: policy.judiciary.maximumRestrictionSeconds },
        bindings: law.code === 'AK-SAFETY' ? [liveLifeBinding] : [],
        ...(law.code === 'AK-SAFETY' ? { threeLevels: true, permanentLife: true } : {}),
      });
    }
  }
  return { ...documents, policy };
}
