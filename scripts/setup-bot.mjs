import { lstat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createEnvIfMissing, makeMinimalEnv, askSetupValues, validSnowflake } from './bot-config.mjs';

export async function runSetup({ directory = process.cwd(), isTTY = process.stdin.isTTY && process.stdout.isTTY, input, output = process.stdout } = {}) {
  const write = message => output.write(`${message}\n`);
  try {
    await lstat(resolve(directory, '.env'));
    write('.env は既にあります。内容を変更していません。');
    return 0;
  } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  if (isTTY) {
    const values = await askSetupValues({ input, output });
    if (!values.token) { write('DISCORD_TOKEN が空です。設定ファイルは作成しませんでした。'); return 1; }
    if (values.clientId && !validSnowflake(values.clientId)) { write('Bot Application ID の形式が正しくありません。設定ファイルは作成しませんでした。'); return 1; }
    if (!validSnowflake(values.guildId)) { write('対象サーバーIDの形式が正しくありません。設定ファイルは作成しませんでした。'); return 1; }
    if (!['openai', 'openrouter'].includes(values.aiProvider)) { write('AI provider は openai または openrouter を指定してください。設定ファイルは作成しませんでした。'); return 1; }
    const result = await createEnvIfMissing(directory, makeMinimalEnv(values));
    write(result.created ? `.env を作成しました (${result.path}, mode 0600)。秘密値は表示していません。` : '.env は既にあります。内容を変更していません。');
    return 0;
  }

  const result = await createEnvIfMissing(directory, makeMinimalEnv());
  if (result.created) write(`対話端末がないため、空の最小雛形を作成しました (${result.path}, mode 0600)。DISCORD_TOKEN と DISCORD_GUILD_ID を設定してください。`);
  else write('.env は既にあります。内容を変更していません。');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runSetup().then(code => { process.exitCode = code; }).catch(() => {
    process.stderr.write('セットアップに失敗しました。ファイル権限と保存先を確認してください。\n');
    process.exitCode = 2;
  });
}
