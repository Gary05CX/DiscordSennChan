import { conversationDefaults } from "../config.ts";
import { ModelError, type Embedder, type RecordAudit } from "../ai/model.ts";
import { eligibleImage, readImage } from "../ai/ocr.ts";
import { hasRepeatedClosingMarkers, withoutBotMention } from "../ai/presentation.ts";
import type { MemoryMessage, Store } from "../db/store.ts";
import { thinkingText, type ChatMessage, type Turn } from "../types.ts";
import type { DiscordGateway } from "./gateway.ts";

export type ContextStore = Pick<Store,
  "recent" | "saveContext" | "saveOcr" | "missingVectors" | "saveVectors" | "search">;

function newestFirst(a: { id: string }, b: { id: string }) {
  return b.id.length - a.id.length || b.id.localeCompare(a.id);
}

function usableHistory(message: ChatMessage) {
  return !(message.isBot || message.role === "assistant") ||
    (message.text !== thinkingText && !hasRepeatedClosingMarkers(message.text));
}

function textForMemory(message: ChatMessage, botId: string) {
  return [withoutBotMention(message.text, botId), message.ocr].filter(Boolean).join("\n").slice(0, 2400);
}

export function contextMessage(message: ChatMessage, botId: string, current = false) {
  return {
    id: message.id,
    referenceId: message.referenceId,
    author: message.author.slice(0, 100),
    authorId: message.authorId,
    isBot: message.isBot ?? message.role === "assistant",
    role: message.role,
    text: withoutBotMention(message.text, botId).slice(0, current ? 4000 : 700),
    ...(message.ocr && { imageText: message.ocr.slice(0, current ? 2400 : 700) }),
    ...(message.attachments.length && { attachmentCount: message.attachments.length }),
  };
}

export interface ConversationInput {
  self: { id: string };
  current: ReturnType<typeof contextMessage>;
  history: ReturnType<typeof contextMessage>[];
  knowledge?: { id: string; text: string }[];
}

export type MemorySearch = ConversationContext["searchMemory"];

export class ConversationContext {
  constructor(
    private readonly store: ContextStore,
    private readonly discord: Pick<DiscordGateway, "botId" | "history">,
    private readonly embedder: Embedder | undefined,
    private readonly imageReader: typeof readImage | undefined,
    private readonly minSimilarity = 0.7,
    private readonly limits = conversationDefaults,
  ) {}

  private async recognize(input: ChatMessage, audit: RecordAudit) {
    if (input.ocr !== undefined || !input.attachments.length) return input;
    if (!this.imageReader) {
      await audit({ stage: "ocr", outcome: "disabled" });
      return input;
    }
    const images = input.attachments.filter(eligibleImage).slice(0, this.limits.ocrAttachments);
    if (!images.length) {
      await audit({ stage: "ocr", outcome: "unsupported" });
      return input;
    }
    const results: string[] = [];
    let failed = false;
    for (const image of images) {
      await audit({ stage: "ocr", outcome: "started", data: { attachmentId: image.id } });
      let text: string;
      try {
        text = await this.imageReader(image);
      } catch {
        failed = true;
        await audit({ stage: "ocr", outcome: "failed", data: { attachmentId: image.id } });
        continue;
      }
      results.push(text);
      await audit({ stage: "ocr", outcome: text ? "received" : "empty", data: { attachmentId: image.id, text } });
    }
    const ocr = results.filter(Boolean).join("\n");
    if (ocr || !failed) await this.store.saveOcr(input.id, ocr);
    return ocr ? { ...input, ocr } : input;
  }

  async build(turn: Turn, audit: RecordAudit): Promise<ConversationInput> {
    const stored = (await this.store.recent(turn, this.limits.historyMessages)).filter(usableHistory);
    let recent = stored;
    // Direct calls refresh recent history even when older calls already filled the database.
    const explicit = !turn.message.isBot && (turn.trigger === "mention" || turn.trigger === "reply");
    if (explicit || stored.length < this.limits.historyMessages) {
      await audit({ stage: "discord_history", outcome: "started" });
      let fetched: ChatMessage[] | undefined;
      try {
        fetched = await this.discord.history(turn.scope.channelId, turn.id, this.limits.historyMessages);
      } catch {
        await audit({ stage: "discord_history", outcome: "failed" });
      }
      if (fetched) {
        const candidates = fetched.filter((message) => usableHistory(message) && newestFirst(turn.message, message) < 0 &&
          (!turn.scope.historyAfter || message.createdAt >= turn.scope.historyAfter));
        recent = [...new Map([...candidates, ...stored].map((message) => [message.id, message])).values()]
          .sort(newestFirst).slice(0, this.limits.historyMessages);
        const storedIds = new Set(stored.map((message) => message.id));
        const backfilled = recent.filter((message) => !storedIds.has(message.id));
        await this.store.saveContext(turn, backfilled);
        await audit({ stage: "discord_history", outcome: "received",
          data: { usedIds: backfilled.map((message) => message.id), returnedCount: fetched.length } });
      }
    }
    const input = await this.recognize(turn.message, audit);
    // Read a directly referenced attachment on demand. Older snapshots reuse OCR already stored.
    for (const [index, message] of recent.entries()) {
      if (message.id === input.referenceId) recent[index] = await this.recognize(message, audit);
    }
    await this.index(input, recent, audit);
    const history = [...recent].sort(newestFirst).reverse()
      .map((message) => contextMessage(message, this.discord.botId));
    await audit({ stage: "context", outcome: "assembled",
      data: { recentIds: recent.map((message) => message.id), memoryIds: [], history } });
    return {
      self: { id: this.discord.botId },
      current: contextMessage(input, this.discord.botId, true),
      history,
    };
  }

  private async index(input: ChatMessage, recent: ChatMessage[], audit: RecordAudit) {
    const embedder = this.embedder;
    if (!embedder) return;
    const query = textForMemory(input, this.discord.botId);
    if (!query) return;
    await audit({ stage: "memory_index", outcome: "started" });
    try {
      const recentTexts = recent.map((message) => ({
        id: message.id, text: textForMemory(message, this.discord.botId),
      })).filter(({ text }) => text);
      const missing = new Set(await this.store.missingVectors(embedder.key, recentTexts.map(({ id }) => id)));
      const batch = [{ id: input.id, text: query }, ...recentTexts.filter(({ id }) => missing.has(id))];
      const vectors = await embedder.encode(batch.map(({ text }) => text), audit);
      await this.store.saveVectors(embedder.key, batch.map(({ id }, index) => ({ id, vector: vectors[index] })));
      await audit({ stage: "memory_index", outcome: "received", data: { messageIds: batch.map(({ id }) => id) } });
    } catch (error) {
      if (!(error instanceof ModelError)) throw error;
      await audit({ stage: "memory_index", outcome: "degraded" });
    }
  }

  async searchMemory(turn: Turn, context: ConversationInput, rawQuery: string, audit: RecordAudit,
    requireCurrentScope: () => Promise<void>): Promise<ConversationInput | undefined> {
    const embedder = this.embedder;
    const query = rawQuery.trim().slice(0, 240);
    if (!embedder || !query) return;
    await requireCurrentScope();
    await audit({ stage: "memory", outcome: "started", data: { query, minSimilarity: this.minSimilarity } });
    let vector: number[];
    try {
      [vector] = await embedder.encode([query], audit);
    } catch (error) {
      if (!(error instanceof ModelError)) throw error;
      await audit({ stage: "memory", outcome: "degraded" });
      return;
    }
    await requireCurrentScope();
    let matches: MemoryMessage[];
    try {
      matches = await this.store.search(turn, embedder.key, vector, context.history[0]?.id ?? turn.id,
        [turn.id, ...context.history.map(({ id }) => id)], this.minSimilarity, this.limits.memoryResults);
    } catch {
      await audit({ stage: "memory", outcome: "failed" });
      return;
    }
    const result = matches.filter(usableHistory);
    await audit({ stage: "memory", outcome: result.length ? "received" : "empty",
      data: { messageIds: result.map(({ id }) => id) } });
    if (!result.length) return;
    const knowledge = result.filter((message) => message.knowledge).map(({ id, text }) => ({ id, text }));
    const history = [...context.history, ...result.filter((message) => !message.knowledge)
      .map((message) => contextMessage(message, this.discord.botId))]
      .sort(newestFirst).reverse();
    await audit({ stage: "context", outcome: "assembled",
      data: { recentIds: context.history.map(({ id }) => id), memoryIds: result.map(({ id }) => id), history,
        ...(knowledge.length && { knowledge }) } });
    return { ...context, history, ...(knowledge.length && { knowledge }) };
  }
}
