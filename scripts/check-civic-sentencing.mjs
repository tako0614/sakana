import assert from 'node:assert/strict';
import {
  bindCivicScopeChannels,
  civicArticle, draftCivicArticle, matchingCivicArticle,
  civicChoice,
  leastCivicChoice,
  readCivicStatute,
  sentenceLabel,
  validateCivicPenalLaw,
} from '../src/governance/civic-sentencing.js';
import { assertCivicPenaltyCompatibility } from '../src/governance/civic-penalties.js';

const profileHash = 'a'.repeat(64);
const restrictedChannelId = '49494949494949494';
const options = [
  { kind: 'reprimand' },
  {
    kind: 'suspended',
    effect: 'attachments',
    durationSeconds: 120,
    probationSeconds: 86_400,
    profileHash,
  },
  { kind: 'attachments', durationSeconds: 120, profileHash },
];
const offense = (patch = {}) => ({
  code: 'CIVIC_HARM',
  title: '公開投稿による迷惑行為',
  elements: ['本人が公開の会話へ投稿した', 'その投稿が他者へ具体的な迷惑を与えた'],
  sanctions: [],
  civic: {
    version: 1,
    article: 'CIVIC_1',
    scope: 'public_messages',
    scopeChannelIds: [restrictedChannelId],
    guidance: '相手の同意を確認し、公開の会話では簡潔に投稿する',
    options,
  },
  ...patch,
});
const article = civicArticle(offense());
const law = (subject = offense(), patch = {}) => ({
  code: 'CIVIC_PENAL',
  title: '市民処罰法',
  summary: '公開投稿に関する一つの構成要件を定める',
  text: civicArticle(subject).text,
  provisions: {
    articles: [civicArticle(subject)],
    offenses: [subject],
    sanctionDefinitions: [],
    governance: [],
    ...patch,
  },
});
const context = {
  judiciary: { allowedSanctions: ['warning', 'restriction'], maximumRestrictionSeconds: 300 },
  bindings: [{
    kind: 'attachments',
    profileHash,
    scopeChannelIds: [restrictedChannelId],
    profile: { channels: [{ channelId: restrictedChannelId }] },
  }],
};
const rejects = (fn, pattern) => assert.throws(fn, pattern);

// The public statute must render one public-message offense and explain that
// the court chooses one least necessary measure after defense and appeal.
const statute = readCivicStatute(offense());
assert.deepEqual(statute.options.map((option) => option.kind), ['reprimand', 'suspended', 'attachments']);
assert.equal(statute.scope, 'public_messages');
assert.equal(article.code, 'CIVIC_1');
assert.match(article.text, /役職を問わず/);
assert.match(article.text, /公開の会話/);
assert.match(article.text, /弁明と裁判を経て、必要最小限の一つ/);
assert.match(article.text, /上訴期間中および上訴審中は執行しない/);
assert.match(article.text, /登録内容のSHA-256/);
assert.match(article.text, /適用チャンネル　<#49494949494949494>/);
assert.match(article.text, /猶予期間が満了すれば失効する/);
assert.match(sentenceLabel(statute.options[0]), /戒告/);
assert.match(sentenceLabel(statute.options[1]), /添付ファイルの送信の制限120秒、執行猶予86400秒/);

// Only one offense/article may be enacted, with no additional definitions,
// governance changes, legacy penalties, or unrendered law text.
assert.doesNotThrow(() => validateCivicPenalLaw(law(), context));
assert.doesNotThrow(() => assertCivicPenaltyCompatibility(law(), null, context));
const modelOffense = offense();
delete modelOffense.civic.scopeChannelIds;
rejects(() => readCivicStatute(modelOffense), /登録済み適用チャンネル/);
assert.doesNotThrow(() => bindCivicScopeChannels(modelOffense, context));
assert.deepEqual(modelOffense.civic.scopeChannelIds, [restrictedChannelId]);
assert.equal(civicArticle(modelOffense).text, article.text);
rejects(
  () =>
    validateCivicPenalLaw(law(offense(), { offenses: [offense(), offense({ code: 'CIVIC_OTHER' })] }), context),
  /一つの処罰法/,
);
rejects(
  () => validateCivicPenalLaw(law(offense(), { articles: [article, { code: 'OTHER', text: 'extra' }] }), context),
  /一つの処罰法/,
);
rejects(
  () => validateCivicPenalLaw(law(offense(), { sanctionDefinitions: [{ code: 'EXTRA', rules: [] }] }), context),
  /一つの処罰法/,
);
rejects(
  () =>
    validateCivicPenalLaw(
      law(offense(), { governance: [{ kind: 'institution', key: 'court', value: {} }] }),
      context,
    ),
  /一つの処罰法/,
);
rejects(() => validateCivicPenalLaw(law(offense(), { customExecutionField: true }), context), /一つの処罰法/);
rejects(
  () => validateCivicPenalLaw({ ...law(), text: 'different executable law text' }, context),
  /公開条文と実行定義/,
);
rejects(
  () =>
    validateCivicPenalLaw(
      law(offense({ civic: { ...offense().civic, scopeChannelIds: ['48484848484848484'] } })),
      context,
    ),
  /適用チャンネルが登録範囲と一致/,
);
rejects(
  () =>
    bindCivicScopeChannels(
      offense({ civic: { ...offense().civic, scopeChannelIds: ['48484848484848484'] } }),
      context,
    ),
  /モデルが適用チャンネルを指定できません/,
);
rejects(() => validateCivicPenalLaw({ ...law(), summary: undefined, id: undefined }, context), /要約がありません/);
assert.doesNotThrow(() => validateCivicPenalLaw({ ...law(), summary: undefined, id: 1 }, context));
rejects(() => assertCivicPenaltyCompatibility(law(), null, undefined), /戒告を定める権限/);
rejects(
  () =>
    assertCivicPenaltyCompatibility(law(), null, {
      ...context,
      judiciary: { ...context.judiciary, allowedSanctions: ['warning'] },
    }),
  /法律に対応する機能/,
);

// The profile hash, enabled feature, and constitutional cap are all bound at
// law validation time. No role IDs or profile edits enter the statute.
rejects(() => validateCivicPenalLaw(law(), { ...context, bindings: [] }), /登録範囲/);
rejects(
  () =>
    validateCivicPenalLaw(law(), { ...context, bindings: [{ kind: 'attachments', profileHash: 'b'.repeat(64) }] }),
  /登録範囲/,
);
rejects(
  () => validateCivicPenalLaw(law(), { ...context, bindings: [{ kind: 'threads', profileHash }] }),
  /登録範囲/,
);
rejects(
  () =>
    validateCivicPenalLaw(law(), {
      ...context,
      judiciary: { ...context.judiciary, maximumRestrictionSeconds: 119 },
    }),
  /登録範囲/,
);
rejects(
  () =>
    validateCivicPenalLaw(law(), {
      ...context,
      judiciary: { allowedSanctions: ['restriction'], maximumRestrictionSeconds: 300 },
    }),
  /戒告を定める権限/,
);
rejects(
  () =>
    validateCivicPenalLaw(law(), {
      ...context,
      judiciary: { allowedSanctions: ['warning'], maximumRestrictionSeconds: 300 },
    }),
  /法律に対応する機能/,
);

// Exact schemas reject custom identifiers, fields, roles, penalties, and
// extra conditions at every level where a sentence can be authored.
rejects(() => readCivicStatute(offense({ id: 'custom' })), /項目以外/);
rejects(() => readCivicStatute(offense({ roles: ['moderator'] })), /項目以外/);
rejects(() => readCivicStatute(offense({ sanctions: [{ type: 'ban' }] })), /旧処分/);
rejects(() => readCivicStatute(offense({ restrictionDefinitions: [{ code: 'CUSTOM' }] })), /項目以外/);
rejects(() => readCivicStatute(offense({ civic: { ...offense().civic, roleId: 'custom-role' } })), /項目以外/);
rejects(
  () =>
    readCivicStatute(
      offense({ civic: { ...offense().civic, options: [options[0], { ...options[2], id: 'custom' }] } }),
    ),
  /項目以外/,
);
rejects(
  () =>
    readCivicStatute(
      offense({
        civic: { ...offense().civic, options: [options[0], options[1], { ...options[2], roleId: 'custom-role' }] },
      }),
    ),
  /項目以外/,
);
rejects(() => civicChoice(statute, { type: 'civic', definitionCode: 'attachments', id: 1 }), /項目以外/);
rejects(() => civicChoice(statute, { type: 'civic', definitionCode: 'ban' }), /成立法にない処分/);
rejects(() => civicChoice(statute, { type: 'ban', definitionCode: 'attachments' }), /成立法にない処分/);

// Appeal review may select an equal or lesser enacted measure only; it cannot
// elevate a reprimand, switch the restriction, or use a legacy sanction type.
const choice = (definitionCode, type = 'civic') => ({ type, definitionCode });
assert.deepEqual(civicChoice(statute, choice('reprimand')), { kind: 'reprimand' });
assert.deepEqual(leastCivicChoice(statute, [choice('suspended'), choice('attachments')]), choice('suspended'));
assert.deepEqual(leastCivicChoice(statute, [choice('reprimand')], choice('suspended')), choice('reprimand'));
assert.deepEqual(leastCivicChoice(statute, [choice('suspended')], choice('attachments')), choice('suspended'));
rejects(() => leastCivicChoice(statute, [choice('attachments')], choice('reprimand')), /原判断を超える/);
rejects(() => leastCivicChoice(statute, [choice('threads')]), /成立法にない処分/);
rejects(() => leastCivicChoice(statute, [choice('attachments', 'ban')]), /成立法にない処分/);

// Automatic message-burst detection may only open a review. Invalid trigger
// types, added automatic effects, and thresholds outside policy are denied.
const triggered = offense({ automaticTrigger: { type: 'message_burst', minimumMessages: 6, windowSeconds: 60 } });
const triggeredText = civicArticle(triggered).text;
assert.match(triggeredText, /自動で審査を開始できる/);
assert.match(triggeredText, /件数だけで違反とはしない/);
assert.doesNotMatch(triggeredText, /自動.*(?:処分|制限|有罪)/);
assert.doesNotThrow(() => readCivicStatute(triggered));
rejects(
  () => readCivicStatute(offense({ automaticTrigger: { type: 'ban', minimumMessages: 6, windowSeconds: 60 } })),
  /自動審査の条件/,
);
rejects(
  () =>
    readCivicStatute(
      offense({
        automaticTrigger: { type: 'message_burst', minimumMessages: 6, windowSeconds: 60, sanction: 'ban' },
      }),
    ),
  /項目以外/,
);
rejects(
  () =>
    readCivicStatute(
      offense({ automaticTrigger: { type: 'message_burst', minimumMessages: 1, windowSeconds: 60 } }),
    ),
  /自動審査の条件/,
);

// Public scope is fixed, and every term is bounded independently. A suspended
// term expires after probation; invalid short, fractional, or excessive terms
// cannot be smuggled in as a direct or suspended penalty.
rejects(() => readCivicStatute(offense({ civic: { ...offense().civic, scope: 'private_messages' } })), /適用対象/);
rejects(
  () =>
    readCivicStatute(
      offense({ civic: { ...offense().civic, options: [options[0], { ...options[2], durationSeconds: 59 }] } }),
    ),
  /期間/,
);
rejects(
  () =>
    readCivicStatute(
      offense({ civic: { ...offense().civic, options: [options[0], { ...options[2], durationSeconds: 120.5 }] } }),
    ),
  /期間/,
);
rejects(
  () =>
    readCivicStatute(
      offense({
        civic: { ...offense().civic, options: [options[0], { ...options[2], durationSeconds: 31_536_001 }] },
      }),
    ),
  /期間/,
);
rejects(
  () =>
    readCivicStatute(
      offense({
        civic: { ...offense().civic, options: [options[0], options[1], { ...options[2], durationSeconds: 600 }] },
      }),
    ),
  /猶予できる/,
);
rejects(
  () =>
    readCivicStatute(
      offense({
        civic: { ...offense().civic, options: [options[0], { ...options[1], probationSeconds: 59 }, options[2]] },
      }),
    ),
  /期間/,
);
rejects(
  () =>
    readCivicStatute(
      offense({
        civic: {
          ...offense().civic,
          options: [options[0], { ...options[1], probationSeconds: 31_536_001 }, options[2]],
        },
      }),
    ),
  /期間/,
);
assert.doesNotThrow(() =>
  readCivicStatute(
    offense({
      civic: {
        ...offense().civic,
        options: [options[0], { ...options[1], durationSeconds: 31_536_000, probationSeconds: 31_536_000 }, {
          ...options[2],
          durationSeconds: 31_536_000,
        }],
      },
    }),
  )
);

// Old scopes can be echoed in an amendment, but neither an ID change nor a
// newly invented restriction passes as a carry-over.
assert.doesNotThrow(() => bindCivicScopeChannels(offense(), context, offense()));
rejects(
  () =>
    bindCivicScopeChannels(
      offense({ civic: { ...offense().civic, scopeChannelIds: ['40404040404040404'] } }),
      context,
      offense(),
    ),
  /モデルが/,
);
rejects(() => bindCivicScopeChannels(offense(), context, offense({ code: 'OTHER' })), /モデルが/);
const severeContext = {
  judiciary: {
    ...context.judiciary,
    maximumRestrictionSeconds: 31536000,
    kickApprovals: 2,
    banApprovals: 2,
    maximumLifeReviewSeconds: 2592000,
    policeProcedure: { detentionMaximumSeconds: 86400, contestMilliseconds: 86400000 },
    defenseMilliseconds: 86400000,
  },
  bindings: ['life', 'arrest', 'prison'].map((kind, i) => ({
    ...context.bindings[0],
    kind,
    profileHash: ['b', 'c', 'd'][i].repeat(64),
  })),
};
const continuing = {
  kind: 'life',
  durationSeconds: null,
  reviewSeconds: 86400,
  profileHash: 'b'.repeat(64),
  approvals: 2,
};
const preservation = {
  kind: 'arrest',
  purpose: 'protect_hearing',
  profileHash: 'c'.repeat(64),
  durationSeconds: 3600,
  reviewSeconds: 600,
  grounds: '本人が証拠開示の妨害を続けている。',
  scopeChannelIds: [restrictedChannelId],
};
const grave = (patch = {}, p = preservation) =>
  offense({ civic: { ...offense().civic, options: [options[0], { ...continuing, ...patch }], preservation: p } });
assert.doesNotThrow(() => validateCivicPenalLaw(law(grave()), severeContext));
assert.match(civicArticle(grave()).text, /全席/);
const roleOnlyGrave = offense({
  civic: { ...offense().civic, options: [options[0], { ...continuing, approvals: 0 }] },
});
assert.throws(() => validateCivicPenalLaw(law(roleOnlyGrave), severeContext), /三審制/);
assert.doesNotThrow(() => validateCivicPenalLaw(law(roleOnlyGrave), { ...severeContext, threeLevels: true }));
const roleOnlyText = civicArticle(roleOnlyGrave).text;
assert.match(sentenceLabel(readCivicStatute(roleOnlyGrave).options[1]), /人間の承認なし/);
assert.match(roleOnlyText, /一審、上訴審、最終審/);
assert.match(roleOnlyText, /全員一致/);
assert.match(roleOnlyText, /上訴審と最終審のそれぞれで/);
assert.match(roleOnlyText, /人間による承認・拒否・拒否権は設けない/);
assert.doesNotMatch(roleOnlyText, /特別有権者による法定数の承認/);
assert.match(civicArticle(grave()).text, /独立承認2人/);
assert.match(civicArticle(grave()).text, /特別有権者による法定数の承認/);
rejects(
  () =>
    validateCivicPenalLaw(law(grave()), {
      ...severeContext,
      judiciary: { ...severeContext.judiciary, maximumLifeReviewSeconds: undefined },
    }),
  /継続審査の授権/,
);
rejects(() => validateCivicPenalLaw(law(grave({ reviewSeconds: 2592001 })), severeContext), /継続審査の授権/);
rejects(() => validateCivicPenalLaw(law(grave({ approvals: 1 })), severeContext), /登録範囲/);
rejects(() => validateCivicPenalLaw(law(grave({ reviewSeconds: 60 })), severeContext), /少なくとも一日/);
rejects(() => validateCivicPenalLaw(law(grave({ durationSeconds: 123 })), severeContext), /無期/);
rejects(
  () => validateCivicPenalLaw(law(grave({}, { ...preservation, durationSeconds: 86400 })), severeContext),
  /保全期間/,
);
rejects(() => readCivicStatute(offense({ civic: { ...offense().civic, preservation } })), /重大事件/);
rejects(() => readCivicStatute(offense({ title: '連絡先 test@example.org' })), /一般的/);
assert.match(civicArticle(grave()).text, /86400秒ごとに司法審査/);
assert.match(civicArticle(grave()).text, /確認できなければ解除し、再開しない/);
const permanent = grave({ approvals: 0, reviewSeconds: null });
const permanentContext = {
  ...severeContext,
  threeLevels: true,
  permanentLife: true,
  judiciary: { ...severeContext.judiciary, maximumLifeReviewSeconds: undefined },
};
assert.doesNotThrow(() => validateCivicPenalLaw(law(permanent), permanentContext));
assert.doesNotThrow(() => bindCivicScopeChannels(permanent, permanentContext, permanent));
const permanentText = civicArticle(permanent).text;
assert.match(permanentText, /永久、人間の承認なし、定期審査なし/);
assert.match(permanentText, /三段階.*全員一致/);
assert.match(permanentText, /個別恩赦.*残刑を免除.*無効判断/);
assert.doesNotMatch(permanentText, /秒ごとに司法審査|次の一期間|null秒/);
rejects(() => readCivicStatute(grave({ reviewSeconds: null })), /承認数0/);
rejects(() => readCivicStatute(grave({ approvals: 0, reviewSeconds: undefined })), /法定上限外/);
rejects(() => readCivicStatute(grave({ approvals: 0, reviewSeconds: 0 })), /法定上限外/);
rejects(() => validateCivicPenalLaw(law(permanent), { ...permanentContext, threeLevels: false }), /三審制/);
rejects(() => validateCivicPenalLaw(law(permanent), { ...severeContext, threeLevels: true }), /組織法A3/);
rejects(() => validateCivicPenalLaw(law(permanent), {
  ...permanentContext, judiciary: { ...permanentContext.judiciary, allowedSanctions: ['warning'] },
}), /登録範囲/);
rejects(() => bindCivicScopeChannels(grave(), severeContext, grave()), /旧法の定期審査/);
console.log('civic sentencing checks passed');

for (const [subject, ctx] of [[offense(), context], [permanent, permanentContext]]) {
  const original = law(subject);
  const next = draftCivicArticle(subject);
  const revised = { ...original, text: next.text, provisions: { ...original.provisions, articles: [next] } };
  assert.match(next.text, /^第一条（.+）\n/);
  assert.doesNotMatch(next.text, /SHA-256|[a-f0-9]{64}|CIVIC_/);
  assert.deepEqual(matchingCivicArticle(subject, original.text), original.provisions.articles[0]);
  assert.deepEqual(matchingCivicArticle(subject, next.text), next);
  validateCivicPenalLaw(revised, ctx);
  rejects(() => validateCivicPenalLaw({ ...revised, text: next.text + '追加' }, ctx), /公開条文/);
  rejects(() => validateCivicPenalLaw({ ...revised, provisions: original.provisions }, ctx), /公開条文/);
}
assert.match(draftCivicArticle(permanent).text, /一審、上訴審及び最終審.*全員一致/);
assert.match(draftCivicArticle(permanent).text, /終身刑.*定期審査.*個別恩赦/);
assert.match(draftCivicArticle(offense()).text, /2分、執行猶予1日/);
