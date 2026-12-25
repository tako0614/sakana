// /model — 答えさせるモデルを選ぶ。誰でも自分のぶんだけ変えられる。
//
// 「モデル名が違う」だけの切り替えではない。deepseek は道具を持ったエージェントで、
// evex は 94万件だけで学習した 5.87M の言語モデル。答えの形そのものが変わるので、
// 何が変わるかを毎回出す。

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  InteractionContextType,
  MessageFlags,
  SlashCommandBuilder,
  type ButtonInteraction
} from 'discord.js';

import type { Command } from '../../shared/commands.js';
import {
  ENDPOINTS, MimicError, endpointFor, isSelfHosted, publicUrl, releaseSlot, status, tryAcquireSlot,
  type HealthStatus
} from './client.js';
import { impersonate } from './impersonate.js';
import { clearPersona, forgetPersona, personaCounts, personaFor, setPersona } from './persona.js';
import { DEFAULT_ENGINE, ENGINES, engineCounts, engineFor, engineInfo, setEngine } from './prefs.js';
import { labelledSpeakers } from './plain.js';
import { hasOptedOut, learnedSpeakers, optIn, optOut } from './speakers.js';
import { episodeSpeakers } from './episode.js';

/** 候補に出す人。labels.json (ft 系) と speakers.json (evex-1) のどちらからでも来る。 */
interface SpeakerChoice {
  userId: string;
  name?: string;
  count?: number;
}

// 候補は載っているモデルに合わせる (labels.json があればそちら)
export const speakerPool = (engine = 'evex-3.5'): SpeakerChoice[] => engine === 'evex-6-luna'
  ? episodeSpeakers()
  : (labelledSpeakers().length ? labelledSpeakers() : learnedSpeakers());

// /health の申告は形を保証しないので、表示に使う前に確かめる
const epochText = (value: unknown): string => (value === null || value === undefined ? '?' : String(value));
const lossText = (value: unknown): string => (typeof value === 'number' ? value.toFixed(4) : '?');

/** エンジンの表示名。engineFor が返すものは必ず ENGINES にある。 */
const labelOf = (engine: string): string => engineInfo(engine)?.label ?? engine;

async function overviewPayload(userId: string, guildId: string | null): Promise<{
  readonly embeds: EmbedBuilder[];
  readonly components: ActionRowBuilder<ButtonBuilder>[];
}> {
  const current = engineFor(userId, guildId);
  const counts = new Map(engineCounts(guildId).map((row) => [row.engine, row.users]));

  const selfHosted = Object.keys(ENDPOINTS).filter((key) => engineInfo(key) !== null);
  const health = new Map(await Promise.all(
    selfHosted.map(async (key): Promise<[string, HealthStatus]> => [key, await status(key)])
  ));

  const embed = new EmbedBuilder()
    .setColor('#2b2d31')
    .setTitle('使うモデル')
    .setDescription(`現在の選択: **${labelOf(current)}**`);

  const selfHostedKeys = new Set(selfHosted);
  const switchButtons: ButtonBuilder[] = [];

  for (const [key, info] of Object.entries(ENGINES)) {
    const marks: string[] = [];
    if (key === current) marks.push('選択中');
    if (key === DEFAULT_ENGINE) marks.push('既定');

    const users = counts.get(key) ?? 0;
    if (users > 0) marks.push(`${users}人`);

    const lines = [info.summary];
    let isDown = false;
    if (selfHostedKeys.has(key)) {
      const state: HealthStatus = health.get(key) ?? { up: false };
      isDown = !state.up;
      lines.push(state.up ? '稼働中' : '停止中（現在選べません）');
    }

    embed.addFields({ name: `${info.label}${marks.length ? `（${marks.join(' / ')}）` : ''}`,
                      value: lines.join('\n') });

    if (switchButtons.length < 5) {
      switchButtons.push(
        new ButtonBuilder()
          .setCustomId(`vex:model:${key}`)
          .setLabel(info.label)
          .setStyle(key === current ? ButtonStyle.Primary : ButtonStyle.Secondary)
          .setDisabled(key === current || isDown),
      );
    }
  }

  const LIMIT = 25;
  if (embed.data.fields && embed.data.fields.length > LIMIT) {
    const dropped = embed.data.fields.length - (LIMIT - 1);
    embed.data.fields = embed.data.fields.slice(0, LIMIT - 1);
    embed.addFields({ name: 'ほか', value: `${dropped} 件省略` });
  }

  embed.setFooter({
    text: '自作モデルを選ぶと /as で口調を指定できます'
  });

  const components = switchButtons.length > 0 ? [new ActionRowBuilder<ButtonBuilder>().addComponents(...switchButtons)] : [];
  return { embeds: [embed], components };
}

export async function handleModelSwitchButton(interaction: ButtonInteraction): Promise<boolean> {
  if (!interaction.customId.startsWith('vex:model:')) return false;
  const engine = interaction.customId.slice('vex:model:'.length);
  const chosen = engineInfo(engine);
  if (!chosen) {
    await interaction.reply({ content: 'そのモデルは選べません。', flags: MessageFlags.Ephemeral }).catch(() => {});
    return true;
  }
  if (isSelfHosted(engine)) {
    const health = await status(engine);
    if (!health.up) {
      await interaction.reply({ content: `**${chosen.label}** は現在停止中のため選べません。`, flags: MessageFlags.Ephemeral }).catch(() => {});
      return true;
    }
  }
  setEngine(interaction.user.id, engine, interaction.guildId);
  const panel = await overviewPayload(interaction.user.id, interaction.guildId);
  await interaction
    .update({ content: `**${chosen.label}** に切り替えました。`, embeds: panel.embeds, components: panel.components })
    .catch(() => {});
  return true;
}

export const mimicCommands: Command[] = [
  {
    data: new SlashCommandBuilder()
      .setName('model')
      .setDescription('答えさせるモデルを選ぶ (自分のぶんだけ変わります)')
      .setContexts(InteractionContextType.Guild)
      .addStringOption((option) => option
        .setName('engine')
        .setDescription('省略すると、いまの選択と違いを表示します')
        .setRequired(false)
        .addChoices(
          ...Object.entries(ENGINES).map(([value, info]) => ({ name: info.label, value }))
        )),

    async execute(interaction) {
      const engine = interaction.options.getString('engine');

      // 省略なら表示だけ。誰でも叩けるので、確認と切り替えを同じ入口にしておく
      if (!engine) {
        const panel = await overviewPayload(interaction.user.id, interaction.guildId);
        await interaction.reply({
          embeds: panel.embeds,
          components: panel.components,
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      // 選択肢は登録時に固定されるが、届いた値は名簿で検め直す
      // (`ENGINES[engine]` だと `toString` のような継承プロパティが通る)
      const chosen = engineInfo(engine);
      if (!chosen) {
        await interaction.reply({
          content: `そのモデルは選べません: ${engine}`,
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      // 自作モデルは別プロセス。立っていないものを選ばせると、話しかけるたびに
      // 「起動していません」が返るだけで、選んだ本人には理由が分からない。
      // 選択肢は登録時に固定されるので (addChoices)、ここで断る。
      if (isSelfHosted(engine)) {
        const health = await status(engine);
        if (!health.up) {
          await interaction.reply({
            content: `**${chosen.label}** は現在停止中のため選べません。`,
            flags: MessageFlags.Ephemeral
          });
          return;
        }
      }

      setEngine(interaction.user.id, engine, interaction.guildId);

      const panel = await overviewPayload(interaction.user.id, interaction.guildId);
      await interaction.reply({
        content: `**${chosen.label}** に切り替えました。他の人には影響しません。`,
        embeds: panel.embeds,
        components: panel.components,
        flags: MessageFlags.Ephemeral
      });
    }
  },

  {
    // ユーザー選択にしない。上位48人の外は「実発言を例に真似る」浅い方に落ちるので、
    // 深く似る人を先に出したい。autocomplete なら学習済みの人を上に並べられる。
    data: new SlashCommandBuilder()
      .setName('mimic')
      .setDescription('その人として1発言書かせる (生成物です)')
      .setContexts(InteractionContextType.Guild)
      .addStringOption((option) => option
        .setName('who')
        .setDescription('学習量の多い人ほど似ます')
        .setRequired(true)
        .setAutocomplete(true))
      .addStringOption((option) => option
        .setName('topic')
        .setDescription('振るお題 (省略すると勝手に喋ります)')
        .setRequired(false)),

    async autocomplete(interaction) {
      const typed = (interaction.options.getFocused() ?? '').toLowerCase();

      // 候補は載っているモデルに合わせる。evex-1 は 48 人、evex-ft-1 は 147 人。
      // 学習していない人を候補に出すと、選んだ人だけ浅い返答になって理由が分からない
      const selected = engineFor(interaction.user.id, interaction.guildId);
      const pool = speakerPool(isSelfHosted(selected) ? selected : 'evex-3.5');
      const found = pool
        .filter((row) => !hasOptedOut(row.userId))
        .filter((row) => !typed || (row.name ?? '').toLowerCase().includes(typed))
        .slice(0, 25);

      await interaction.respond(found.map((row) => ({
        name: `${row.name} (${(row.count ?? 0).toLocaleString('en-US')}件)`,
        value: row.userId
      }))).catch(() => {});
    },

    async execute(interaction) {
      const who = interaction.options.getString('who', true);
      const topic = interaction.options.getString('topic');

      // autocomplete を使わず名前を打たれると ID にならない。
      // 数字でなければメンションからの抽出を試して、それでも駄目なら断る
      const targetId = /^\d{5,}$/.test(who) ? who : (who.match(/\d{5,}/)?.[0] ?? null);
      if (!targetId) {
        await interaction.reply({
          content: '候補から選んでください (名前を直接打つと誰か分かりません)。',
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      if (hasOptedOut(targetId)) {
        await interaction.reply({
          content: 'この人は対象から外れています。',
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      // 返答と同じ推論の枠を使う。/mimic だけ数えずにいたので、連打すると推論が積み上がり、
      // その間は全員の返答が詰まった
      if (!tryAcquireSlot()) {
        await interaction.reply({
          content: 'いま別の生成を回しています。少し待ってからもう一度呼んでください。',
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      try {
        // CPU 推論で数秒かかる。黙っていると落ちたように見える
        await interaction.deferReply();

        try {
          // その人が選んでいる世代で生成する。deepseek のままだと自作モデルが
          // 使われないので、既定は evex-3.5 に落とす
          const chosen = engineFor(interaction.user.id, interaction.guildId);
          const engine = isSelfHosted(chosen) ? chosen : 'evex-3.5';
          const { text, how } = await impersonate(targetId, {
            guildId: interaction.guildId,
            channelScope: { mode: 'include', ids: [interaction.channelId] },
            topic,
            channelId: interaction.channelId,
            askerId: interaction.user.id,
            engine
          });

          if (!text) {
            await interaction.editReply(how === 'empty'
              ? 'この人の発言が足りず、真似る材料がありません。'
              : '何も出てきませんでした。もう一度呼ぶと違うものが出ます。');
            return;
          }

          const pool = speakerPool(engine);
          const name = pool.find((row) => row.userId === targetId)?.name;
          // どちらの手で作ったかを出す。深さが違うので、読む側の期待を合わせておく
          const source = (how === 'token' || how === 'label')
            ? '学習済みの口調'
            : '直近の発言から真似';

          await interaction.editReply({
            content: `${text}\n-# ${endpointFor(engine).label} が ${name ?? 'この人'} として書いたもの (${source})`,
            allowedMentions: { parse: [], repliedUser: false }
          });
        } catch (error) {
          console.error('mimic failed:', error);
          await interaction.editReply(error instanceof MimicError && error.down
            ? 'Evex の推論プロセスが起動していません。'
            : `失敗しました: ${error instanceof Error ? error.message : '不明なエラー'}`);
        }
      } finally {
        releaseSlot();
      }
    }
  },

  {
    // /model と同じ形。あちらが「どのモデルで答えるか」で、こちらが「誰として答えるか」。
    // /mimic は1回ぶんだが、これは設定として残るので会話がずっとその口調になる。
    data: new SlashCommandBuilder()
      .setName('as')
      .setDescription('bot に誰として喋らせるか (自分のぶんだけ変わります)')
      .setContexts(InteractionContextType.Guild)
      .addStringOption((option) => option
        .setName('who')
        .setDescription('省略すると、いまの設定を表示します')
        .setRequired(false)
        .setAutocomplete(true))
      .addBooleanOption((option) => option
        .setName('off')
        .setDescription('true にすると bot 自身に戻します')
        .setRequired(false)),

    async autocomplete(interaction) {
      const typed = (interaction.options.getFocused() ?? '').toLowerCase();
      const selected = engineFor(interaction.user.id, interaction.guildId);
      const pool = speakerPool(isSelfHosted(selected) ? selected : 'evex-3.5');
      const found = pool
        .filter((row) => !hasOptedOut(row.userId))
        .filter((row) => !typed || (row.name ?? '').toLowerCase().includes(typed))
        .slice(0, 25);

      await interaction.respond(found.map((row) => ({
        name: `${row.name} (${(row.count ?? 0).toLocaleString('en-US')}件)`,
        value: row.userId
      }))).catch(() => {});
    },

    async execute(interaction) {
      const who = interaction.options.getString('who');
      const off = interaction.options.getBoolean('off');
      const selected = engineFor(interaction.user.id, interaction.guildId);
      const pool = (): SpeakerChoice[] => speakerPool(isSelfHosted(selected) ? selected : 'evex-3.5');
      const nameOf = (id: string): string => pool().find((row) => row.userId === id)?.name ?? id;

      if (off) {
        const changed = clearPersona(interaction.user.id, interaction.guildId);
        await interaction.reply({
          content: changed
            ? 'bot 自身に戻しました。'
            : 'もともと bot 自身のままです。',
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      // 省略なら表示だけ。確認と切り替えを同じ入口にしておく (/model と同じ)
      if (!who) {
        const current = personaFor(interaction.user.id, interaction.guildId);
        const others = personaCounts(interaction.guildId)
          .filter((row) => row.targetId !== current)
          .slice(0, 3)
          .map((row) => `${nameOf(row.targetId)} (${row.users}人)`);

        await interaction.reply({
          content: [
            current
              ? `いまのあなた: **${nameOf(current)} として**`
              : 'いまのあなた: **bot 自身**',
            others.length ? `他の人がよく選んでいるのは ${others.join(' / ')}` : null,
            '`/as who:<候補>` で変えられます。`/as off:true` で戻ります。',
            '効くのは `/model` で自作モデルを選んでいるときだけです。'
          ].filter(Boolean).join('\n'),
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      const targetId = /^\d{5,}$/.test(who) ? who : (who.match(/\d{5,}/)?.[0] ?? null);
      if (!targetId || !pool().some((row) => row.userId === targetId)) {
        await interaction.reply({
          content: '候補から選んでください (学習していない人の口調は出せません)。',
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      if (hasOptedOut(targetId)) {
        await interaction.reply({
          content: 'この人は対象から外れています。',
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      setPersona(interaction.user.id, targetId, interaction.guildId);

      // evex を選んでいない人には効かないので、そこを黙らせない
      const engine = engineFor(interaction.user.id, interaction.guildId);
      await interaction.reply({
        content: [
          `あなたの分を **${nameOf(targetId)} として** にしました。他の人には影響しません。`,
          isSelfHosted(engine)
            ? 'メンションすると、その口調で1発言返します。'
            : `いまのあなたは **${labelOf(engine)}** なので効きません。\`/model\` で自作モデルに変えてください。`
        ].join('\n'),
        flags: MessageFlags.Ephemeral
      });
    }
  },

  {
    // 実在の人の口調を誰でも呼び出せる状態にするので、本人が抜けられる入口を必ず置く
    data: new SlashCommandBuilder()
      .setName('mimic-optout')
      .setDescription('自分を /mimic の対象から外す (いつでも戻せます)')
      .setContexts(InteractionContextType.Guild)
      .addBooleanOption((option) => option
        .setName('back')
        .setDescription('true にすると対象に戻します')
        .setRequired(false)),

    async execute(interaction) {
      const back = interaction.options.getBoolean('back');

      if (back) {
        const changed = optIn(interaction.user.id);
        await interaction.reply({
          content: changed ? '対象に戻しました。' : 'もともと外れていません。',
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      optOut(interaction.user.id);
      // 自分を選んでいた人の設定も消す。残すと黙って効かなくなって理由が分からない
      const dropped = forgetPersona(interaction.user.id, interaction.guildId);
      await interaction.reply({
        content: `外しました。あなたとしては書かれません${dropped ? ` (${dropped}人の /as を解除しました)` : ''}。\`/mimic-optout back:true\` で戻せます。`,
        flags: MessageFlags.Ephemeral
      });
    }
  }
];
