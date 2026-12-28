import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { POLITY_CONFIG, resolveConfigPath } from '../config.ts';
import { enactmentAt, labels, publicHistory } from '../host/physics/enactment-history.ts';

try {
  const { values } = parseArgs({ options: { state: { type: 'string' }, at: { type: 'string' }, json: { type: 'boolean' } } });
  const root = resolveConfigPath(process.env.POLITY_RUNTIME_ROOT, POLITY_CONFIG.runtime.runtimeRoot, resolve('polity-runtime'));
  const state = JSON.parse(readFileSync(values.state ?? resolve(root, 'state.json'), 'utf8'));
  const rows = publicHistory(state, state.activeCommit);
  let result = rows;
  if (values.at !== undefined) {
    const time = Date.parse(values.at);
    if (!Number.isSafeInteger(time) || !/(Z|[+-]\d\d:\d\d)$/i.test(values.at)) throw new Error('invalid-time');
    const found = enactmentAt(rows, time);
    result = found ? [found] : [];
    if (!found) process.exitCode = 2;
  }
  if (values.json) console.log(JSON.stringify(result));
  else if (!result.length) console.log('この日時の施行記録はありません。');
  else for (const row of result)
    console.log('#' + row.sequence, row.atMs === null ? '日時不明' : new Date(row.atMs).toISOString(), labels[row.kind], row.commit);
} catch (error) {
  console.error(error.code === 'ENOENT' ? 'Watchdog の state.json がありません。通常起動では施行履歴を作成しません。' :
    '施行記録または引数を確認してください。npm run history -- [--state state.json] [--at 2026-12-28T09:00:00+09:00] [--json]');
  process.exitCode = 1;
}
