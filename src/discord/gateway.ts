import {
  ChannelType, DiscordAPIError, MessageFlags, MessageType, PermissionFlagsBits, RateLimitError, SnowflakeUtil,
  type Client, type Message, type TextChannel,
} from "discord.js";
import { thinkingText, type ChannelObservation, type ChannelScope, type ChatMessage, type Trigger } from "../types.ts";

const allowedMentions = { parse: [], repliedUser: false } as const;

function replyError(error: unknown): never {
  if (error instanceof RateLimitError) throw new DeliveryRejected("rate_limited");
  if (error instanceof DiscordAPIError && error.status >= 400 && error.status < 500 &&
      error.status !== 429) {
    throw new DeliveryRejected(String(error.code));
  }
  throw error;
}

export function observeChannel(channel: TextChannel): ChannelObservation {
  return {
    guildId: channel.guildId,
    channelId: channel.id,
    adult: channel.nsfw,
    observedAt: new Date().toISOString(),
  };
}

function regularMessage(message: Message) {
  return !message.webhookId && (message.type === MessageType.Default || message.type === MessageType.Reply);
}

export function humanTextMessage(message: Message) {
  return message.channel.type === ChannelType.GuildText && regularMessage(message) && !message.author.bot;
}

export function participantMessage(message: Message, botId: string, peers: ReadonlySet<string>) {
  return message.channel.type === ChannelType.GuildText && regularMessage(message) &&
    message.author.id !== botId && (!message.author.bot || peers.has(message.author.id));
}

export function snapshot(message: Message, role: ChatMessage["role"]): ChatMessage {
  return {
    id: message.id,
    authorId: message.author.id,
    author: message.member?.displayName ?? message.author.displayName,
    role,
    ...(message.author.bot && { isBot: true }),
    text: message.content,
    createdAt: message.createdAt.toISOString(),
    referenceId: message.reference?.messageId ?? null,
    attachments: message.attachments.map((attachment) => ({
      id: attachment.id, filename: attachment.name, url: attachment.url,
      contentType: attachment.contentType ?? null, bytes: attachment.size,
      width: attachment.width, height: attachment.height,
    })),
  };
}

export async function messageTrigger(
  message: Message,
  botId: string,
  installed: boolean,
): Promise<{ trigger?: Trigger; referenceLookupFailed?: boolean }> {
  if (message.content.includes(`<@${botId}>`) || message.content.includes(`<@!${botId}>`)) {
    // A raw mention inside a code block does not necessarily ping the bot.
    if (message.mentions.users.has(botId)) return { trigger: "mention" };
  }
  if (message.type === MessageType.Reply && message.reference?.messageId &&
      message.reference.channelId === message.channelId) {
    try {
      const author = message.mentions.repliedUser ?? (await message.fetchReference()).author;
      if (author.id === botId) return { trigger: "reply" };
    } catch {
      return { trigger: installed ? "installed" : undefined, referenceLookupFailed: true };
    }
  }
  return { trigger: installed ? "installed" : undefined };
}

export class DiscordGateway {
  constructor(private readonly client: Client<true>, private readonly peers: ReadonlySet<string> = new Set()) {}

  get botId() { return this.client.user.id; }

  async inspect(scope: ChannelScope) {
    const channel = await this.client.channels.fetch(scope.channelId, { force: true });
    if (channel?.type !== ChannelType.GuildText || channel.guildId !== scope.guildId ||
        !channel.permissionsFor(this.client.user)?.has(PermissionFlagsBits.ViewChannel)) {
      return undefined;
    }
    return observeChannel(channel);
  }

  async history(channelId: string, before: string, limit: number) {
    const channel = await this.client.channels.fetch(channelId);
    if (channel?.type !== ChannelType.GuildText) return [];
    const history = await channel.messages.fetch({ before, limit, cache: false });
    return history.filter((message) => regularMessage(message) &&
      (!message.author.bot || ((message.author.id === this.botId || this.peers.has(message.author.id)) &&
        message.content !== thinkingText))).map((message) =>
      snapshot(message, message.author.id === this.botId ? "assistant" : "user"));
  }

  private isThinking(message: Message) {
    return message.author.id === this.botId && message.content === thinkingText && !message.editedTimestamp;
  }

  private async textChannel(channelId: string) {
    const channel = await this.client.channels.fetch(channelId);
    if (channel?.type !== ChannelType.GuildText) throw new DeliveryRejected();
    return channel;
  }

  async send(channelId: string, referenceId: string, content: string) {
    try {
      const channel = await this.textChannel(channelId);
      const message = await channel.send({
        content, nonce: referenceId, enforceNonce: true,
        reply: { messageReference: referenceId, failIfNotExists: true },
        allowedMentions,
        flags: MessageFlags.SuppressEmbeds,
      });
      return snapshot(message, "assistant");
    } catch (error) {
      replyError(error);
    }
  }

  async edit(channelId: string, messageId: string, content: string) {
    try {
      const channel = await this.textChannel(channelId);
      return snapshot(await channel.messages.edit(messageId, { content, allowedMentions }), "assistant");
    } catch (error) {
      if (error instanceof RateLimitError) throw error;
      replyError(error);
    }
  }

  async findThinking(channelId: string, referenceId: string, startedAt: string) {
    const channel = await this.textChannel(channelId);
    const after = SnowflakeUtil.generate({ timestamp: Date.parse(startedAt) - 5000 }).toString();
    const messages = await channel.messages.fetch({ after, limit: 100, cache: false });
    return messages.find((message) =>
      this.isThinking(message) && message.reference?.messageId === referenceId)?.id;
  }

  async discardThinking(channelId: string, messageId: string) {
    try {
      const channel = await this.textChannel(channelId);
      const message = await channel.messages.fetch({ message: messageId, force: true, cache: false });
      if (!this.isThinking(message)) return false;
      await channel.messages.delete(messageId);
      return true;
    } catch (error) {
      if (error instanceof DiscordAPIError && error.code === 10008) return false;
      throw error;
    }
  }
}

export class DeliveryRejected extends Error {}
