import { ChannelType, InteractionContextType, MessageFlags, PermissionFlagsBits,
  type ChatInputCommandInteraction } from "discord.js";
import { ModelError, type Embedder, type RecordAudit } from "../ai/model.ts";
import type { Store } from "../db/store.ts";
import { JournalError, type Journal } from "../logging/journal.ts";
import type { ChannelObservation, CommandResult } from "../types.ts";
import { observeChannel } from "./gateway.ts";

export function splitMemory(content: string) {
  const characters = Array.from(content.trim());
  const chunks: string[] = [];
  for (let start = 0; start < characters.length; start += 600) {
    const text = characters.slice(start, start + 700).join("").trim();
    if (text) chunks.push(text);
    if (start + 700 >= characters.length) break;
  }
  return chunks;
}

interface MemorySubmission {
  id: string;
  userId: string;
  userNickname: string;
  content: string;
  channel: ChannelObservation | null;
}

export function createMemoryWriter(store: Pick<Store, "memoryScope" | "remember">,
  journal: Pick<Journal, "commit">, allowedUsers: ReadonlySet<string>, embedder?: Embedder) {
  return async (submission: MemorySubmission): Promise<CommandResult> => {
    if (!allowedUsers.has(submission.userId)) {
      return { outcome: "denied", code: "memory_user_not_allowed", reply: "你沒有寫入參考資料的權限。" };
    }
    const content = submission.content.trim();
    if (!content || content.length > 6000) {
      return { outcome: "failed", code: "invalid_memory_content", reply: "請提供 1 至 6000 字元的參考資料。" };
    }
    if (!embedder) {
      return { outcome: "failed", code: "embedding_disabled", reply: "目前未啟用向量記憶，請聯絡維護者。" };
    }
    const audit: RecordAudit = (event) =>
      journal.commit({ kind: "command_audit", interactionId: submission.id, event });
    const texts = splitMemory(content);
    // Also confirms that the preceding command_received entry has reached PostgreSQL.
    await audit({ stage: "memory_write", outcome: "started", data: { chunkCount: texts.length } });
    try {
      const scope = submission.channel ? await store.memoryScope(submission.channel) : null;
      let count: number | undefined;
      if (!scope || scope.adult === submission.channel!.adult) {
        const vectors = await embedder.encode(texts, audit);
        count = await store.remember(scope, { interactionId: submission.id, actorId: submission.userId,
          userNickname: submission.userNickname }, embedder.key,
        texts.map((text, index) => ({ text, vector: vectors[index] })));
      }
      if (count === undefined) {
        await audit({ stage: "memory_write", outcome: "failed", data: { reason: "channel_scope_changed" } });
        return { outcome: "failed", code: "memory_scope_changed", reply: "頻道狀態已變更，請重新執行指令。" };
      }
      await audit({ stage: "memory_write", outcome: "received", data: { chunkCount: count, modelKey: embedder.key } });
      return { outcome: "succeeded", code: "memory_stored",
        reply: scope ? `已寫入 ${count} 段參考資料。本頻道之後的回答可檢索這些資料。`
          : `已寫入 ${count} 段共用參考資料，可供這隻 Bot 在各頻道回答時檢索。` };
    } catch (error) {
      if (error instanceof JournalError) throw error;
      await audit({ stage: "memory_write", outcome: "failed",
        data: { reason: error instanceof ModelError ? "embedding_failed" : "storage_failed" } });
      return { outcome: "failed", code: "memory_write_failed", reply: "參考資料寫入失敗，請稍後再試。" };
    }
  };
}

export function createMemoryHandler(store: Pick<Store, "memoryScope" | "remember">,
  journal: Pick<Journal, "commit">, allowedUsers: ReadonlySet<string>, embedder?: Embedder) {
  const write = createMemoryWriter(store, journal, allowedUsers, embedder);
  return async (interaction: ChatInputCommandInteraction): Promise<CommandResult> => {
    if (!allowedUsers.has(interaction.user.id)) {
      return { outcome: "denied", code: "memory_user_not_allowed", reply: "你沒有寫入參考資料的權限。" };
    }
    const inGuild = interaction.inGuild();
    if (inGuild ? interaction.channel?.type !== ChannelType.GuildText :
      interaction.channel?.type !== ChannelType.DM && interaction.context !== InteractionContextType.BotDM) {
      return { outcome: "denied", code: "memory_channel_unsupported", reply: "請在伺服器文字頻道或 Bot 私訊使用。" };
    }
    if (inGuild && !interaction.appPermissions?.has(PermissionFlagsBits.ViewChannel)) {
      return { outcome: "denied", code: "missing_bot_permissions", reply: "請先授予 Bot 檢視頻道的權限。" };
    }
    await interaction.deferReply(inGuild ? { flags: MessageFlags.Ephemeral } : {});
    const member = interaction.member;
    const nickname = member && ("displayName" in member ? member.displayName : member.nick);
    return write({ id: interaction.id, userId: interaction.user.id,
      userNickname: nickname ?? interaction.user.displayName,
      content: interaction.options.getString("content", true),
      channel: inGuild && interaction.channel?.type === ChannelType.GuildText ? observeChannel(interaction.channel) : null });
  };
}
