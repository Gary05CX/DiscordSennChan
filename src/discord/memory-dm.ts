import { ChannelType, DiscordAPIError, RateLimitError, type Message } from "discord.js";
import type { Store } from "../db/store.ts";
import type { Embedder } from "../ai/model.ts";
import type { Journal } from "../logging/journal.ts";
import type { CommandResult } from "../types.ts";
import { createMemoryWriter } from "./memory-command.ts";

export function createMemoryDmHandler(store: Pick<Store, "memoryScope" | "remember">,
  journal: Pick<Journal, "append" | "commit">, allowedUsers: ReadonlySet<string>, embedder?: Embedder) {
  const write = createMemoryWriter(store, journal, allowedUsers, embedder);
  const active = new Set<string>();
  return async (message: Message) => {
    if (message.channel.type !== ChannelType.DM || message.author.bot || message.webhookId ||
        !allowedUsers.has(message.author.id) || active.has(message.id)) return;
    active.add(message.id);
    const interactionId = `dm:${message.id}`;
    try {
      await journal.append({ kind: "command_received", invocation: {
        interactionId, commandName: "remember", guildId: null, channelId: message.channelId,
        actorId: message.author.id, userNickname: message.author.displayName,
        occurredAt: message.createdAt.toISOString(), inputText: message.content,
      } });
      const complete = (result: CommandResult) => journal.append({
        kind: "command_result", interactionId, completedAt: new Date().toISOString(), result,
      });
      let result: CommandResult;
      try {
        result = await write({ id: interactionId, userId: message.author.id,
          userNickname: message.author.displayName, content: message.content, channel: null });
      } catch (error) {
        await complete({ outcome: "failed", code: "command_execution_failed" });
        throw error;
      }
      await complete(result);
      if (result.reply === undefined) return;
      try {
        await message.reply({ content: result.reply, allowedMentions: { parse: [], repliedUser: false } });
      } catch (error) {
        const rejected = error instanceof RateLimitError ||
          (error instanceof DiscordAPIError && error.status >= 400 && error.status < 500);
        await journal.append({ kind: "command_reply", interactionId, status: rejected ? "failed" : "unknown" });
        throw error;
      }
      await journal.append({ kind: "command_reply", interactionId, status: "sent" });
    } finally {
      active.delete(message.id);
    }
  };
}
