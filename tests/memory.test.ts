import { expect, test } from "bun:test";
import { z } from "zod";
import { Conversation, loadPrompts } from "../src/ai/conversation.ts";
import { ModelError, type LanguageModel, type Prompt } from "../src/ai/model.ts";
import { loadConfig } from "../src/config.ts";
import { ConversationContext, type ContextStore } from "../src/discord/context.ts";
import type { Audit, ChatMessage } from "../src/types.ts";
import { botId, initialScope, message, turn } from "./fixtures.ts";

const prompts = await loadPrompts();
const ignore = async () => {};
const query = "之前約定的集合地點";
const reply = "集合地點是車站東門。";
const recent = message("555000000000000001", "我們之前約好了集合地點。");
const older = message("444000000000000001", "集合地點是車站東門。");

function harness(matches: ChatMessage[] = []) {
  const events: Audit[] = [];
  const encoded: string[][] = [];
  const writes: { id: string; vector: number[] }[][] = [];
  const searches: Parameters<ContextStore["search"]>[] = [];
  const failures = { embedding: false, database: false };
  const audit = async (event: Audit) => { events.push(event); };
  const store: ContextStore = {
    recent: async () => [recent], saveContext: async () => {}, saveOcr: async () => {},
    missingVectors: async (_, ids) => ids,
    saveVectors: async (_, values) => { writes.push(values); },
    search: async (...args) => {
      searches.push(args);
      if (failures.database) throw new Error("database unavailable");
      return matches;
    },
  };
  const context = new ConversationContext(store, { botId, history: async () => [] }, {
    key: "fixture",
    encode: async (texts) => {
      encoded.push(texts);
      if (failures.embedding) throw new ModelError("embedding");
      return texts.map(() => [1, 0]);
    },
  }, undefined, 0.8);
  return { context, events, encoded, writes, searches, failures, audit };
}

function model(respond: (stage: string, input: unknown, schema: z.ZodTypeAny) => unknown) {
  const calls: { stage: string; prompt: Prompt }[] = [];
  const service: LanguageModel = {
    async json(stage, prompt, schema, _audit, beforeRequest) {
      await beforeRequest?.();
      calls.push({ stage, prompt });
      return schema.parse(respond(stage, JSON.parse(prompt[1].content), schema));
    },
  };
  return { service, calls };
}

test("known answers index messages without searching vector memory", async () => {
  const h = harness([older]);
  const input = await h.context.build(turn(), h.audit);
  const llm = model(() => ({ final_text: reply }));
  const result = await new Conversation(llm.service, prompts, undefined, h.context.searchMemory.bind(h.context))
    .run(turn(), input, h.audit, ignore);
  expect(result).toEqual({ outcome: "answered", reply });
  expect(h.writes[0].map(({ id }) => id)).toEqual([turn().id, recent.id]);
  expect(h.searches).toHaveLength(0);
  expect(llm.calls.map(({ stage }) => stage)).toEqual(["draft"]);
});

test("one requested memory lookup adds accepted evidence to the answer and captured context", async () => {
  const h = harness([older]);
  const input = await h.context.build(turn(), h.audit);
  const llm = model((stage, _input, schema) => {
    if (stage === "draft") return { memory_query: query };
    expect(schema.safeParse({ memory_query: "再次查詢" }).success).toBe(false);
    return { final_text: reply };
  });
  const result = await new Conversation(llm.service, prompts, undefined, h.context.searchMemory.bind(h.context))
    .run(turn(), input, h.audit, ignore);
  expect(result).toEqual({ outcome: "answered", reply });
  expect(h.searches).toEqual([[turn(), "fixture", [1, 0], recent.id, [turn().id, recent.id], 0.8, 5]]);
  expect(h.encoded.at(-1)).toEqual([query]);
  expect(h.writes).toHaveLength(1); // A generated search query must not overwrite a message vector.
  expect(JSON.parse(llm.calls.at(-1)!.prompt[1].content).history.map((m: ChatMessage) => m.id))
    .toEqual([older.id, recent.id]);
  const captured = h.events.filter(({ stage }) => stage === "context").at(-1)!;
  expect(captured.data).toMatchObject({ memoryIds: [older.id] });
  expect(llm.calls.at(-1)!.prompt[0].content).toContain("回覆正文不提及本輪內部記憶查詢");
});

test.each(["empty", "database", "embedding"] as const)(
  "a %s memory result leaves no failure payload in subsequent LLM input", async (failure) => {
    const h = harness();
    const input = await h.context.build(turn(), h.audit);
    h.failures.database = failure === "database";
    h.failures.embedding = failure === "embedding";
    const llm = model((stage) => stage === "draft" ? { memory_query: query } : { final_text: "那我們再約個地點吧。" });
    const result = await new Conversation(llm.service, prompts, undefined, h.context.searchMemory.bind(h.context))
      .run(turn(), input, h.audit, ignore);
    expect(result).toEqual({ outcome: "answered", reply: "那我們再約個地點吧。" });
    expect(JSON.parse(llm.calls.at(-1)!.prompt[1].content)).toEqual(input);
    expect(llm.calls.at(-1)!.prompt[1].content).not.toContain(query);
    expect(h.events.filter(({ stage }) => stage === "memory").map(({ outcome }) => outcome))
      .toEqual(["started", failure === "database" ? "failed" : failure === "embedding" ? "degraded" : "empty"]);
    expect(h.searches).toHaveLength(failure === "embedding" ? 0 : 1);
  },
);

test("web lookup remains available after the one memory attempt without receiving a miss marker", async () => {
  const h = harness();
  const input = await h.context.build(turn(), h.audit);
  let drafts = 0;
  let webCalls = 0;
  const llm = model((stage, data, schema) => {
    if (stage === "draft") {
      expect(data).toEqual(input);
      if (++drafts === 1) return { memory_query: query };
      expect(schema.safeParse({ memory_query: query }).success).toBe(false);
      return { search_query: "車站東門 開放時間" };
    }
    return stage === "search_gate" ? { public: true } : { final_text: reply };
  });
  await new Conversation(llm.service, prompts, async () => { webCalls++; return []; },
    h.context.searchMemory.bind(h.context)).run(turn(), input, h.audit, ignore);
  expect(h.searches).toHaveLength(1);
  expect(webCalls).toBe(1);
  expect(llm.calls.map(({ stage }) => stage)).toEqual(["draft", "draft", "search_gate", "answer"]);
});

test("recalled adult-channel context is reviewed before generation and included in output review", async () => {
  const h = harness([older]);
  const adult = turn({ scope: { ...initialScope, adult: true } });
  const input = await h.context.build(adult, h.audit);
  const llm = model((stage) => stage.startsWith("filter_") ? { verdict: "allow" } :
    stage === "draft" ? { memory_query: query } : { final_text: reply });
  await new Conversation(llm.service, prompts, undefined, h.context.searchMemory.bind(h.context))
    .run(adult, input, h.audit, ignore);
  expect(llm.calls.map(({ stage }) => stage))
    .toEqual(["filter_input", "draft", "filter_input", "answer", "filter_output"]);
  for (const call of llm.calls.slice(2)) expect(call.prompt[1].content).toContain(older.text);

  let reviews = 0;
  const rejected = model((stage) => stage === "draft" ? { memory_query: query } :
    { verdict: ++reviews === 1 ? "allow" : "reject" });
  expect(await new Conversation(rejected.service, prompts, undefined, h.context.searchMemory.bind(h.context))
    .run(adult, input, h.audit, ignore)).toEqual({ outcome: "refused", reply: prompts.refusal });
  expect(rejected.calls.map(({ stage }) => stage)).toEqual(["filter_input", "draft", "filter_input"]);
});

test("scope changes and audit failures propagate instead of becoming a silent memory miss", async () => {
  const h = harness([older]);
  const input = await h.context.build(turn(), h.audit);
  let checks = 0;
  await expect(h.context.searchMemory(turn(), input, query, h.audit, async () => {
    if (++checks === 2) throw new Error("scope_changed");
  })).rejects.toThrow("scope_changed");
  expect(h.searches).toHaveLength(0);
  await expect(h.context.searchMemory(turn(), input, query, async (event) => {
    if (event.outcome === "received") throw new Error("audit_unavailable");
  }, ignore)).rejects.toThrow("audit_unavailable");
});

test("memory similarity defaults to 0.7 and rejects invalid configuration", () => {
  const env = { LLM_BASE_URL: "http://provider.test/v1", LLM_MODEL: "fixture", DISCORD_TOKEN: "fixture",
    DATABASE_URL: "postgresql://localhost/fixture" };
  expect(loadConfig(env).memoryMinSimilarity).toBe(0.7);
  expect(loadConfig({ ...env, MEMORY_MIN_SIMILARITY: "0.85" }).memoryMinSimilarity).toBe(0.85);
  for (const value of ["-0.1", "1.01", "NaN"]) {
    expect(() => loadConfig({ ...env, MEMORY_MIN_SIMILARITY: value })).toThrow("MEMORY_MIN_SIMILARITY");
  }
});
