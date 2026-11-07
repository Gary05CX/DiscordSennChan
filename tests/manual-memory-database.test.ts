import { expect, spyOn, test } from "bun:test";
import { ChannelType, PermissionFlagsBits, PermissionsBitField, type ChatInputCommandInteraction } from "discord.js";
import postgres from "postgres";
import { Conversation, loadPrompts } from "../src/ai/conversation.ts";
import { createEmbedder, type LanguageModel, type RecordAudit } from "../src/ai/model.ts";
import { migrate } from "../src/db/migrate.ts";
import { PostgresStore } from "../src/db/store.ts";
import { createCommandHandler } from "../src/discord/commands.ts";
import { ConversationContext } from "../src/discord/context.ts";
import { createMemoryHandler } from "../src/discord/memory-command.ts";
import { createMemoryDmHandler } from "../src/discord/memory-dm.ts";
import type { Message } from "discord.js";
import type { JournalEntry } from "../src/types.ts";
import { botId, initialScope, message, turn, userId } from "./fixtures.ts";

const testUrl = process.env.TEST_DATABASE_URL;

test.skipIf(!testUrl)("manual imports are audited, atomic, scoped and available to the one-shot LLM retrieval", async () => {
  const admin = postgres(testUrl!, { max: 1, onnotice: () => {} });
  const schema = "manual_" + crypto.randomUUID().replaceAll("-", "");
  const url = new URL(testUrl!);
  url.searchParams.set("search_path", `${schema},public`);
  const store = new PostgresStore(url.href);
  const persist = (entry: JournalEntry) => store.apply(crypto.randomUUID(), entry);
  const journal = { append: persist, commit: persist };
  const content = "集合地點是車站東門。";
  const importId = "666000000000000001";
  const embedder = createEmbedder({ baseUrl: "http://provider.test/v1", model: "fixture" });
  const fetcher = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (_: unknown, init?: RequestInit) => {
    const payload = JSON.parse(String(init!.body));
    return Response.json({ model: "fixture", data: payload.input.map((_: string, index: number) =>
      ({ index, embedding: [1, 0] })), usage: { prompt_tokens: 10, total_tokens: 10 } });
  }, { preconnect: globalThis.fetch.preconnect }));
  try {
    await admin`CREATE SCHEMA ${admin(schema)}`;
    await migrate(url.href);
    const source = (interactionId: string) => ({ interactionId, actorId: userId, userNickname: "管理員" });
    const received = (interactionId: string): JournalEntry => ({ kind: "command_received", invocation: {
      ...source(interactionId), guildId: initialScope.guildId, channelId: initialScope.channelId,
      commandName: "remember", occurredAt: initialScope.observedAt, inputText: content,
    } });
    const interaction = {
      id: importId, commandName: "remember", guildId: initialScope.guildId, channelId: initialScope.channelId,
      user: { id: userId, displayName: "管理員" }, member: null, createdAt: new Date(initialScope.observedAt),
      channel: { type: ChannelType.GuildText, id: initialScope.channelId, guildId: initialScope.guildId, nsfw: false },
      memberPermissions: new PermissionsBitField(),
      appPermissions: new PermissionsBitField(PermissionFlagsBits.ViewChannel), inGuild: () => true,
      options: { getString: () => content }, deferred: false,
      async deferReply(this: { deferred: boolean }) { this.deferred = true; }, editReply: async () => {},
    } as unknown as ChatInputCommandInteraction;
    const unexpected = async () => { throw new Error("unexpected command"); };
    await createCommandHandler(journal, unexpected, unexpected,
      createMemoryHandler(store, journal, new Set([userId]), embedder))(interaction);
    expect(await store.sql`SELECT id FROM messages`).toHaveLength(0);
    expect(await store.sql`SELECT id FROM turns`).toHaveLength(0);
    expect(await store.installed()).toEqual(new Set());
    const [command] = await store.sql`SELECT input_text, outcome, result_code, reply_status FROM command_log
      WHERE interaction_id = ${importId}`;
    expect(command).toEqual({ input_text: content, outcome: "succeeded", result_code: "memory_stored", reply_status: "sent" });
    expect([...await store.sql`SELECT f.vector_values::text AS values FROM audit_events e
      JOIN audit_event_fields f ON f.event_id = e.id AND f.value_type = 'embedding'
      WHERE e.command_interaction_id = ${importId}`]).toEqual([{ values: "{1,0}" }]);

    const current = turn();
    await persist({ kind: "incoming", channel: initialScope, messageId: current.id, message: current.message, trigger: "mention" });
    await store.next();
    const audit: RecordAudit = (event) =>
      persist({ kind: "audit", turnId: current.id, event });
    const recent = message("555000000000000001", "之前集合地點是什麼？");
    const ctx = new ConversationContext(store, { botId, history: async () => [recent] }, embedder, undefined);
    const input = await ctx.build(current, audit);
    expect(input.knowledge).toBeUndefined();
    expect(input.history.map(({ id }) => id)).toEqual([recent.id]);
    let answerInput: unknown;
    const llm: LanguageModel = { async json(stage, prompts, schema) {
      if (stage === "draft") return schema.parse({ memory_query: "集合地點" });
      answerInput = JSON.parse(prompts[1].content);
      return schema.parse({ final_text: "在車站東門集合。" });
    } };
    expect(await new Conversation(llm, await loadPrompts(), undefined, ctx.searchMemory.bind(ctx))
      .run(current, input, audit, async () => {})).toEqual({ outcome: "answered", reply: "在車站東門集合。" });
    expect(answerInput).toMatchObject({ history: input.history, knowledge: [{ text: content }] });
    const scope = await store.memoryScope(initialScope);
    const search = (key = embedder.key, vector = [1, 0]) => store.search(current, key, vector, "1", []);
    expect((await search())[0]).toMatchObject({ text: content, knowledge: true });
    expect(await search("different-model")).toEqual([]);
    expect(await search(embedder.key, [1, 0, 0])).toEqual([]);
    expect(await search(embedder.key, [0, 1])).toEqual([]);
    expect(await store.search({ ...current, scope: { ...scope, channelId: "333000000000000099" } },
      embedder.key, [1, 0], "1", [])).toEqual([]);
    // Duplicate deliveries never append extra chunks or replace already accepted content.
    expect(await store.remember(scope, source(importId), embedder.key, [{ text: "不得覆寫", vector: [1, 0] }])).toBe(1);
    expect((await search())[0].text).toBe(content);

    const failedId = "666000000000000002";
    await persist(received(failedId));
    await expect(store.remember(scope, source(failedId), embedder.key,
      [{ text: "不可部分保存", vector: [1, 0] }, { text: "無效向量", vector: [] }])).rejects.toThrow();
    expect(await store.sql`SELECT * FROM manual_memories WHERE interaction_id = ${failedId}`).toHaveLength(0);
    const recoveredId = "666000000000000003";
    await persist(received(recoveredId));
    await store.remember(scope, source(recoveredId), embedder.key, [{ text: content, vector: [1, 0] }]);
    await store.recoverCommands();
    const [recovered] = await store.sql`SELECT outcome, result_code FROM command_log WHERE interaction_id = ${recoveredId}`;
    expect(recovered).toEqual({ outcome: "succeeded", result_code: "memory_stored_recovered" });

    const changedId = "666000000000000004";
    await persist(received(changedId));
    const updated = { ...initialScope, adult: true, observedAt: new Date(Date.now() + 1000).toISOString() };
    await persist({ kind: "channel", channel: updated });
    expect(await store.remember(scope, source(changedId), embedder.key, [{ text: content, vector: [1, 0] }])).toBeUndefined();
    const newScope = await store.memoryScope(updated);
    expect(await store.search({ ...current, scope: newScope }, embedder.key, [1, 0], "1", [])).toEqual([]);
    await store.sql`DELETE FROM command_log WHERE interaction_id IN (${importId}, ${recoveredId})`;
    expect(await store.sql`SELECT * FROM manual_memories`).toHaveLength(0);
    expect(await store.sql`SELECT * FROM audit_events WHERE command_interaction_id = ${importId}`).toHaveLength(0);
  } finally {
    fetcher.mockRestore();
    await store.close();
    await admin`DROP SCHEMA IF EXISTS ${admin(schema)} CASCADE`;
    await admin.end();
  }
});

test.skipIf(!testUrl)("DM imports become bot-wide knowledge while existing channel imports remain scoped", async () => {
  const admin = postgres(testUrl!, { max: 1, onnotice: () => {} });
  const schema = "dm_" + crypto.randomUUID().replaceAll("-", "");
  const url = new URL(testUrl!);
  url.searchParams.set("search_path", `${schema},public`);
  const store = new PostgresStore(url.href);
  const persist = (entry: JournalEntry) => store.apply(crypto.randomUUID(), entry);
  try {
    await admin`CREATE SCHEMA ${admin(schema)}`;
    await migrate(url.href);
    const embedder = { key: "fixture", encode: async (texts: string[]) => texts.map(() => [1, 0]) };
    const allowedUsers = new Set([userId]);
    const content = "營業時間是早上九時至下午六時。";
    const receive = createMemoryDmHandler(store, { append: persist, commit: persist }, allowedUsers, embedder);
    const incoming = { id: "666000000000000010", channelId: "777000000000000001", channel: { type: ChannelType.DM },
      content, author: { id: userId, bot: false, displayName: "資料維護者" }, createdAt: new Date(initialScope.observedAt),
      webhookId: null, reply: async () => {} } as unknown as Message;
    await receive(incoming);
    const [row] = await store.sql`SELECT channel_id, epoch, content FROM manual_memories`;
    expect(row).toEqual({ channel_id: null, epoch: null, content });
    expect(await store.sql`SELECT id FROM channels`).toHaveLength(0);
    expect(await store.sql`SELECT id FROM messages`).toHaveLength(0);
    expect(await store.sql`SELECT id FROM turns`).toHaveLength(0);
    const ctx = new ConversationContext(store, { botId, history: async () => [] }, embedder, undefined);
    const current = turn();
    const input = { self: { id: botId }, current: { id: current.id, referenceId: null, author: "使用者", authorId: userId,
      isBot: false, role: "user" as const, text: "營業時間？" }, history: [] };
    let provided: unknown;
    const llm: LanguageModel = { async json(stage, prompts, schema) {
      if (stage === "draft") return schema.parse({ memory_query: "營業時間" });
      provided = JSON.parse(prompts[1].content);
      return schema.parse({ final_text: "早上九時至下午六時。" });
    } };
    await new Conversation(llm, await loadPrompts(), undefined, ctx.searchMemory.bind(ctx))
      .run(current, input, async () => {}, async () => {});
    expect(provided).toMatchObject({ knowledge: [{ text: content }] });
    const elsewhere = { ...current, scope: { ...initialScope, channelId: "333000000000000099",
      guildId: "333000000000000098", epoch: 99 } };
    expect((await store.search(elsewhere, "fixture", [1, 0], "1", []))[0]).toMatchObject({ text: content, knowledge: true });
    expect(await store.search(current, "another-model", [1, 0], "1", [])).toEqual([]);
    expect(await store.search(current, "fixture", [0, 1], "1", [])).toEqual([]);
    await receive(incoming);
    expect(await store.sql`SELECT content FROM manual_memories`).toHaveLength(1);
    allowedUsers.clear();
    await receive({ ...incoming, id: "666000000000000011" } as Message);
    expect(await store.sql`SELECT interaction_id FROM command_log`).toHaveLength(1);
    const [command] = await store.sql`SELECT guild_id, input_text, outcome, reply_status FROM command_log`;
    expect(command).toEqual({ guild_id: null, input_text: content, outcome: "succeeded", reply_status: "sent" });
    await store.sql`DELETE FROM command_log`;
    expect(await store.sql`SELECT * FROM manual_memories`).toHaveLength(0);
  } finally {
    await store.close();
    await admin`DROP SCHEMA IF EXISTS ${admin(schema)} CASCADE`;
    await admin.end();
  }
});
