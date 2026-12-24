import type {
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord.js';
import { createHostPolityStack } from '../../../host/boot.js';
import { PolityStorage } from '../../../host/physics/storage.js';

export interface Command {
  data: { readonly name: string; toJSON(): RESTPostAPIChatInputApplicationCommandsJSONBody };
  execute(interaction: ChatInputCommandInteraction): Promise<unknown>;
  autocomplete?(interaction: AutocompleteInteraction): Promise<unknown>;
}

export function buildPolityCommandData(): RESTPostAPIChatInputApplicationCommandsJSONBody[] {
  const storage = new PolityStorage({
    polityDbPath: ':memory:',
    databaseDbPath: ':memory:',
    archiveDbPath: ':memory:',
    memoryDbPath: ':memory:',
  });
  try {
    const { runtime } = createHostPolityStack({ storage, discord: null, cloudflare: null, watchdog: null });
    return runtime.getCommandJsonList() as unknown as RESTPostAPIChatInputApplicationCommandsJSONBody[];
  } finally {
    storage.close();
  }
}

export const commandData: RESTPostAPIChatInputApplicationCommandsJSONBody[] = buildPolityCommandData();
