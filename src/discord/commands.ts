import {
  ApplicationIntegrationType, ChannelType, DiscordAPIError, InteractionContextType, MessageFlags,
  PermissionFlagsBits, RateLimitError, SlashCommandBuilder, type ChatInputCommandInteraction,
} from "discord.js";
import { waferPrices } from "../ai/wafer-pricing.ts";
import type { ModelConfig } from "../config.ts";
import type { InstallationAction, Store } from "../db/store.ts";
import type { Journal } from "../logging/journal.ts";
import type { CommandResult } from "../types.ts";
import { observeChannel } from "./gateway.ts";
import type { createMemoryHandler } from "./memory-command.ts";

const ephemeral = { flags: MessageFlags.Ephemeral } as const;

const helpReply = [
  "我是小千，溫和有禮的聊天 Bot。提及或回覆我就能聊天。",
  "具備管理頻道權限可用 `/install` 開啟自動回覆，或 `/uninstall` 關閉。",
  "白名單使用者可用 `/remember content:資料` 寫入參考資料，也可在 DM 直接貼上共用資料。",
  "`/usage` 查詢模型用量及費用估算（需管理伺服器權限）；`/author` 查看作者網站。",
  "",
  "https://ai-discord-bot.gary05cx.com/",
].join("\n");

function command(action: InstallationAction, description: string) {
  return new SlashCommandBuilder()
    .setName(action)
    .setDescription(description)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild);
}

export const installationCommands = [
  command("install", "開啟本頻道的聊天記憶與自動回覆"),
  command("uninstall", "關閉本頻道的自動回覆，改用提及或回覆 Bot"),
];

export const commands = [
  ...installationCommands,
  new SlashCommandBuilder()
    .setName("remember")
    .setDescription("白名單使用者寫入參考資料，支援私訊")
    .setDefaultMemberPermissions(null)
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild, InteractionContextType.BotDM)
    .addStringOption((option) => option.setName("content").setDescription("要保存的參考資料，最多 6000 字元")
      .setRequired(true).setMinLength(1).setMaxLength(6000)),
  new SlashCommandBuilder()
    .setName("help")
    .setDescription("查看 Bot 簡介與使用方式")
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild),
  new SlashCommandBuilder()
    .setName("author")
    .setDescription("查看作者網站")
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild),
  new SlashCommandBuilder()
    .setName("usage")
    .setDescription("查詢小千累積的美元費用估算")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild),
];

export function createUsageHandler(store: Pick<Store, "usageTotals">, models: ModelConfig | ModelConfig[]) {
  const routes = Array.isArray(models) ? models : [models];
  return async (interaction: ChatInputCommandInteraction): Promise<CommandResult> => {
    const inGuild = interaction.inGuild();
    if (!inGuild || !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      return { outcome: "denied", code: inGuild ? "missing_manage_guild" : "guild_required",
        reply: "請由具備管理伺服器權限的成員執行。" };
    }

    await interaction.deferReply(ephemeral);
    const usage = await Promise.all(routes.map(async (model) => ({
      model,
      totals: await store.usageTotals(model.model, model.routeId, routes.length === 1),
    }))).catch(() => undefined);
    if (!usage) {
      return { outcome: "failed", code: "usage_unavailable", reply: "暫時無法查詢模型用量，請稍後再試。" };
    }
    const metered = usage.filter(({ totals }) => totals.matched);
    if (!metered.length) {
      return { outcome: "no_data", code: "no_usage", reply: "目前沒有可估算的用量。" };
    }

    const number = (value: number) => value.toLocaleString("en-US");
    const money = (value: number) => value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 10 });
    const lines = await Promise.all(metered.map(async ({ model, totals }) => {
      const rates = await waferPrices(model);
      const usd = rates && (totals.cached === 0 || rates.cached !== undefined) ?
        (totals.uncached * rates.input + totals.cached * (rates.cached ?? 0) + totals.output * rates.output) / 1_000_000 :
        undefined;
      const tokens = `輸入 ${number(totals.uncached + totals.cached)}／輸出 ${number(totals.output)} tokens`;
      return { label: model.routeId ?? model.model, tokens, usd, wafer: model.baseUrl.replace(/\/+$/, "") === "https://pass.wafer.ai/v1" };
    }));
    if (routes.length === 1 && lines[0].usd !== undefined) {
      return { outcome: "succeeded", code: "estimate_returned", reply: `累積費用估算：US$${money(lines[0].usd)}` };
    }
    if (routes.length === 1 && lines[0].wafer) {
      return { outcome: "failed", code: "pricing_unavailable", reply: "暫時無法取得適用的 Wafer 費率。" };
    }
    return { outcome: "succeeded", code: "usage_returned", reply: lines.map(({ label, tokens, usd }) =>
      `${label}：${tokens}${usd === undefined ? "" : `，估算 US$${money(usd)}`}`).join("\n") };
  };
}

export function createInstallationHandler(
  store: Pick<Store, "changeInstallation">,
  installed: Set<string>,
  privacyUrl?: string,
) {
  const pending = new Map<string, Promise<void>>();

  return async (interaction: ChatInputCommandInteraction, action: InstallationAction): Promise<CommandResult> => {
    if (interaction.channel?.type !== ChannelType.GuildText ||
        !interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels)) {
      return { outcome: "denied",
        code: interaction.channel?.type === ChannelType.GuildText ? "missing_manage_channels" : "guild_text_required",
        reply: "請由具備管理頻道權限的成員在伺服器文字頻道執行。" };
    }
    if (action === "install" && !interaction.appPermissions?.has([
      PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory,
    ])) {
      return { outcome: "denied", code: "missing_bot_permissions",
        reply: "請先授予 Bot 檢視頻道、發送訊息及讀取訊息歷史的權限。" };
    }

    const channel = observeChannel(interaction.channel);
    // Acknowledge immediately and apply same-channel changes in interaction order.
    const previous = pending.get(channel.channelId);
    const work = Promise.all([previous, interaction.deferReply(ephemeral)]).then(async () => {
      const result = await store.changeInstallation(channel, action, {
        id: interaction.id, userId: interaction.user.id, occurredAt: interaction.createdAt.toISOString(),
      });
      if (result.enabled) installed.add(channel.channelId);
      else installed.delete(channel.channelId);
      return result;
    });
    const settled = Promise.allSettled([previous, work]).then(() => {});
    pending.set(channel.channelId, settled);

    let result: Awaited<typeof work>;
    try {
      result = await work;
    } catch (error) {
      if (!interaction.deferred) throw error;
      return { outcome: "failed", code: "installation_storage_failed", reply: "暫時無法儲存頻道設定，請稍後再試。" };
    } finally {
      if (pending.get(channel.channelId) === settled) pending.delete(channel.channelId);
    }

    const policy = privacyUrl ? ` 隱私政策與資料申請方式：${privacyUrl}` : "";
    const reply = result.enabled
      ? `${result.changed ? "已啟用" : "本頻道已啟用"}聊天記憶與自動回覆。頻道訊息會保存並用於聊天前文。${policy}`
      : `${result.changed ? "已關閉本頻道的自動回覆" : "本頻道的自動回覆已關閉"}。你仍可提及或回覆 Bot 來呼叫它。`;
    return { outcome: result.changed ? "succeeded" : "no_change",
      code: result.changed ? "settings_changed" : "settings_unchanged", reply, installation: result };
  };
}

export function createCommandHandler(
  journal: Pick<Journal, "append">,
  installation: ReturnType<typeof createInstallationHandler>,
  usage: ReturnType<typeof createUsageHandler>,
  memory?: ReturnType<typeof createMemoryHandler>,
) {
  const active = new Set<string>();

  return async (interaction: ChatInputCommandInteraction) => {
    const { id: interactionId, commandName, guildId, channelId, member, user } = interaction;
    if (active.has(interactionId)) return;
    active.add(interactionId);
    try {
      const nickname = member && ("displayName" in member ? member.displayName : member.nick);
      await journal.append({ kind: "command_received", invocation: {
        interactionId, guildId, channelId, actorId: user.id, userNickname: nickname ?? user.displayName,
        commandName, occurredAt: interaction.createdAt.toISOString(),
        ...(commandName === "remember" && { inputText: interaction.options.getString("content") ?? "" }),
      } });

      const complete = (result: CommandResult) => journal.append({
        kind: "command_result", interactionId, completedAt: new Date().toISOString(), result,
      });
      let result: CommandResult;
      try {
        if (commandName === "install" || commandName === "uninstall") {
          result = await installation(interaction, commandName);
        } else if (commandName === "usage") {
          result = await usage(interaction);
        } else if (commandName === "remember") {
          result = memory ? await memory(interaction) :
            { outcome: "failed", code: "memory_unavailable", reply: "目前無法寫入參考資料，請聯絡維護者。" };
        } else if (commandName === "help") {
          result = { outcome: "succeeded", code: "help_returned", reply: helpReply };
        } else if (commandName === "author") {
          result = { outcome: "succeeded", code: "author_returned", reply: "https://gary05cx.com/" };
        } else {
          result = { outcome: "ignored", code: "unsupported_command" };
        }
      } catch (error) {
        await complete({ outcome: "failed", code: "command_execution_failed" });
        throw error;
      }

      await complete(result);
      if (result.reply === undefined) return;
      try {
        if (interaction.deferred) await interaction.editReply(result.reply);
        else await interaction.reply({ ...(guildId ? ephemeral : {}), content: result.reply });
      } catch (error) {
        const rejected = error instanceof RateLimitError ||
          (error instanceof DiscordAPIError && error.status >= 400 && error.status < 500);
        await journal.append({ kind: "command_reply", interactionId, status: rejected ? "failed" : "unknown" });
        throw error;
      }
      await journal.append({ kind: "command_reply", interactionId, status: "sent" });
    } finally {
      active.delete(interactionId);
    }
  };
}
