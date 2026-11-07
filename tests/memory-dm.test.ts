import { expect, test } from "bun:test";
import { ChannelType, type Message } from "discord.js";
import { createMemoryDmHandler } from "../src/discord/memory-dm.ts";
import type { PostgresStore } from "../src/db/store.ts";
import type { JournalEntry } from "../src/types.ts";
import { initialScope, userId } from "./fixtures.ts";

function harness(remember?: PostgresStore["remember"], enabled = true) {
  const events: JournalEntry[] = [];
  const saved: Parameters<PostgresStore["remember"]>[] = [];
  const encoded: string[][] = [];
  const replies: { content: string; allowedMentions: unknown }[] = [];
  const allowedUsers = new Set([userId]);
  const journal = { append: async (entry: JournalEntry) => { events.push(entry); },
    commit: async (entry: JournalEntry) => { events.push(entry); } };
  const receive = createMemoryDmHandler({
    memoryScope: async () => { throw new Error("DM imports must not observe a guild channel"); },
    remember: async (...args) => {
      saved.push(args);
      return remember ? remember(...args) : args[3].length;
    },
  }, journal, allowedUsers, enabled ? { key: "fixture", encode: async (texts) => {
    encoded.push(texts);
    return texts.map(() => [1, 0]);
  } } : undefined);
  const message = (overrides: Record<string, unknown> = {}): Message => ({
    id: "666000000000000001", channelId: "777000000000000001", channel: { type: ChannelType.DM },
    content: "營業時間是早上九時至下午六時。", author: { id: userId, displayName: "資料維護者", bot: false },
    createdAt: new Date(initialScope.observedAt), webhookId: null,
    reply: async (options: typeof replies[number]) => { replies.push(options); }, ...overrides,
  }) as unknown as Message;
  return { events, saved, encoded, replies, allowedUsers, receive, message };
}

test("allowlisted plain DM text becomes audited shared knowledge without invoking normal chat", async () => {
  const h = harness();
  await h.receive(h.message());
  expect(h.saved).toHaveLength(1);
  expect(h.saved[0][0]).toBeNull();
  expect(h.saved[0][1]).toEqual({ interactionId: "dm:666000000000000001", actorId: userId, userNickname: "資料維護者" });
  expect(h.encoded).toEqual([[h.message().content]]);
  expect(h.events[0]).toMatchObject({ kind: "command_received", invocation: {
    guildId: null, inputText: h.message().content, commandName: "remember",
  } });
  expect(h.replies[0]).toEqual({ content: "已寫入 1 段共用參考資料，可供這隻 Bot 在各頻道回答時檢索。",
    allowedMentions: { parse: [], repliedUser: false } });
  expect(h.events.at(-1)).toEqual({ kind: "command_reply", interactionId: "dm:666000000000000001", status: "sent" });
});

test("unlisted users, bots, webhooks and non-DM messages have no import, logging or reply side effects", async () => {
  for (const kind of ["unlisted", "bot", "webhook", "guild", "group"] as const) {
    const h = harness();
    if (kind === "unlisted") h.allowedUsers.clear();
    const overrides = kind === "bot" ? { author: { id: userId, bot: true } } :
      kind === "webhook" ? { webhookId: "webhook" } :
      kind === "guild" ? { channel: { type: ChannelType.GuildText } } :
      kind === "group" ? { channel: { type: ChannelType.GroupDM } } : {};
    await h.receive(h.message(overrides));
    expect([h.saved.length, h.encoded.length, h.events.length, h.replies.length]).toEqual([0, 0, 0, 0]);
  }
});

test("empty DM text and disabled embeddings report failure without writing vectors", async () => {
  for (const kind of ["empty", "disabled"] as const) {
    const h = harness(undefined, kind !== "disabled");
    await h.receive(h.message(kind === "empty" ? { content: " \n " } : {}));
    expect(h.saved).toHaveLength(0);
    expect(h.encoded).toHaveLength(0);
    expect(h.events.find((entry) => entry.kind === "command_result")).toMatchObject({ result: {
      outcome: "failed", code: kind === "empty" ? "invalid_memory_content" : "embedding_disabled",
    } });
  }
});

test("concurrent duplicate DM events perform one import", async () => {
  const pending = Promise.withResolvers<void>();
  const h = harness(async () => { await pending.promise; return 1; });
  const first = h.receive(h.message());
  await h.receive(h.message());
  pending.resolve();
  await first;
  expect(h.saved).toHaveLength(1);
  expect(h.encoded).toHaveLength(1);
  expect(h.replies).toHaveLength(1);
});

test("DM confirmation failures are audited without repeating the saved import", async () => {
  const h = harness();
  await expect(h.receive(h.message({ reply: async () => { throw new Error("delivery_timeout"); } })))
    .rejects.toThrow("delivery_timeout");
  expect(h.saved).toHaveLength(1);
  expect(h.events.at(-1)).toEqual({ kind: "command_reply", interactionId: "dm:666000000000000001", status: "unknown" });
});
