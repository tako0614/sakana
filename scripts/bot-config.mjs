import { open, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import readline from 'node:readline';
import dotenv from 'dotenv';

export const ENV_FILE = '.env';
const SNOWFLAKE = /^[1-9]\d{15,19}$/;

export function parseBotEnv(contents) {
  return dotenv.parse(contents);
}

export function makeMinimalEnv({ token = '', guildId = '', clientId = '', aiProvider = 'openai', aiKey = '' } = {}) {
  const quote = value => `"${String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')}"`;
  return [
    '# Lexernel Bot の最小設定。秘密情報を含むため、このファイルは 0600 で作成されます。',
    `DISCORD_TOKEN=${quote(token)}`,
    `DISCORD_GUILD_ID=${quote(guildId)}`,
    `DISCORD_CLIENT_ID=${quote(clientId)}`,
    'ALLOWED_GUILDS_LEAVE=false',
    'POLITY_DB_PATH=polity.sqlite',
    'DATABASE_PATH=database.sqlite',
    'ARCHIVE_DB_PATH=archive.sqlite',
    'POLITY_POLICE_DRY_RUN=1',
    `SAKANA_AI_PROVIDER=${quote(aiProvider)}`,
    `${aiProvider === 'openrouter' ? 'OPENROUTER_API_KEY' : 'OPENAI_API_KEY'}=${quote(aiKey)}`,
    '',
  ].join('\n');
}

export function validSnowflake(value) {
  return SNOWFLAKE.test(String(value ?? '').trim());
}

export async function createEnvIfMissing(directory, contents) {
  const path = join(directory, ENV_FILE);
  let handle;
  try {
    handle = await open(path, 'wx', 0o600);
  } catch (error) {
    if (error?.code === 'EEXIST') return { created: false, path };
    throw error;
  }
  try {
    await handle.writeFile(contents, 'utf8');
    await handle.chmod(0o600);
  } catch (error) {
    await handle.close();
    throw error;
  }
  await handle.close();
  return { created: true, path };
}

export async function readEnvFile(directory) {
  const path = join(directory, ENV_FILE);
  const contents = await readFile(path, 'utf8');
  const info = await stat(path);
  return { path, contents, env: parseBotEnv(contents), mode: info.mode & 0o777 };
}

export async function askSetupValues({ input = process.stdin, output = process.stdout } = {}) {
  const mute = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  const ask = (prompt, hidden = false) => new Promise(resolve => {
    output.write(prompt);
    const rl = readline.createInterface({ input, terminal: Boolean(input.isTTY), output: hidden ? mute : output });
    rl.question('', answer => { rl.close(); if (hidden) output.write('\n'); resolve(answer.trim()); });
  });
  output.write('Lexernel Bot の初期設定です。秘密値は画面に表示しません。\n');
  const token = await ask('Discord Bot トークン: ', true);
  const guildId = await ask('対象サーバーID: ');
  const clientId = await ask('Bot Application ID (任意。Watchdog運用では設定推奨): ');
  const aiProvider = (await ask('AI provider (openai / openrouter) [openai]: ')) || 'openai';
  let aiKey = '';
  if (aiProvider === 'openai') aiKey = await ask('OpenAI APIキー (後で設定する場合は空欄): ', true);
  else if (aiProvider === 'openrouter') aiKey = await ask('OpenRouter APIキー (後で設定する場合は空欄): ', true);
  return { token, guildId, clientId, aiProvider, aiKey };
}
