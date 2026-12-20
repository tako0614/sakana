import type { CanonicalModelSpec } from './types.js';

/**
 * Initial Executable Constitution Charter (建国初期憲法・最高規範).
 * Both human-readable constitutional principles AND executable legal constants
 * live together here. Any edit to `constitution/**` triggers Tier 3 Constitutional
 * Amendment verification in the isolated `H_old` gatekeeper.
 */
export const CONSTITUTION_VERSION = '1.0.0-genesis';

export const CHARTER_ARTICLES = [
  {
    article: 1,
    title: '人類の意思の至上命題',
    text: 'この社会秩序の唯一の目的は、人類（市民）の想いや考えを公平公正に実現することである。法もAIも目的ではなく手段に過ぎない。',
  },
  {
    article: 2,
    title: 'AIの法的定義（法＝コード×正本AI重み）',
    text: 'AIは権力者でも市民でもなく、決定論的コードと単一の正本AI重み W の結合体としての「法」そのものである。法的審査・立法においては憲法が宣言した単一の正本重みを用い、同一判断内で異種モデルを混在させない。',
  },
  {
    article: 3,
    title: 'コンテキスト民主主義（1人等帯域原則）',
    text: 'すべての市民は、全員等しい最大容量を持つ統一された1つのコンテキスト枠 C(u) を保有し、いつでも自ら編集・削除できる。日常活動からの自動抽出は任意の補助に留め、本人の編集・削除が常に絶対優先される。未観測の余白は賛成とみなさず未知のまま残す。',
  },
  {
    article: 4,
    title: '目的と手段の分離（コンテキスト×全ログ歴史×コード実装）',
    text: '社会が目指す方向性（目的）は全市民のコンテキスト枠 {C(u)} が定め、現実の調査・問題発見・方法論の設計・社会実装コードの検証は全公開ログの歴史文書・AI調査・決定論的社会選択関数・自動テストが担う。',
  },
  {
    article: 5,
    title: '権限分離・最小制約・サンセット',
    text: '観測・歴史編纂・立法コード起草・独立審査・執行・人間ブレーキの役割と権限を分離する。市民の自由を制限する法は最小限とし、定期的に実測ログから妥当性を再評価・縮退する。',
  },
  {
    article: 6,
    title: '公開検証性と私的領域の秘匿',
    text: '憲法・法律コード・改正差分（Git diff）・歴史白書・監査ハッシュ連鎖はすべて公開検証可能とする。一方、ルール違反の個人通知および弁明・再審手続は非公開で保護する。',
  },
  {
    article: 7,
    title: '憲法保護とObserver多数決ブレーキ',
    text: '通常改善法はテスト・審査通過後に施行し72時間の事後拒否窓を設ける。制約・権限法は24時間の事前拒否窓を設ける。Observer拒否権は単純多数決（反対が賛成を上回った場合のみ不成立・ロールバック）とし、誰も投票しなかった場合は可決とする。憲法コード自体の改正は現行憲法の隔離ゲートを通過し、24時間の投票窓においてObserverの単純多数決による明示的承認（賛成が反対を上回ること）を得た場合に限り発効する。',
  },
  {
    article: 8,
    title: '再帰的サブ政府（地方分権）',
    text: '本憲法の下に、委譲された権限の範囲内で自律統治を行うサブ政府を設置できる。サブ政府は本憲法に反する法を制定できない。',
  },
] as const;

export interface ConstitutionalPolicy {
  readonly version: string;
  /**
   * Canonical single legal AI weight `W` used for legal organs (parliament, court,
   * chronicle, legal rule interpretation). Updatable via Constitutional Amendment
   * (e.g., OpenAI <-> DeepSeek <-> OpenRouter).
   */
  readonly canonicalLawModel: CanonicalModelSpec;
  /** Equal Context Bandwidth cap per citizen C(u), in characters. */
  readonly maxCitizenContextChars: number;
  /** Post-enactment Observer veto window for Tier 1 ordinary patches (ms). */
  readonly ordinaryPostVetoWindowMs: number;
  /** Pre-enactment Observer veto window for Tier 2 restricted/capability patches (ms). */
  readonly restrictedPreVetoWindowMs: number;
  /** Pre-enactment mandatory Observer approval window for Tier 3 constitutional patches (ms). */
  readonly constitutionalApprovalWindowMs: number;
  /** Consecutive uncaught exceptions before a single law module's circuit breaker trips. */
  readonly circuitBreakerThreshold: number;
  /** Cooldown before a tripped law module automatically probes recovery (ms). */
  readonly circuitBreakerCooldownMs: number;
  /** Default per-event hook execution timeout (ms). */
  readonly defaultEventTimeoutMs: number;
  /** Paths whose modification requires Tier 3 Constitutional Amendment. */
  readonly constitutionalProtectedPaths: readonly string[];
  /** Paths that AI patches may NEVER touch (host operator deployment only). */
  readonly forbiddenPatchPrefixes: readonly string[];
}

export const INITIAL_CONSTITUTION: ConstitutionalPolicy = {
  version: CONSTITUTION_VERSION,
  canonicalLawModel: {
    provider: 'openai',
    model: process.env.POLITY_CANONICAL_MODEL?.trim() || 'gpt-6-luna',
    reasoningEffort: 'medium',
  },
  maxCitizenContextChars: 2000,
  ordinaryPostVetoWindowMs: 72 * 60 * 60 * 1000,
  restrictedPreVetoWindowMs: 24 * 60 * 60 * 1000,
  constitutionalApprovalWindowMs: 24 * 60 * 60 * 1000,
  circuitBreakerThreshold: 5,
  circuitBreakerCooldownMs: 5 * 60 * 1000,
  defaultEventTimeoutMs: 5_000,
  constitutionalProtectedPaths: [
    'constitution/',
    'package.json',
    'package-lock.json',
    'tsconfig.json',
  ],
  forbiddenPatchPrefixes: [
    'host/',
    '.git/',
  ],
};

export function renderCharterMarkdown(): string {
  const header = [
    `# 憲法（Version ${INITIAL_CONSTITUTION.version}）`,
    '',
    `- 正本AI重み W: \`${INITIAL_CONSTITUTION.canonicalLawModel.provider}/${INITIAL_CONSTITUTION.canonicalLawModel.model}\``,
    `- 1人等帯域コンテキスト上限 B: \`${INITIAL_CONSTITUTION.maxCitizenContextChars} 文字\``,
    `- 通常改善法: 自動施行 ＋ 72h 事後拒否窓（Observer単純多数決、無投票は可決維持）`,
    `- 制約・権限法: 24h 事前拒否窓（Observer単純多数決、無投票は可決）`,
    `- 憲法コード改正: 隔離ゲート ＋ 24h 事前窓 ＋ Observer明示多数決承認（賛成 > 反対）`,
    '',
  ];
  const articles = CHARTER_ARTICLES.map((a) => `## 第${a.article}条（${a.title}）\n${a.text}\n`);
  return [...header, ...articles].join('\n');
}
