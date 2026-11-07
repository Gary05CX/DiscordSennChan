import { expect, test } from "bun:test";
import postgres from "postgres";
import { migrate } from "../src/db/migrate.ts";
import { PostgresStore } from "../src/db/store.ts";
import { ConversationContext, contextMessage } from "../src/discord/context.ts";
import type { Audit, JournalEntry } from "../src/types.ts";
import { botId, initialScope, message, turn } from "./fixtures.ts";

const testUrl = process.env.TEST_DATABASE_URL;

test.skipIf(!testUrl)("pgvector filters weak matches, preserves scope, and captures only accepted memory", async () => {
  const admin = postgres(testUrl!, { max: 1, onnotice: () => {} });
  const schema = "memory_" + crypto.randomUUID().replaceAll("-", "");
  const url = new URL(testUrl!);
  url.searchParams.set("search_path", `${schema},public`);
  const store = new PostgresStore(url.href);
  const apply = (entry: JournalEntry) => store.apply(crypto.randomUUID(), entry);
  try {
    await admin`CREATE SCHEMA ${admin(schema)}`;
    await migrate(url.href);
    const current = turn();
    await apply({ kind: "incoming", channel: initialScope, messageId: current.id,
      message: current.message, trigger: "mention" });
    await store.next();
    const strong = Array.from({ length: 6 }, (_, i) => message(`40000000000000000${i + 1}`, `集合地點紀錄 ${i + 1}`));
    const weak = message("410000000000000001", "無關話題");
    const otherModel = message("410000000000000002", "另一個模型");
    const otherDimension = message("410000000000000003", "另一個維度");
    const recent = message("500000000000000001", "近期對話");
    const otherEpoch = message("410000000000000004", "另一個年齡限制範圍");
    const otherChannel = message("410000000000000005", "另一個頻道");
    await store.saveContext(current, [...strong, weak, otherModel, otherDimension, recent]);
    await store.saveContext({ ...current, scope: { ...initialScope, epoch: 1 } }, [otherEpoch]);
    const elsewhere = { ...initialScope, channelId: "333000000000000003" };
    await apply({ kind: "channel", channel: elsewhere });
    await store.saveContext({ ...current, scope: elsewhere }, [otherChannel]);
    await store.saveVectors("fixture", [
      ...[...strong, recent, current.message, otherEpoch, otherChannel].map(({ id }) => ({ id, vector: [1, 0] })),
      { id: weak.id, vector: [0, 1] }, { id: otherDimension.id, vector: [1, 0, 0] },
    ]);
    await store.saveVectors("different", [{ id: otherModel.id, vector: [1, 0] }]);
    const search = (excluded: string[] = [], minSimilarity = 0.7) =>
      store.search(current, "fixture", [1, 0], recent.id, excluded, minSimilarity);
    expect((await search()).map(({ id }) => id)).toEqual(strong.slice(1).reverse().map(({ id }) => id));
    expect((await search([strong[5].id])).map(({ id }) => id)).toEqual(strong.slice(0, 5).reverse().map(({ id }) => id));
    expect(await search(strong.map(({ id }) => id))).toEqual([]);
    expect((await search(strong.map(({ id }) => id), 0)).map(({ id }) => id)).toEqual([weak.id]);

    const input = { self: { id: botId }, current: contextMessage(current.message, botId, true),
      history: [contextMessage(recent, botId)] };
    const events: Audit[] = [];
    const ctx = new ConversationContext(store, { botId, history: async () => [] },
      { key: "fixture", encode: async () => [[1, 0]] }, undefined);
    const recalled = await ctx.searchMemory(current, input, "集合地點", async (event) => {
      events.push(event);
      await apply({ kind: "audit", turnId: current.id, event });
    }, async () => {});
    expect(recalled!.history.map(({ id }) => id)).toEqual([...strong.slice(1).map(({ id }) => id), recent.id]);
    await apply({ kind: "finish", turnId: current.id, outcome: "answered", reply: "正常回答" });
    const [log] = await store.sql`SELECT context_message_ids, tool_names, tool_outcomes
      FROM turn_log WHERE message_id = ${current.id}`;
    expect(log.context_message_ids).toEqual(recalled!.history.map(({ id }) => id));
    expect(log.tool_names).toContain("memory");
    expect(log.tool_outcomes).toContain("received");
    expect([...await store.sql`SELECT f.text_value FROM audit_events e
      JOIN audit_event_fields f ON f.event_id = e.id AND f.path = ARRAY['query']
      WHERE e.turn_id = ${current.id} AND e.stage = 'memory' AND e.outcome = 'started'`])
      .toEqual([{ text_value: "集合地點" }]);
    expect(events.filter(({ stage }) => stage === "memory").map(({ outcome }) => outcome))
      .toEqual(["started", "received"]);
  } finally {
    await store.close();
    await admin`DROP SCHEMA IF EXISTS ${admin(schema)} CASCADE`;
    await admin.end();
  }
});
