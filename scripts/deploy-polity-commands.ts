import 'dotenv/config';
import type { RESTPostAPIChatInputApplicationCommandsJSONBody } from 'discord.js';
import { createHostPolityStack } from '../host/boot.js';
import { DiscordPhysicsGateway } from '../host/physics/discord.js';
import { loadOrCreateSigningKey } from '../host/physics/signing.js';
import { PolityStorage } from '../host/physics/storage.js';

async function main(): Promise<void> {
  const token = process.env.DISCORD_TOKEN?.trim();
  const clientId = process.env.DISCORD_CLIENT_ID?.trim();
  const guildId = process.env.DISCORD_GUILD_ID?.trim() || undefined;
  if (!token || !clientId) {
    throw new Error('DISCORD_TOKEN and DISCORD_CLIENT_ID are required');
  }

  const storage = new PolityStorage({
    polityDbPath: ':memory:',
    databaseDbPath: ':memory:',
    archiveDbPath: ':memory:',
    memoryDbPath: ':memory:',
  });
  const signingKey = loadOrCreateSigningKey();
  const discord = new DiscordPhysicsGateway({
    token,
    clientId,
    allowedGuildIds: guildId ? [guildId] : [],
    signingKey,
    storage,
  });
  const { runtime } = createHostPolityStack({ storage, discord, signingKey, cloudflare: null, watchdog: null });
  const commands = runtime.getCommandJsonList() as unknown as RESTPostAPIChatInputApplicationCommandsJSONBody[];
  await discord.syncSlashCommands(commands, guildId);
  console.log(`Deployed ${commands.length} Polity OS slash commands (${commands.map((c) => '/' + c.name).join(', ')})`);
  storage.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
