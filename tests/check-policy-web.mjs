import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { approvalPill, flashErrorMessage } from '../worker/src/polity/views/shared.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
assert.equal(approvalPill(50), '<span class="pill num">50%（中立）</span>');
assert.equal(approvalPill(-1), '<span class="pill">スコア未取得</span>');
assert.doesNotMatch(approvalPill(-1), /棄権|関連薄/);
const [layout, router, actions, syncApi, hostSync, parliament, rules, client, participation] = await Promise.all([
  'worker/src/polity/layout.ts',
  'worker/src/polity/router.ts',
  'worker/src/polity/actions.ts',
  'worker/src/polity/sync-api.ts',
  'host/sync.ts',
  'worker/src/polity/views/parliament.ts',
  'worker/src/polity/views/rules.ts',
  'worker/src/polity/client.ts',
  'worker/src/polity/participation.ts',
].map((path) => readFile(resolve(ROOT, path), 'utf8')));
assert.doesNotMatch(layout, /マイ方針|\/context/);
assert.match(router, /subPath === '\/context'[\s\S]{0,120}redirectResponse/);
assert.match(router, /subPath === '\/api\/my-context'[\s\S]{0,100}410/);
assert.match(actions, /subPath === '\/context'[\s\S]{0,240}410/);
assert.match(syncApi, /url\.pathname === '\/api\/polity\/context'[\s\S]{0,100}410/);
assert.doesNotMatch(hostSync, /citizen_contexts|\/api\/polity\/context|ctx_sync_watermark/);
assert.doesNotMatch(participation, /polity_citizen_contexts|effective_text|human_text|auto_draft/);
assert.match(parliament, /自分の適合度評価/);
assert.doesNotMatch(router, /polity_proposal_citizen_evals|myEval/);
assert.doesNotMatch(syncApi, /INSERT INTO polity_proposal_citizen_evals/);
assert.match(parliament, /Discordの「議案の詳細」/);
assert.match(parliament, /平均適合度（全員の単純平均、50%は中立）/);
assert.match(parliament, /自動施行を保留しました/);
assert.match(parliament, /審査が未完了です。再試行可能/);
assert.match(parliament, /AIの提案理由/);
assert.match(parliament, /予想する負担/);
assert.match(parliament, /観測する結果/);
assert.match(parliament, /既存の話し合いを見る/);
assert.match(parliament, /Discord の #ルール「自動投票」投稿/);
assert.doesNotMatch(parliament + rules, /\/context|マイ方針|公開発言から推定/);
assert.doesNotMatch(router + parliament, /anonEvals|AnonymousBallotEvalRow|適合度の理由（匿名）/);
assert.doesNotMatch(client, /citizen-context|api\/my-context|contextHasPendingEdits/);
assert.match(flashErrorMessage('closed'), /投票できません/);

console.log('[PASS] retired Web profiles, protected vote scores, and public score display');
