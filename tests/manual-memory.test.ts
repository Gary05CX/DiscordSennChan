import { expect, test } from "bun:test";
import { ChannelType, InteractionContextType, MessageFlags, PermissionFlagsBits, PermissionsBitField,
  type ChatInputCommandInteraction } from "discord.js";
import { commands, createCommandHandler } from "../src/discord/commands.ts";
import { createMemoryHandler, splitMemory } from "../src/discord/memory-command.ts";
import { ModelError, type Embedder } from "../src/ai/model.ts";
import type { PostgresStore } from "../src/db/store.ts";
import { JournalError } from "../src/logging/journal.ts";
import type { JournalEntry } from "../src/types.ts";
import { initialScope, userId } from "./fixtures.ts";

function interaction(content = "集合地點是車站東門。") {
  return {
    id: "666000000000000001", commandName: "remember", guildId: initialScope.guildId, channelId: initialScope.channelId,
    createdAt: new Date(initialScope.observedAt), user: { id: userId, displayName: "維護者" }, member: { nick: "管理員" },
    channel: { type: ChannelType.GuildText, id: initialScope.channelId, guildId: initialScope.guildId, nsfw: false },
    inGuild: () => true,
    memberPermissions: new PermissionsBitField(),
    appPermissions: new PermissionsBitField(PermissionFlagsBits.ViewChannel),
    options: { getString: () => content },
    deferred: false,
    async deferReply(options: { flags?: MessageFlags }) {
      expect(options.flags).toBe(this.guildId ? MessageFlags.Ephemeral : undefined);
      this.deferred = true;
    },
    replies: [] as string[],
    async reply(options: { content: string; flags?: MessageFlags }) {
      expect(options.flags).toBe(this.guildId ? MessageFlags.Ephemeral : undefined);
      this.replies.push(options.content);
    },
    async editReply(content: string) { this.replies.push(content); },
  };
}

function harness(remember?: PostgresStore["remember"], enabled = true) {
  const events: JournalEntry[] = [];
  const encoded: string[][] = [];
  const saved: Parameters<PostgresStore["remember"]>[] = [];
  const allowedUsers = new Set([userId]);
  const journal = {
    append: async (entry: JournalEntry) => { events.push(entry); },
    commit: async (entry: JournalEntry) => {
      expect(events[0].kind).toBe("command_received");
      events.push(entry);
    },
  };
  const embedder: Embedder = { key: "fixture", encode: async (texts) => {
    encoded.push(texts);
    return texts.map(() => [1, 0]);
  } };
  const memory = createMemoryHandler({ memoryScope: async () => initialScope,
    remember: async (...args) => {
      saved.push(args);
      return remember ? remember(...args) : args[3].length;
    },
  }, journal, allowedUsers, enabled ? embedder : undefined);
  const unexpected = async () => { throw new Error("unexpected command"); };
  const handler = createCommandHandler(journal, unexpected, unexpected, memory);
  const call = (input: unknown = interaction()) => handler(input as ChatInputCommandInteraction);
  return { call, events, encoded, saved, embedder, allowedUsers };
}

test("remember supports guild and bot DMs without a Discord member-permission requirement", () => {
  const definition = commands.find((command) => command.name === "remember")!.toJSON();
  expect(definition.default_member_permissions).toBeNull();
  expect(definition.contexts).toEqual([InteractionContextType.Guild, InteractionContextType.BotDM]);
  expect(commands.find((command) => command.name === "install")!.toJSON().contexts).toEqual([InteractionContextType.Guild]);
  expect(definition.options).toMatchObject([{ name: "content", required: true, min_length: 1, max_length: 6000 }]);
});

test("manual knowledge is split with overlap without breaking Unicode characters", () => {
  const chunks = splitMemory("😀".repeat(1500));
  expect(chunks.map((text) => Array.from(text).length)).toEqual([700, 700, 300]);
  expect(chunks.join("")).not.toContain("�");
  expect(chunks[0] + Array.from(chunks[1]).slice(100).join("") + Array.from(chunks[2]).slice(100).join(""))
    .toBe("😀".repeat(1500));
  expect(splitMemory("   ")).toEqual([]);
});

test("remember embeds and saves the full text in chunks and privately reports success", async () => {
  const h = harness();
  const input = interaction("參考資料".repeat(300));
  await h.call(input);
  expect(h.saved).toHaveLength(1);
  expect(h.saved[0][0]).toEqual(initialScope);
  expect(h.saved[0][1]).toEqual({ interactionId: input.id, actorId: userId, userNickname: "管理員" });
  expect(h.saved[0][3].map(({ text }) => text)).toEqual(splitMemory(input.options.getString()));
  expect(h.encoded).toHaveLength(1);
  expect(input.replies).toEqual(["已寫入 2 段參考資料。本頻道之後的回答可檢索這些資料。"]);
  expect(h.events[0]).toMatchObject({ kind: "command_received", invocation: { inputText: input.options.getString() } });
  expect(h.events).toContainEqual({ kind: "command_audit", interactionId: input.id,
    event: { stage: "memory_write", outcome: "received", data: { chunkCount: 2, modelKey: "fixture" } } });
  expect(h.events.at(-1)).toEqual({ kind: "command_reply", interactionId: input.id, status: "sent" });
});

test("only allowlisted user IDs may write, including when an unlisted user is a Discord admin", async () => {
  const h = harness();
  h.allowedUsers.clear();
  const input = interaction();
  input.memberPermissions = new PermissionsBitField(PermissionFlagsBits.Administrator);
  await h.call(input);
  expect(h.encoded).toHaveLength(0);
  expect(h.saved).toHaveLength(0);
  expect(h.events.find((e) => e.kind === "command_result"))
    .toMatchObject({ result: { outcome: "denied", code: "memory_user_not_allowed" } });
});

test("supported channels, content limits and disabled embeddings prevent invalid writes", async () => {
  for (const mode of ["channel", "bot", "empty", "long", "disabled"] as const) {
    const h = harness(undefined, mode !== "disabled");
    const input = interaction(mode === "empty" ? " \n " : mode === "long" ? "字".repeat(6001) : "參考資料");
    if (mode === "bot") input.appPermissions = new PermissionsBitField();
    if (mode === "channel") input.inGuild = () => false;
    await h.call(input);
    expect(h.encoded).toHaveLength(0);
    expect(h.saved).toHaveLength(0);
    expect(h.events.find((e) => e.kind === "command_result")).toMatchObject({ result: {
      outcome: ["channel", "bot"].includes(mode) ? "denied" : "failed",
    } });
  }
});

test("an allowlisted user can submit a DM slash command with no guild permissions or cached channel", async () => {
  const h = harness();
  const input = { ...interaction(), guildId: null, member: null, channel: null,
    context: InteractionContextType.BotDM, inGuild: () => false };
  await h.call(input);
  expect(h.saved).toHaveLength(1);
  expect(h.saved[0][0]).toBeNull();
  expect(input.replies).toEqual(["已寫入 1 段共用參考資料，可供這隻 Bot 在各頻道回答時檢索。"]);
  expect(h.events[0]).toMatchObject({ kind: "command_received", invocation: { guildId: null } });

  h.allowedUsers.clear();
  await h.call({ ...input, deferred: false });
  expect(h.saved).toHaveLength(1);
  expect(input.replies.at(-1)).toBe("你沒有寫入參考資料的權限。");
});

test("embedding failures, storage failures and scope changes never report a successful write", async () => {
  for (const mode of ["embedding", "storage", "scope"] as const) {
    const h = harness(async () => {
      if (mode === "storage") throw new Error("database unavailable");
      return undefined;
    });
    if (mode === "embedding") h.embedder.encode = async () => { throw new ModelError("embedding"); };
    const input = interaction();
    await h.call(input);
    expect(h.events.find((e) => e.kind === "command_result")).toMatchObject({ result: {
      outcome: "failed", code: mode === "scope" ? "memory_scope_changed" : "memory_write_failed",
    } });
    expect(input.replies[0]).not.toContain("已寫入");
    if (mode === "embedding") expect(h.saved).toHaveLength(0);
  }
});

test("a failed durable audit stops an import before the embedding request", async () => {
  let requests = 0;
  const memory = createMemoryHandler({ memoryScope: async () => initialScope, remember: async () => 1 }, {
    commit: async () => { throw new JournalError("journal_write_failed"); },
  }, new Set([userId]), { key: "fixture", encode: async () => { requests++; return [[1, 0]]; } });
  await expect(memory(interaction() as unknown as ChatInputCommandInteraction)).rejects.toThrow("journal_write_failed");
  expect(requests).toBe(0);
});
