#!/usr/bin/env node
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readEnvFile, validSnowflake } from './bot-config.mjs';

export async function runDoctor({ directory = process.cwd(), output = process.stdout, configModule } = {}) {
  const write = message => output.write(`${message}\n`);
  let file;
  try { file = await readEnvFile(directory); }
  catch (error) {
    if (error?.code === 'ENOENT') { write('.env がありません。npm run setup を実行してください。'); return 1; }
    write('.env を読み取れません。ファイル権限と形式を確認してください。'); return 2;
  }
  const env = file.env;
  const missing = [];
  const token = env.DISCORD_TOKEN?.trim();
  if (!token) missing.push('DISCORD_TOKEN');
  const guildId = env.DISCORD_GUILD_ID?.trim();
  if (!guildId) missing.push('DISCORD_GUILD_ID');
  else if (!validSnowflake(guildId)) { write('対象サーバーID (DISCORD_GUILD_ID) の形式が正しくありません。'); return 1; }

  if (env.DISCORD_CLIENT_ID?.trim() && !validSnowflake(env.DISCORD_CLIENT_ID)) {
    write('Bot Application ID (DISCORD_CLIENT_ID) の形式が正しくありません。');
    return 1;
  }

  let scopeError = '';
  try {
    const config = configModule ?? await import('../config.ts');
    config.requireGuildScope(env);
    if (!['0', '1', 'true', 'false', 'on', 'off', 'yes', 'no'].includes((env.POLITY_POLICE_DRY_RUN ?? '1').trim().toLowerCase())) {
      write('POLITY_POLICE_DRY_RUN は 1（実執行停止）または 0（実執行）で指定してください。');
      return 1;
    }
    write(config.resolvePoliceDryRun(env) ? '警察の実執行は停止中です。審査と通知は動きます。' : '注意！ 警察の実執行が有効です。');
  } catch (error) { scopeError = error instanceof Error ? error.message : 'サーバー設定を確認できません。'; }
  if (scopeError && !missing.includes('DISCORD_GUILD_ID')) { write(`サーバー設定: ${scopeError}`); return 1; }

  if (missing.length) {
    write(`不足している必須設定: ${missing.join(', ')}`);
    return 1;
  }
  if (file.mode & 0o077) write('注意: .env の権限が広く設定されています。所有者だけが読める 0600 を推奨します。');
  else write('.env の権限: 所有者だけに限定されています。');

  const provider = (env.SAKANA_AI_PROVIDER || 'openai').trim().toLowerCase();
  if (!['openai', 'openrouter'].includes(provider)) { write('SAKANA_AI_PROVIDER は openai または openrouter にしてください。'); return 1; }
  const keyName = provider === 'openrouter' ? 'OPENROUTER_API_KEY' : 'OPENAI_API_KEY';
  if (env[keyName]?.trim()) write(`${keyName}: 設定済み (値は表示しません)。`);
  else write(`${keyName}: 未設定。AI機能を使う場合は設定してください。`);

  write('起動方式: npm start は Bot 本体を直接起動し、Watchdog IPC なしで動作します。');
  write(env.DISCORD_CLIENT_ID?.trim()
    ? 'Bot Application ID: 設定済み。通常起動とWatchdogの両方で利用できます。'
    : 'Bot Application ID: 未設定。通常起動は自動解決できる構成なら利用できます。Watchdogでは DISCORD_CLIENT_ID を明示設定してください。');
  write('npm run start:watchdog は分離した実行ユーザーと署名鍵を前提に監督プロセスを起動します。通常の一般配布セットアップでは追加のサーバー運用設定が必要です。');
  write('診断は設定ファイルだけを確認しました。Discord/AIへの通信やDB作成は行っていません。');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runDoctor().then(code => { process.exitCode = code; }).catch(() => {
    process.stderr.write('診断に失敗しました。設定ファイルと実行環境を確認してください。\n');
    process.exitCode = 2;
  });
}
