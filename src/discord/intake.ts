import { ChannelType, type Message } from "discord.js";
import type { Journal } from "../logging/journal.ts";
import { thinkingText } from "../types.ts";
import { messageTrigger, observeChannel, participantMessage, snapshot } from "./gateway.ts";

export function createMessageIntake(
  journal: Pick<Journal, "append">,
  installed: ReadonlySet<string>,
  peers: ReadonlySet<string>,
) {
  const intake = new Map<string, Promise<void>>();

  return function receive(message: Message, botId: string, peerFinal = false): Promise<void> {
    if (!participantMessage(message, botId, peers) || message.channel.type !== ChannelType.GuildText) {
      return Promise.resolve();
    }
    const channel = observeChannel(message.channel);
    const enabled = installed.has(channel.channelId);
    // Peer bots only participate in installed channels, even when they mention this bot.
    if (message.author.bot && !enabled) return Promise.resolve();
    // Capture receipt-time state and preserve event order while resolving reply references.
    const input = snapshot(message, "user");
    const pending = (intake.get(channel.channelId) ?? Promise.resolve()).then(async () => {
      const peerPending = Boolean(input.isBot && input.text === thinkingText);
      const { trigger, referenceLookupFailed } = peerPending ? {} :
        await messageTrigger(message, botId, enabled);
      // Ignore ambient messages before writing to either the spool or PostgreSQL.
      if (!enabled && !trigger) return;
      await journal.append({
        kind: "incoming", channel, messageId: message.id, trigger, referenceLookupFailed,
        installedAtReceipt: enabled,
        message: input, peerPending, peerFinal,
        intakeReason: peerPending ? "peer_thinking" : undefined,
      });
    });
    const settled = pending.catch(() => {});
    intake.set(channel.channelId, settled);
    void settled.finally(() => { if (intake.get(channel.channelId) === settled) intake.delete(channel.channelId); });
    return pending;
  };
}
