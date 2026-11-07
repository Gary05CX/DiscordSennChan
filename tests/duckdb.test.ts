import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { latestDuckMigration, openDuckDatabase } from "../src/db/duckdb.ts";
import { openStore } from "../src/db/open.ts";
import { Store } from "../src/db/store.ts";
import { Journal } from "../src/logging/journal.ts";
import type { JournalEntry } from "../src/types.ts";
import { botId, initialScope, message, userId } from "./fixtures.ts";

test("DuckDB persists Discord state, audit, delivery, and isolated vector memory without a server", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bot-duckdb-"));
  const path = join(directory, "bot.duckdb");
  const spool = join(directory, "spool");
  const observedAt = new Date(Date.now() - 2000).toISOString();
  const channel = { ...initialScope, observedAt };
  // IDs larger than IEEE-754's exact range must still order correctly.
  const prior = { ...message("18500000000000000000", "較早的前文"), createdAt: observedAt,
    attachments: [{ id: "1", filename: "notes.png", url: "https://example.test/notes.png",
      contentType: "image/png", bytes: 21, width: 3, height: 7 }] };
  const input = { ...message("18500000000000000001"), createdAt: observedAt };
  const interaction = { id: "installation", userId, occurredAt: observedAt };
  const knowledge = { interactionId: "dm:123", actorId: userId, userNickname: "管理員" };
  try {
    const db = await openDuckDatabase(path);
    const store = new Store(db, latestDuckMigration);
    const persist = (entry: JournalEntry) => store.apply(crypto.randomUUID(), entry);
    try {
      await db.migrate();
      await db.migrate();
      await store.verify();
      expect(await store.changeInstallation(channel, "install", interaction)).toEqual({ changed: true, enabled: true });
      expect(await store.changeInstallation(channel, "install", interaction)).toEqual({ changed: false, enabled: true });

      const journal = new Journal(spool, (id, entry) => store.apply(id, entry));
      await journal.initialize();
      await journal.append({ kind: "incoming", channel, messageId: prior.id, message: prior });
      await journal.append({ kind: "incoming", channel, messageId: input.id, message: input, trigger: "mention" });
      await journal.flush();
      const current = (await store.next())!;
      expect(current).toMatchObject({ id: input.id, state: "processing", scope: { epoch: 0, observedAt } });
      expect(await store.recent(current)).toEqual([prior]);
      expect(await store.channelMatches(current.scope, observedAt)).toBe(true);
      expect(await store.channelMatches(current.scope)).toBe(true);
      await store.saveOcr(prior.id, "辨識結果");
      expect((await store.recent(current))[0].ocr).toBe("辨識結果");

      expect(await store.missingVectors("model", [])).toEqual([]);
      expect(await store.missingVectors("model", [prior.id])).toEqual([prior.id]);
      await store.saveVectors("model", [{ id: prior.id, vector: [1, 0] }]);
      expect(await store.missingVectors("model", [prior.id])).toEqual([]);
      expect((await store.search(current, "model", [1, 0], input.id, [])).map(({ id }) => id)).toEqual([prior.id]);
      expect(await store.search(current, "model", [1, 0], input.id, [prior.id])).toEqual([]);
      expect(await store.search(current, "model", [1, 0, 0], input.id, [])).toEqual([]);

      await persist({ kind: "command_received", invocation: { ...knowledge, guildId: null, channelId: null,
        occurredAt: observedAt, commandName: "remember", inputText: "共用知識" } });
      await persist({ kind: "command_audit", interactionId: knowledge.interactionId, event: {
        stage: "embedding", outcome: "received", data: { data: [{ index: 0, embedding: [1, 0] }] },
      } });
      expect(await store.remember(null, knowledge, "model", [{ text: "共用知識", vector: [1, 0] }])).toBe(1);
      expect(await store.remember(null, knowledge, "model", [{ text: "不覆寫", vector: [1, 0] }])).toBe(1);
      await store.recoverCommands();
      const [command] = await db.query`SELECT outcome, result_code FROM command_log`;
      expect(command).toEqual({ outcome: "succeeded", result_code: "memory_stored_recovered" });
      expect(await db.query`SELECT vector_values FROM audit_event_fields WHERE value_type = 'embedding'`)
        .toEqual([{ vector_values: [1, 0] }]);

      for (const event of [
        { stage: "context", outcome: "assembled", data: { history: [{ ...prior, imageText: "辨識結果" }] } },
        { stage: "web_search", outcome: "received", data: {
          sources: [{ title: "來源", url: "https://example.test/source", snippet: "摘要" }],
        } },
        { stage: "answer_sources", outcome: "reported", data: { usedIndices: [1] } },
        { stage: "answer", outcome: "received", routeId: "backup", requestedModel: "fixture",
          data: { model: "upstream-alias", choices: [{ message: { reasoning_content: "稽核思考" } }],
            usage: { prompt_tokens: 100, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 30 } } } },
      ]) await persist({ kind: "audit", turnId: input.id, event });
      await persist({ kind: "thinking", turnId: input.id, outcome: "started" });
      await persist({ kind: "finish", turnId: input.id, outcome: "answered", reply: "完成" });
      expect(await store.startSending(input.id)).toMatchObject({ attempts: 1 });
      const response = { ...message("18500000000000000002", "完成"), role: "assistant" as const, authorId: botId };
      await persist({ kind: "delivery", turnId: input.id, outcome: "sent", message: response });
      expect(await store.usageTotals("fixture", "backup")).toEqual({ matched: 1, uncached: 70, cached: 30, output: 50 });
      expect(await store.usageTotals("fixture", "primary")).toEqual({ matched: 0, uncached: 0, cached: 0, output: 0 });
      const [log] = await db.query`SELECT state, generation_reasoning, search_source_urls, model_reported_source_urls,
        delivered_reply, context_message_ids FROM turn_log WHERE message_id = ${input.id}`;
      expect(log).toMatchObject({ state: "sent", generation_reasoning: ["稽核思考"], delivered_reply: "完成",
        search_source_urls: ["https://example.test/source"], model_reported_source_urls: ["https://example.test/source"],
        context_message_ids: [prior.id] });

      const peer = { ...message("18500000000000000003"), createdAt: observedAt, authorId: botId, isBot: true };
      await persist({ kind: "incoming", channel, messageId: peer.id, message: peer, trigger: "installed" });
      const peerTurn = (await store.next())!;
      const policy = { ids: [botId], maxTurnsPerHuman: 1, cooldownSeconds: 60, humanWindowSeconds: 600 };
      const claims = await Promise.all([store.claimPeerTurn(peerTurn, policy), store.claimPeerTurn(peerTurn, policy)]);
      expect(claims.map(({ allowed }) => allowed)).toEqual([true, false]);
      await store.recoverProcessing();
      expect(await store.next()).toBeUndefined();

      const changed = { ...channel, observedAt: new Date().toISOString(), adult: true };
      await persist({ kind: "channel", channel: changed });
      expect(await store.channelMatches(current.scope)).toBe(false);
      const newScope = await store.memoryScope(changed);
      expect(newScope.epoch).toBe(1);
      expect(await store.search({ ...current, scope: newScope }, "model", [1, 0], input.id, []))
        .toMatchObject([{ text: "共用知識", knowledge: true }]);
    } finally {
      await store.close();
    }
    const reopened = await openStore({ driver: "duckdb", path });
    try {
      expect(await reopened.installed()).toEqual(new Set([channel.channelId]));
      expect(await reopened.next()).toBeUndefined();
      expect((await reopened.usageTotals("fixture", "backup")).matched).toBe(1);
    } finally {
      await reopened.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 20_000);
