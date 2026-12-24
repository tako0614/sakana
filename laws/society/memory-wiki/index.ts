import type { Client, Interaction } from 'discord.js';
import type { LawCommandSpec, LawExecutionContext, LawModule, RuntimeEvent } from '../../../constitution/types.js';
import { warmArticleRecall } from './lib/article-tree/chat-recall.js';
import { legacyMemoryEnabled } from './lib/article-tree/config.js';
import { memoryCommands } from './lib/command.js';
import { handleMemoryComponent } from './lib/explore.js';
import { startMemorySnapshots } from './lib/snapshot.js';
import { hasVectors, sweepMemoryVectors } from './lib/vectors.js';
import { embedConfig } from '../shared/embed/config.js';
import { memoryWorker } from '../shared/embed/worker.js';
import type { MemoryWikiLawApi } from './api.js';

function wrapMemoryCommands(): LawCommandSpec[] {
  return memoryCommands.map((cmd) => {
    const ac = 'autocomplete' in cmd && typeof cmd.autocomplete === 'function' ? cmd.autocomplete : null;
    return {
      name: cmd.data.name,
      dataJson: cmd.data.toJSON() as unknown as Record<string, unknown>,
      execute: async (rawInteraction) => {
        await cmd.execute(rawInteraction as never);
      },
      ...(ac
        ? {
            autocomplete: async (rawInteraction) => {
              await ac(rawInteraction as never);
            },
          }
        : {}),
    };
  });
}

export function createMemoryWikiLaw(): LawModule<MemoryWikiLawApi> {
  let lastSweepDay = '';
  let stopSnapshots: (() => void) | null = null;

  return {
    manifest: {
      domain: 'society/memory-wiki',
      title: '記憶・知識Wiki法',
      version: '1.0.0',
      summary: '記憶記事ツリー（ArticleTree / /memory）の閲覧・検索・ベクトル更新を定義。',
      capabilities: ['discord.read', 'discord.commands', 'discord.send', 'db.memory', 'db.archive.read', 'web.sync'],
      dependsOn: ['society/archive'],
      schedules: [{ id: 'nightly-memory-vectors', intervalMs: 30 * 60_000, timeoutMs: 120_000 }],
      eventTimeoutMs: 15_000,
    },
    api: {
      isLegacyMemoryEnabled: () => legacyMemoryEnabled(),
    },
    commands: wrapMemoryCommands(),
    async onEvent(event: RuntimeEvent, ctx: LawExecutionContext) {
      if (event.type === 'ready') {
        const client = event.rawClient as Client<true> | undefined;
        const guildIds = (event.guildIds as readonly string[] | undefined) ?? [];
        if (!client) return;
        if (legacyMemoryEnabled()) {
          stopSnapshots?.();
          stopSnapshots = startMemorySnapshots(client);
        }
        if (embedConfig.enabled && embedConfig.prewarm) {
          try {
            if (legacyMemoryEnabled() && guildIds.some((id) => hasVectors(id))) {
              memoryWorker().prewarm();
            }
            for (const id of guildIds) warmArticleRecall(id);
          } catch (error) {
            ctx.log('warn', 'Memory prewarm skipped', { error: String(error) });
          }
        }
        return;
      }

      if (event.type === 'interaction' && (event.kind === 'button' || event.kind === 'select' || event.kind === 'modal')) {
        const raw = event.raw as Interaction | undefined;
        if (raw && (raw.isButton() || raw.isStringSelectMenu() || raw.isModalSubmit())) {
          await handleMemoryComponent(raw);
        }
      }
    },
    async onSchedule(scheduleId, ctx) {
      if (scheduleId !== 'nightly-memory-vectors' || !legacyMemoryEnabled()) return;
      const now = new Date(ctx.now());
      if (now.getHours() !== 5) return;
      const dayKey = now.toISOString().slice(0, 10);
      if (dayKey === lastSweepDay) return;
      lastSweepDay = dayKey;
      await sweepMemoryVectors();
    },
    onShutdown() {
      stopSnapshots?.();
      stopSnapshots = null;
    },
  };
}
