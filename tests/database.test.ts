import { expect, spyOn, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import { z } from "zod";
import { Conversation, loadPrompts } from "../src/ai/conversation.ts";
import { createLanguageModel, type LanguageModel, type Prompt, type RecordAudit } from "../src/ai/model.ts";
import { migrate } from "../src/db/migrate.ts";
import { PostgresStore } from "../src/db/store.ts";
import { Journal } from "../src/logging/journal.ts";
import { ConversationContext } from "../src/discord/context.ts";
import { ChatWorker } from "../src/discord/worker.ts";
import { temporaryError, thinkingText, type ChannelObservation, type JournalEntry } from "../src/types.ts";
import { botId, initialScope, message, turn, userId } from "./fixtures.ts";

const testUrl = process.env.TEST_DATABASE_URL;

test.skipIf(!testUrl)("model retries retain every raw response and aggregate both attempts into turn_log and usage", async () => {
  const admin = postgres(testUrl!, { max: 1, onnotice: () => {} });
  const schema = "retry_" + crypto.randomUUID().replaceAll("-", "");
  const url = new URL(testUrl!);
  url.searchParams.set("search_path", `${schema},public`);
  const store = new PostgresStore(url.href);
  const apply = (entry: JournalEntry) => store.apply(crypto.randomUUID(), entry);
  const responses = [
    { model: "fixture", choices: [{ finish_reason: "length", message: { content: null, reasoning_content: "first reasoning" } }],
      usage: { prompt_tokens: 100, completion_tokens: 512, completion_tokens_details: { reasoning_tokens: 512 } } },
    { model: "fixture", choices: [{ finish_reason: "stop", message: { content: '{"final_text":"完整答案"}', reasoning_content: "retry reasoning" } }],
      usage: { prompt_tokens: 100, completion_tokens: 30, completion_tokens_details: { reasoning_tokens: 0 } } },
  ];
  let request = 0;
  const fetcher = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () =>
    Response.json(responses[request++]), { preconnect: globalThis.fetch.preconnect }));
  try {
    await admin`CREATE SCHEMA ${admin(schema)}`;
    await migrate(url.href);
    const input = message("555000000000000002", "測試重試紀錄");
    await apply({ kind: "incoming", channel: initialScope, messageId: input.id, message: input, trigger: "mention" });
    expect((await store.next())?.state).toBe("processing");
    const result = await createLanguageModel({ baseUrl: "http://provider.test/v1", model: "fixture", effort: "high" })
      .json("answer", [{ role: "user", content: input.text }], z.object({ final_text: z.string() }).strict(),
        (event) => apply({ kind: "audit", turnId: input.id, event }));
    await apply({ kind: "finish", turnId: input.id, outcome: "answered", reply: result.final_text });
    const [log] = await store.sql`SELECT llm_usage_reports, llm_input_tokens, llm_output_tokens,
      llm_reasoning_tokens, generation_reasoning, prepared_reply FROM turn_log WHERE message_id = ${input.id}`;
    expect(log).toMatchObject({ llm_usage_reports: "2", llm_input_tokens: "200", llm_output_tokens: "542",
      llm_reasoning_tokens: "512", generation_reasoning: ["first reasoning", "retry reasoning"], prepared_reply: "完整答案" });
    expect(await store.usageTotals("fixture")).toEqual({ matched: 2, uncached: 200, cached: 0, output: 542 });
    const outcomes = await store.sql`SELECT outcome FROM audit_events
      WHERE turn_id = ${input.id} AND stage = 'answer' ORDER BY sequence`;
    expect(outcomes.map((e) => e.outcome)).toEqual(["started", "received", "invalid", "retry", "started", "received"]);
    expect([...await store.sql`SELECT f.text_value FROM audit_event_fields f JOIN audit_events e ON e.id = f.event_id
      WHERE e.turn_id = ${input.id} AND e.outcome = 'received' AND f.path = ARRAY['choices','0','message','content']
      ORDER BY e.sequence`]).toEqual([{ text_value: null }, { text_value: "{\"final_text\":\"完整答案\"}" }]);
  } finally {
    fetcher.mockRestore();
    await store.close();
    await admin`DROP SCHEMA IF EXISTS ${admin(schema)} CASCADE`;
    await admin.end();
  }
});

test.skipIf(!testUrl)("PostgreSQL migrations, scoped memory, recovery and journal replay", async () => {
  const admin = postgres(testUrl!, { max: 1, onnotice: () => {} });
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  const url = new URL(testUrl!);
  url.searchParams.set("search_path", `${schema},public`);
  const store = new PostgresStore(url.href);
  const spool = await mkdtemp(join(tmpdir(), "fatfish-journal-"));
  try {
    await admin`CREATE SCHEMA ${admin(schema)}`;
    await store.sql`CREATE TABLE bot_migrations (version integer PRIMARY KEY)`;
    await store.sql.unsafe(await Bun.file(new URL("../src/db/migrations/001-initial.sql", import.meta.url)).text()).simple();
    await store.sql`INSERT INTO bot_migrations VALUES (1)`;
    const legacyChannelId = "333000000000000010";
    await store.sql`INSERT INTO channels (id, guild_id, adult, observed_at, installed_at, installed_by)
      VALUES (${legacyChannelId}, ${initialScope.guildId}, false, ${initialScope.observedAt},
        ${initialScope.observedAt}, ${userId})`;
    const legacy = {
      ...message("777000000000000001", "舊版收到的訊息"), ocr: "舊 OCR",
      attachments: [
        { id: "1", filename: "picture.png", url: "https://example.com/picture.png",
          contentType: "image/png", bytes: 123, width: 10, height: 20 },
        { id: "2", filename: "notes.txt", url: "https://example.com/notes.txt",
          contentType: null, bytes: 17, width: null, height: null },
      ],
    };
    const legacyResponse = {
      ...message("777000000000000002", "固定拒絕文案"), role: "assistant", authorId: botId,
    };
    for (const snapshot of [legacy, legacyResponse]) {
      await store.sql`INSERT INTO messages (id, channel_id, epoch, author_id, snapshot)
        VALUES (${snapshot.id}, ${legacyChannelId}, 0, ${snapshot.authorId}, ${JSON.stringify(snapshot)}::text::jsonb)`;
    }
    await store.sql`INSERT INTO turns (id, channel_id, epoch, adult, trigger, state, reply, response_id)
      VALUES (${legacy.id}, ${legacyChannelId}, 0, true, 'mention', 'sent', ${legacyResponse.text}, ${legacyResponse.id})`;
    const missingLegacyId = "777000000000000003";
    await store.sql`INSERT INTO turns (id, channel_id, epoch, adult, state)
      VALUES (${missingLegacyId}, ${legacyChannelId}, 0, false, 'skipped')`;
    for (const [stage, outcome, data] of [
      ["filter_input", "started", { messages: [{ role: "system", content: "舊提示" },
        { role: "user", content: JSON.stringify({ history: [
          { id: "111", author: "另一位成員", role: "user", text: "舊前文", imageText: "舊圖片內容" },
        ] }) }] }],
      ["filter_input", "received", { choices: [{ message: { reasoning_content: "舊推理" } }],
        metadata: { empty: [], nullable: null, approved: false }, usage: { prompt_tokens: 80, completion_tokens: 5 } }],
      ["filter_input", "reject", {}],
      ["turn", "refused", { reply: legacyResponse.text }],
      ["delivery", "sent", { responseId: legacyResponse.id }],
      ["embedding", "received", { data: [{ index: 0, embedding: [0.001, -0.123456789] }], usage: { prompt_tokens: 16 } }],
    ] as const) {
      await store.sql`INSERT INTO audit_events (id, turn_id, stage, outcome, data)
        VALUES (${crypto.randomUUID()}, ${legacy.id}, ${stage}, ${outcome}, ${store.sql.json(data)})`;
    }
    await expect(store.verify()).rejects.toThrow("Run the latest database migrations");
    await migrate(url.href);
    await migrate(url.href);
    await store.verify();
    expect(await store.sql`SELECT column_name FROM information_schema.columns
      WHERE table_schema = ${schema} AND data_type IN ('json', 'jsonb')`).toHaveLength(0);
    const [logTable] = await store.sql`SELECT table_type FROM information_schema.tables
      WHERE table_schema = ${schema} AND table_name = 'turn_log'`;
    expect(logTable.table_type).toBe("BASE TABLE");
    const [legacyCommand] = await store.sql`SELECT * FROM command_log WHERE interaction_id = ${`legacy:${legacyChannelId}`}`;
    expect(legacyCommand).toMatchObject({ guild_id: initialScope.guildId, channel_id: legacyChannelId,
      actor_id: userId, command_name: "install", occurred_at: new Date(initialScope.observedAt),
      outcome: "succeeded", setting_changed: true, installed_after: true,
      user_nickname: null, completed_at: null, reply_text: null, reply_status: null });
    expect(await store.recent(turn({ id: "777000000000000002", scope: {
      ...initialScope, channelId: legacyChannelId,
    } }))).toEqual([legacy]);
    const [legacyLog] = await store.sql`SELECT * FROM turn_log WHERE message_id = ${legacy.id}`;
    expect(legacyLog).toMatchObject({
      installed_at_receipt: true, input_text: legacy.text, user_nickname: legacy.author, trigger: "mention", state: "sent",
      processing_outcome: "refused", processing_reason: "minor_sexualization_or_exploitation",
      refusal_stage: "filter_input", delivery_outcome: "sent", delivered_reply: legacyResponse.text,
      reply_accepted: false, reply_reason: "minor_sexualization_or_exploitation", input_review_outcome: "reject",
      input_review_reason: null, context_message_ids: ["111"],
      context_text: "[111] 另一位成員 (user)\n舊前文\n[OCR] 舊圖片內容",
      llm_input_tokens: "80", llm_output_tokens: "5", llm_total_tokens: "85",
      llm_cached_input_tokens: null, llm_uncached_input_tokens: null, llm_reasoning_tokens: null,
      moderation_input_tokens: "80", embedding_input_tokens: "16", embedding_total_tokens: "16",
    });
    const [missingLegacy] = await store.sql`SELECT * FROM turn_log WHERE message_id = ${missingLegacyId}`;
    expect(missingLegacy).toMatchObject({ input_text: null, author_id: null, user_nickname: null, context_text: null,
      llm_input_tokens: null, input_review_outcome: null, tool_names: null });
    expect([...await store.sql`SELECT reasoning FROM audit_model_reasoning WHERE turn_id = ${legacy.id}`])
      .toEqual([{ reasoning: "舊推理" }]);
    expect([...await store.sql`SELECT path, value_type, boolean_value FROM audit_event_fields f
      JOIN audit_events e ON e.id = f.event_id WHERE e.turn_id = ${legacy.id} AND f.path[1] = 'metadata'
      ORDER BY path`]).toEqual([
      { path: ["metadata"], value_type: "object", boolean_value: null },
      { path: ["metadata", "approved"], value_type: "boolean", boolean_value: false },
      { path: ["metadata", "empty"], value_type: "array", boolean_value: null },
      { path: ["metadata", "nullable"], value_type: "null", boolean_value: null },
    ]);
    const [embedding] = await store.sql`SELECT vector_values::text AS values FROM audit_event_fields f
      JOIN audit_events e ON e.id = f.event_id WHERE e.turn_id = ${legacy.id} AND f.value_type = 'embedding'`;
    expect(embedding.values).toBe("{0.001,-0.123456789}");
    const usageModel = "DeepSeek-V4.1-Flash";
    expect(await store.usageTotals(usageModel)).toEqual({ matched: 0, uncached: 0, cached: 0, output: 0 });

    const channel: ChannelObservation = initialScope;
    const occurredAt = channel.observedAt;
    const installId = "333000000000000003";
    const uninstallId = "333000000000000005";
    expect(await store.changeInstallation(channel, "install", { id: installId, userId, occurredAt }))
      .toEqual({ changed: true, enabled: true });
    expect(await store.changeInstallation(channel, "install", { id: "333000000000000004", userId: botId, occurredAt }))
      .toEqual({ changed: false, enabled: true });
    expect(await store.installed()).toEqual(new Set([channel.channelId, legacyChannelId]));
    expect(await store.channelMatches(initialScope, occurredAt)).toBe(true);

    expect(await store.changeInstallation(channel, "uninstall", { id: uninstallId, userId, occurredAt }))
      .toEqual({ changed: true, enabled: false });
    expect(await store.changeInstallation(channel, "uninstall", { id: "333000000000000006", userId, occurredAt }))
      .toEqual({ changed: false, enabled: false });
    expect(await store.channelMatches(initialScope)).toBe(true);
    expect(await store.channelMatches(initialScope, occurredAt)).toBe(false);

    const reinstalledAt = "2026-11-04T00:00:01.000Z";
    await store.changeInstallation(channel, "install", { id: "333000000000000007", userId, occurredAt: reinstalledAt });
    expect(await store.changeInstallation(channel, "uninstall", { id: uninstallId, userId, occurredAt }))
      .toEqual({ changed: false, enabled: true });
    expect(await store.channelMatches(initialScope, occurredAt)).toBe(false);
    expect(await store.channelMatches(initialScope, reinstalledAt)).toBe(true);
    const events = await store.sql`SELECT interaction_id, guild_id, channel_id, actor_id, action, occurred_at, changed
      FROM channel_installation_events ORDER BY interaction_id`;
    expect(events.map(({ action, changed }) => [action, changed])).toEqual([
      ["install", true], ["install", false], ["uninstall", true], ["uninstall", false], ["install", true], ["install", true],
    ]);
    expect(events[2]).toMatchObject({ guild_id: channel.guildId, channel_id: channel.channelId, actor_id: userId,
      interaction_id: uninstallId, occurred_at: new Date(occurredAt) });
    expect(events.at(-1)).toMatchObject({ interaction_id: `legacy:${legacyChannelId}`, occurred_at: new Date(occurredAt) });

    const prior = message("555000000000000001", "同一頻道的舊前文");
    const current = turn();
    const other = { ...channel, channelId: "333000000000000009" };
    const apply = (entry: JournalEntry) => store.apply(crypto.randomUUID(), entry);
    await apply({ kind: "incoming", channel: other, messageId: "555000000000000000" });
    expect(await store.next()).toBeUndefined();
    expect(await store.sql`SELECT * FROM messages WHERE channel_id = ${other.channelId}`).toHaveLength(0);

    const entry = { kind: "incoming", channel, messageId: current.id, message: current.message,
      trigger: "mention", installedAtReceipt: true } as const;
    const receivedCommand = (interactionId: string, commandName = "usage", channelId = "777000000000000004"):
      JournalEntry => ({ kind: "command_received", invocation: {
        interactionId, commandName, guildId: channel.guildId, channelId, actorId: userId,
        userNickname: "伺服器暱稱", occurredAt,
      } });
    const usageId = "777000000000000005";
    const usageResult = { kind: "command_result", interactionId: usageId, completedAt: reinstalledAt,
      result: { outcome: "failed", code: "usage_unavailable", reply: "暫時無法查詢模型用量，請稍後再試。" },
    } as const;
    const offline = new Journal(spool, async () => { throw new Error("database offline"); });
    await offline.initialize();
    await offline.append(entry);
    await offline.append(receivedCommand(usageId));
    await offline.append(usageResult);
    await offline.append({ kind: "command_reply", interactionId: usageId, status: "sent" });
    await expect(offline.flush()).rejects.toThrow("database offline");
    const [saved] = (await readdir(spool)).sort();
    const body = await readFile(join(spool, saved));
    const journal = new Journal(spool, (id, event) => store.apply(id, event));
    await journal.initialize();
    await journal.flush();
    // Simulate death after the database commit, before removing the spool file.
    await writeFile(join(spool, saved), body);
    const restarted = new Journal(spool, (id, event) => store.apply(id, event));
    await restarted.initialize();
    await restarted.flush();
    await apply(entry); // Discord may replay the same event under a different journal ID.
    expect(await store.sql`SELECT id FROM audit_events WHERE turn_id = ${current.id}`).toHaveLength(1);
    await apply(receivedCommand(usageId));
    await apply({ ...usageResult, result: { outcome: "succeeded", code: "estimate_returned", reply: "較晚的重送" } });
    await apply({ kind: "command_reply", interactionId: usageId, status: "unknown" });
    const [usageCommand] = await store.sql`SELECT * FROM command_log WHERE interaction_id = ${usageId}`;
    expect(usageCommand).toMatchObject({ guild_id: channel.guildId, channel_id: "777000000000000004",
      actor_id: userId, user_nickname: "伺服器暱稱", command_name: "usage", occurred_at: new Date(occurredAt),
      completed_at: new Date(reinstalledAt), outcome: "failed", result_code: "usage_unavailable",
      reply_text: usageResult.result.reply, reply_status: "sent" });

    const interruptedId = "777000000000000006";
    const pendingReplyId = "777000000000000007";
    await apply(receivedCommand(interruptedId));
    await apply(receivedCommand(installId, "install", channel.channelId)); // Setting committed before a crash.
    await apply(receivedCommand(pendingReplyId));
    await apply({ ...usageResult, interactionId: pendingReplyId });
    await store.recoverCommands();
    const recoveredCommands = await store.sql`SELECT * FROM command_log
      WHERE interaction_id IN (${installId}, ${interruptedId}, ${pendingReplyId}) ORDER BY interaction_id`;
    expect([...recoveredCommands]).toMatchObject([
      { interaction_id: installId, outcome: "succeeded", setting_changed: true, installed_after: true, reply_status: null },
      { interaction_id: interruptedId, outcome: "interrupted", result_code: "process_restarted", completed_at: null },
      { interaction_id: pendingReplyId, outcome: "failed", result_code: "usage_unavailable", reply_status: "unknown" },
    ]);

    const claimed = await store.next();
    expect(claimed?.id).toBe(current.id);
    expect(claimed?.state).toBe("processing");
    expect(await store.next()).toBeUndefined();
    await store.saveContext(claimed!, [prior]);
    await store.saveContext({ ...claimed!, scope: { ...initialScope, ...other } }, [
      message("555000000000000003", "另一個頻道的內容"),
      message("444000000000000001", "另一個頻道的較舊內容"),
    ]);
    await store.saveOcr(prior.id, "OCR 前文");
    expect((await store.recent(claimed!)).map(({ id, ocr }) => [id, ocr])).toEqual([[prior.id, "OCR 前文"]]);
    await store.saveVectors("model", [
      { id: prior.id, vector: [1, 1] }, { id: "444000000000000001", vector: [1, 1] },
    ]);
    expect(await store.missingVectors("model", [prior.id, current.id])).toEqual([current.id]);
    expect((await store.search(claimed!, "model", [1, 1], current.id, [])).map(({ id }) => id))
      .toEqual([prior.id]);
    expect(await store.search(claimed!, "model", [1, 1, 1], current.id, [])).toEqual([]);

    const saveAudit = journal.commit({ kind: "audit", turnId: current.id,
      event: { stage: "answer", outcome: "received", data: { reasoning_content: "internal", source: "https://example.com" } } });
    await journal.written();
    await journal.flush();
    await saveAudit;

    await apply({ kind: "thinking", turnId: current.id, outcome: "started" });
    await apply({ kind: "thinking", turnId: current.id, outcome: "posted", messageId: "555000000000000004" });
    await store.recoverProcessing();
    const ready = await store.next();
    expect(ready?.state).toBe("ready");
    expect(ready?.reply).toBe(temporaryError);
    expect(ready?.thinkingId).toBe("555000000000000004");
    const first = await store.startSending(current.id);
    const sending = await store.next();
    expect(sending?.sendStartedAt).toBe(first.startedAt);
    expect(sending?.sendAttempts).toBe(1);
    const response = { ...message("555000000000000004", ready!.reply!),
      authorId: botId, role: "assistant" as const };
    await apply({ kind: "delivery", turnId: current.id, outcome: "sent", message: response });
    expect(await store.next()).toBeUndefined();
    const audit = await store.sql`SELECT stage, outcome FROM audit_events
      WHERE turn_id = ${current.id} ORDER BY sequence`;
    expect(audit.map(({ outcome }) => outcome)).toEqual([
      "mention", "started", "received", "started", "posted", "interrupted", "sent",
    ]);
    expect([...await store.sql`SELECT f.path, f.text_value FROM audit_event_fields f
      JOIN audit_events e ON e.id = f.event_id
      WHERE e.turn_id = ${current.id} AND e.stage = 'answer' AND f.value_type = 'string' ORDER BY f.path`])
      .toEqual([
        { path: ["reasoning_content"], text_value: "internal" },
        { path: ["source"], text_value: "https://example.com" },
      ]);
    const [recoveredLog] = await store.sql`SELECT * FROM turn_log WHERE message_id = ${current.id}`;
    expect(recoveredLog).toMatchObject({ installed_at_receipt: true, processing_outcome: "interrupted",
      processing_reason: "process_restarted", delivery_outcome: "sent" });

    const changed = { ...channel, adult: true, observedAt: "2026-11-04T00:00:05.000Z" };
    await apply({ kind: "channel", channel: changed });
    expect(await store.channelMatches(claimed!.scope)).toBe(false);
    const adultInput = { ...message("555000000000000005"), createdAt: changed.observedAt };
    await apply({ kind: "incoming", channel: changed, messageId: adultInput.id, message: adultInput, trigger: "reply" });
    const adult = await store.next();
    expect(adult?.scope.epoch).toBe(1);
    expect(adult?.scope.adult).toBe(true);
    expect(await store.recent(adult!)).toEqual([]);
    expect(await store.search(adult!, "model", [1, 1], adultInput.id, [])).toEqual([]);

    const newInput = message("555000000000000006", "上一個人說了什麼？");
    await apply({ kind: "incoming", channel: other, messageId: newInput.id, message: newInput, trigger: "mention" });
    const thinkingId = "555000000000000007";
    const cancelledThinkingId = "555000000000000009";
    const discarded: string[] = [];
    const evidence = [
      { title: "第一個來源", url: "https://example.com/one", snippet: "一" },
      { title: "第二個來源", url: "https://example.com/two", snippet: "二" },
    ];
    const discord = {
      botId,
      inspect: async () => other,
      history: async () => [],
      send: async (channelId: string, referenceId: string, text: string) => {
        expect(channelId).toBe(other.channelId);
        expect(referenceId).toBe(newInput.id);
        expect(text).toBe(thinkingText);
        return { ...message(thinkingId, text), authorId: botId, role: "assistant" as const };
      },
      edit: async (channelId: string, id: string, text: string) => {
        expect(channelId).toBe(other.channelId);
        expect(id).toBe(thinkingId);
        expect(text).toBe("上一位提到了另一個頻道的內容。");
        const [pending] = await store.sql`SELECT state FROM turn_log WHERE message_id = ${newInput.id}`;
        expect(pending.state).toBe("sending");
        return { ...message(id, text), authorId: botId, role: "assistant" as const };
      },
      findThinking: async () => undefined,
      discardThinking: async (_: string, id: string) => { discarded.push(id); return true; },
    };
    const fakeModel: LanguageModel = {
      async json<T>(stage: string, messages: Prompt, schema: z.ZodType<T>, audit: RecordAudit) {
        if (stage !== "search_gate") {
          expect(messages[1].content).toContain("另一個頻道的內容");
          expect(messages[1].content).not.toContain(prior.text);
        }
        const [pending] = await store.sql`SELECT thinking_id FROM turns WHERE id = ${newInput.id}`;
        expect(pending.thinking_id).toBe(thinkingId);
        expect(await store.sql`SELECT id FROM messages WHERE id = ${thinkingId}`).toHaveLength(0);
        await audit({ stage, outcome: "started", data: { messages } });
        const output = stage === "draft" ? { search_query: "臺灣高鐵時刻表" } :
          stage === "search_gate" ? { public: true } :
          { final_text: "上一位提到了另一個頻道的內容。[2]", source_indices: [2] };
        await audit({ stage, outcome: "received", data: { output, usage: {
          prompt_tokens: 40, prompt_tokens_details: { cached_tokens: 20 },
          completion_tokens: 5, completion_tokens_details: { reasoning_tokens: 2 },
        }, ...(stage === "answer" && { reasoning_content: "僅供稽核" }) } });
        return schema.parse(output);
      },
    };
    const worker = new ChatWorker(store, {
      async commit(event) {
        const committed = journal.commit(event);
        await journal.written();
        await journal.flush();
        await committed;
      },
    }, discord, new ConversationContext(store, discord, undefined, undefined),
    new Conversation(fakeModel, await loadPrompts(), async () => evidence));
    await worker.tick();
    await worker.tick();
    const [sent] = await store.sql`SELECT state, response_id FROM turns WHERE id = ${newInput.id}`;
    expect(sent).toEqual({ state: "sent", response_id: "555000000000000007" });
    const [raw] = await store.sql`SELECT reasoning FROM audit_model_reasoning
      WHERE turn_id = ${newInput.id} AND stage = 'answer'`;
    expect(raw.reasoning).toBe("僅供稽核");

    await store.changeInstallation(other, "install", { id: "333000000000000008", userId, occurredAt });
    const automatic = message("555000000000000008", "待發的自動回覆");
    await apply({ kind: "incoming", channel: other, messageId: automatic.id, message: automatic, trigger: "installed" });
    expect((await store.next())?.id).toBe(automatic.id);
    await apply({ kind: "thinking", turnId: automatic.id, outcome: "started" });
    await apply({ kind: "thinking", turnId: automatic.id, outcome: "posted", messageId: cancelledThinkingId });
    await apply({ kind: "finish", turnId: automatic.id, outcome: "answered", reply: "已準備" });
    await store.changeInstallation(other, "uninstall", {
      id: "333000000000000009", userId, occurredAt: reinstalledAt,
    });
    await worker.tick();
    const [cancelled] = await store.sql`SELECT state, response_id FROM turns WHERE id = ${automatic.id}`;
    expect(cancelled).toEqual({ state: "delivery_failed", response_id: null });
    expect(discarded).toEqual([cancelledThinkingId]);
    const [cancelledLog] = await store.sql`SELECT * FROM turn_log WHERE message_id = ${automatic.id}`;
    expect(cancelledLog).toMatchObject({ installed_at_receipt: true, processing_outcome: "answered",
      delivery_outcome: "delivery_failed", delivery_reason: "scope_or_nonce_changed_before_send" });

    expect([...await store.sql`SELECT source_index, title, url, snippet, model_reported_used
      FROM audit_search_sources WHERE turn_id = ${newInput.id} ORDER BY source_index`]).toEqual([
      { source_index: 1, title: "第一個來源", url: "https://example.com/one", snippet: "一", model_reported_used: false },
      { source_index: 2, title: "第二個來源", url: "https://example.com/two", snippet: "二", model_reported_used: true },
    ]);
    const [answerLog] = await store.sql`SELECT *, tool_arguments[1] IS NULL AS first_tool_argument_missing,
      tool_arguments[2] AS search_tool_argument FROM turn_log WHERE message_id = ${newInput.id}`;
    expect(answerLog).toMatchObject({
      guild_id: other.guildId, channel_id: other.channelId, author_id: userId, user_nickname: newInput.author,
      input_text: newInput.text,
      reply_accepted: true, reply_reason: "direct_mention",
      delivered_reply: "上一位提到了另一個頻道的內容。", generation_reasoning: ["僅供稽核"],
      context_message_ids: ["444000000000000001", "555000000000000003"],
      context_text: "[444000000000000001] 小明 (user)\n另一個頻道的較舊內容\n\n[555000000000000003] 小明 (user)\n另一個頻道的內容",
      llm_input_tokens: "120", llm_cached_input_tokens: "60", llm_uncached_input_tokens: "60",
      llm_output_tokens: "15", llm_reasoning_tokens: "6", llm_total_tokens: "135",
      generation_input_tokens: "80", generation_output_tokens: "10", search_gate_input_tokens: "40",
      search_source_urls: ["https://example.com/one", "https://example.com/two"],
      search_source_titles: ["第一個來源", "第二個來源"], search_source_snippets: ["一", "二"],
      model_reported_source_urls: ["https://example.com/two"],
      tool_names: ["discord_history", "web_search"], tool_outcomes: ["received", "received"],
      first_tool_argument_missing: true, search_tool_argument: "臺灣高鐵時刻表",
    });

    const skipped = { ...message("555000000000000010", "旁人對話"), createdAt: changed.observedAt };
    await apply({ kind: "incoming", channel: changed, messageId: skipped.id, message: skipped,
      trigger: "installed", installedAtReceipt: true });
    expect((await store.next())?.id).toBe(skipped.id);
    await apply({ kind: "audit", turnId: skipped.id, event: {
      stage: "decision", outcome: "skip", data: { reason: "訊息是在跟另一位成員說話" },
    } });
    await apply({ kind: "finish", turnId: skipped.id, outcome: "skipped" });
    const [skippedLog] = await store.sql`SELECT * FROM turn_log WHERE message_id = ${skipped.id}`;
    expect(skippedLog).toMatchObject({ installed_at_receipt: true, input_text: skipped.text,
      processing_outcome: "skipped", reply_accepted: false, reply_reason: "訊息是在跟另一位成員說話",
      delivery_outcome: null });

    const usage = { prompt_tokens: 1100, prompt_tokens_details: { cached_tokens: 1000 },
      completion_tokens: 25, completion_tokens_details: { reasoning_tokens: 10 } };
    const recordUsage = (turnId: string, stage: string, outcome: string, data: unknown) =>
      apply({ kind: "audit", turnId, event: { stage, outcome, data } });
    await recordUsage(adultInput.id, "filter_input", "received", { model: usageModel, usage });
    await recordUsage(automatic.id, "decide", "received", { model: usageModel.toLowerCase(),
      usage: { prompt_tokens: 500, completion_tokens: 50 } });
    await recordUsage(current.id, "answer", "received", { model: "other-model", usage });
    await recordUsage(current.id, "answer", "received", { model: usageModel,
      usage: { ...usage, prompt_tokens: 2 } });
    await recordUsage(current.id, "answer", "received", { model: usageModel,
      usage: { ...usage, completion_tokens: "unknown" } });
    await recordUsage(current.id, "answer", "received", { model: usageModel,
      usage: { ...usage, prompt_tokens_details: { cached_tokens: false } } });
    await recordUsage(current.id, "embedding", "received", { model: usageModel, usage });
    await recordUsage(current.id, "web_search", "received", { model: usageModel, usage });
    await recordUsage(current.id, "answer", "invalid", { model: usageModel, usage });
    expect(await store.usageTotals(usageModel)).toEqual({ matched: 2, uncached: 600, cached: 1000, output: 75 });
    await store.sql`DELETE FROM turns WHERE id = ${legacy.id}`;
    expect(await store.sql`SELECT message_id FROM turn_log WHERE message_id = ${legacy.id}`).toHaveLength(0);
  } finally {
    await store.close();
    await admin`DROP SCHEMA IF EXISTS ${admin(schema)} CASCADE`;
    await admin.end();
    await rm(spool, { recursive: true, force: true });
  }
}, 20_000);

test("delivery retries reuse the nonce and never resend after it expires", async () => {
  const entries: JournalEntry[] = [];
  const calls: string[] = [];
  const ready = turn({ state: "ready", reply: "正文" });
  const startedAt = new Date().toISOString();
  let pending = ready;
  const worker = new ChatWorker(
    {
      next: async () => pending,
      channelMatches: async () => true,
      startSending: async () => ({ attempts: pending.sendAttempts + 1, startedAt }),
    },
    { commit: async (entry) => { entries.push(entry); } },
    {
      inspect: async () => initialScope,
      send: async (_, id) => {
        calls.push(id);
        if (calls.length === 1) throw new Error("uncertain");
        return { ...message("555000000000000004", "正文"), role: "assistant" };
      },
      edit: async () => { throw new Error("no Thinking message to edit"); },
      findThinking: async () => undefined,
      discardThinking: async () => false,
    },
    { build: async () => { throw new Error("no generation during delivery"); } },
    { run: async () => { throw new Error("no generation during delivery"); } },
  );
  await worker.tick();
  expect(entries.at(-1)).toMatchObject({ kind: "audit", event: { outcome: "uncertain" } });
  pending = { ...ready, state: "sending", sendAttempts: 1, sendStartedAt: startedAt };
  await worker.tick();
  expect(entries.at(-1)).toMatchObject({ kind: "delivery", outcome: "sent" });
  expect(calls).toEqual([ready.id, ready.id]);
  pending = { ...pending, sendStartedAt: new Date(Date.now() - 61_000).toISOString() };
  await worker.tick();
  expect(entries.at(-1)).toMatchObject({ kind: "delivery", outcome: "delivery_unknown" });
  expect(calls).toHaveLength(2);
});

test("a recovered Thinking message is edited even after its create nonce expires", async () => {
  const entries: JournalEntry[] = [];
  const thinkingId = "555000000000000004";
  const startedAt = new Date(Date.now() - 61_000).toISOString();
  const ready = turn({ state: "ready", reply: "正文", thinkingStartedAt: startedAt });
  const worker = new ChatWorker(
    {
      next: async () => ready,
      channelMatches: async () => true,
      startSending: async () => ({ attempts: 1, startedAt: new Date().toISOString() }),
    },
    { commit: async (entry) => { entries.push(entry); } },
    {
      inspect: async () => initialScope,
      send: async () => { throw new Error("no new reply after recovering the message ID"); },
      edit: async (_, id, text) => {
        expect(id).toBe(thinkingId);
        expect(text).toBe(ready.reply!);
        return { ...message(id, text), role: "assistant" };
      },
      findThinking: async (_, id, time) => {
        expect(id).toBe(ready.id);
        expect(time).toBe(startedAt);
        return thinkingId;
      },
      discardThinking: async () => false,
    },
    { build: async () => { throw new Error("no generation during delivery"); } },
    { run: async () => { throw new Error("no generation during delivery"); } },
  );
  await worker.tick();
  expect(entries[0]).toEqual({ kind: "thinking", turnId: ready.id, outcome: "posted", messageId: thinkingId });
  expect(entries.at(-1)).toMatchObject({ kind: "delivery", outcome: "sent", message: { id: thinkingId, text: "正文" } });
});
