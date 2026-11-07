import { expect, test, spyOn } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { z } from "zod";
import { Conversation, loadPrompts } from "../src/ai/conversation.ts";
import { createEmbedder, createLanguageModel, ModelError, type LanguageModel, type Prompt, type RecordAudit } from "../src/ai/model.ts";
import { languagePrompt, publicReply } from "../src/ai/presentation.ts";
import { eligibleImage, readImage } from "../src/ai/ocr.ts";
import { createWebSearch, publicQuery } from "../src/ai/web-search.ts";
import { ConversationContext, contextMessage, type ContextStore } from "../src/discord/context.ts";
import type { Audit } from "../src/types.ts";
import { botId, initialScope, message, turn } from "./fixtures.ts";

function scripted(responses: Record<string, unknown>) {
  const calls: { stage: string; prompt: Prompt }[] = [];
  const model: LanguageModel = {
    async json<T>(stage: string, prompt: Prompt, schema: z.ZodType<T>) {
      calls.push({ stage, prompt });
      const response = responses[stage];
      if (response instanceof Error) throw response;
      return schema.parse(response);
    },
  };
  return { calls, model };
}

const prompts = await loadPrompts();
const context = {
  self: { id: botId },
  current: contextMessage(message("555000000000000002", "點解會咁？"), botId, true),
  history: [contextMessage(message("555000000000000001", "剛才有人提到東京下雨。"), botId)],
};
const ignore = async () => {};
const malformedReply = "`````go\n有事就說吧，我在。" + "}````".repeat(90) + "}";

function mockFetch(implementation: (...args: Parameters<typeof fetch>) => Promise<Response>) {
  return spyOn(globalThis, "fetch").mockImplementation(Object.assign(implementation, {
    preconnect: globalThis.fetch.preconnect,
  }));
}

test("locale uses current language, and visible reply drops sources and hidden reasoning", () => {
  expect(languagePrompt("這個功能要怎麼用？")).toContain("臺灣");
  expect(languagePrompt("你知唔知點解？")).toContain("粵語");
  expect(languagePrompt("> 唔該\n這是什麼意思？")).toContain("臺灣");
  expect(languagePrompt("How does this work?")).toContain("使用的語言");
  expect(publicReply("答案是四。[1]\n\n來源： https://example.com")).toBe("答案是四。");
  expect(publicReply("&lt;think&gt;internal&lt;/think&gt;正文 [官方網站](https://example.com)")).toBe("正文 官方網站");
  expect(publicReply("陣列是 `[1]`。[2]\n來源：`secret`")).toBe("陣列是 `[1]`。");
  expect(publicReply("```analysis\n第一行\n第二行\n```\n正文")).toBe("正文");
  expect(publicReply("```analysis\n未封閉\n多行")).toBeUndefined();
  expect(publicReply("<analysis>unclosed")).toBeUndefined();
  expect(publicReply("文字".repeat(1050))?.length).toBe(2000);
});

test("automatic replies may skip, while both explicit triggers bypass the decision model", async () => {
  const { model, calls } = scripted({
    decide: { action: "skip", reason: "旁人對話" },
    answer: { final_text: "可以啊。" },
  });
  const service = new Conversation(model, prompts);
  const events: Audit[] = [];
  const audit = async (event: Audit) => { events.push(event); };
  const automatic = turn({ trigger: "installed" });
  expect(await service.run(automatic, context, audit, ignore, async () => {
    throw new Error("skipped messages cannot post Thinking");
  })).toEqual({ outcome: "skipped" });
  for (const trigger of ["mention", "reply"] as const) {
    expect(await service.run(turn({ trigger }), context, audit, ignore)).toEqual({ outcome: "answered", reply: "可以啊。" });
  }
  expect(calls.map(({ stage }) => stage)).toEqual(["decide", "answer", "answer"]);
  expect(calls[1].prompt[0].content).toContain(prompts.general);
  expect(calls[1].prompt[0].content).toContain("香港粵語");
  expect(events).toContainEqual({ stage: "decision", outcome: "skip", data: { reason: "旁人對話" } });

  const accepted = scripted({ decide: { action: "reply", reason: "直接提問" }, answer: { final_text: "可以啊。" } });
  await new Conversation(accepted.model, prompts).run(automatic, context, audit, ignore, async () => {
    expect(accepted.calls.map(({ stage }) => stage)).toEqual(["decide"]);
  });
  expect(accepted.calls.map(({ stage }) => stage)).toEqual(["decide", "answer"]);
});

test("runaway closing markers invalidate a reply without blocking a valid Go code block", async () => {
  const { model } = scripted({ answer: { final_text: malformedReply } });
  const events: Audit[] = [];
  await expect(new Conversation(model, prompts).run(
    turn(), context, async (event) => { events.push(event); }, ignore,
  )).rejects.toThrow("invalid_public_reply");
  expect(events.some(({ stage }) => stage === "candidate")).toBe(false);
  const code = "```go\nfunc greet() {\n  println(\"Hi\")\n}\n```";
  expect(publicReply(code)).toBe(code);
});

test("age-restricted input and sanitized output must each pass review", async () => {
  const adult = turn({ scope: { ...initialScope, adult: true } });
  const blocked = scripted({ filter_input: { verdict: "reject" } });
  expect(await new Conversation(blocked.model, prompts).run(adult, context, ignore, ignore))
    .toEqual({ outcome: "refused", reply: prompts.refusal });
  expect(blocked.calls.map(({ stage }) => stage)).toEqual(["filter_input"]);

  const output = scripted({
    filter_input: { verdict: "allow", reason: "輸入符合審查條件" }, answer: { final_text: "候選回覆 [1]" },
    filter_output: { verdict: "reject", reason: "候選回覆符合兒少性化判準" },
  });
  const review: Audit[] = [];
  expect(await new Conversation(output.model, prompts).run(adult, context, async (event) => {
    review.push(event);
  }, ignore))
    .toEqual({ outcome: "refused", reply: prompts.refusal });
  expect(review).toContainEqual({ stage: "filter_output", outcome: "reject",
    data: { reason: "候選回覆符合兒少性化判準" } });
  expect(review).toContainEqual({ stage: "filter_input", outcome: "allow",
    data: { reason: "輸入符合審查條件" } });
  expect(output.calls.map(({ stage }) => stage)).toEqual(["filter_input", "answer", "filter_output"]);
  expect(output.calls[0].prompt[0].content).toContain(prompts.filter);
  expect(output.calls[1].prompt[0].content).toContain(prompts.adult);
  expect(JSON.parse(output.calls[2].prompt[1].content).candidate).toBe("候選回覆");

  const timeout = scripted({ filter_input: new ModelError("filter_input") });
  await expect(new Conversation(timeout.model, prompts).run(adult, context, ignore, ignore)).rejects.toThrow(ModelError);
  expect(timeout.calls).toHaveLength(1);
});

test("search sends only approved queries and degrades when the server is unavailable", async () => {
  const { model, calls } = scripted({
    draft: { search_query: "臺灣高鐵時刻表" },
    search_gate: { public: true },
    answer: { final_text: "目前無法查證。" },
  });
  const sent: string[] = [];
  const events: Audit[] = [];
  const service = new Conversation(model, prompts, async (query) => {
    sent.push(query);
    throw new Error("offline");
  });
  const result = await service.run(turn(), context, async (event) => { events.push(event); }, ignore);
  expect(result).toEqual({ outcome: "answered", reply: "目前無法查證。" });
  expect(sent).toEqual(["臺灣高鐵時刻表"]);
  expect(JSON.parse(calls.at(-1)!.prompt[1].content).search).toEqual({ status: "unavailable" });
  expect(events).toContainEqual({ stage: "web_search", outcome: "failed" });
  expect(publicQuery("person@example.com 的訊息")).toBeUndefined();

  const denied = scripted({
    draft: { search_query: "私人對話的全文" }, search_gate: { public: false },
    answer: { final_text: "目前無法查證。" },
  });
  await new Conversation(denied.model, prompts, async () => {
    throw new Error("query should not run");
  }).run(turn(), context, async (event) => { events.push(event); }, ignore);
  expect(events.at(-2)).toEqual({ stage: "web_search", outcome: "blocked" });

  const available = scripted({
    draft: { search_query: "臺灣高鐵時刻表" },
    search_gate: { public: true },
    answer: { final_text: "查到時刻表了。[2]", source_indices: [2, 2, 3] },
  });
  const evidence = [
    { title: "網站一", url: "https://example.com/one", snippet: "第一個摘要" },
    { title: "網站二", url: "https://example.com/two", snippet: "第二個摘要" },
  ];
  expect(await new Conversation(available.model, prompts, async () => evidence).run(
    turn(), context, async (event) => { events.push(event); }, ignore,
  )).toEqual({ outcome: "answered", reply: "查到時刻表了。" });
  expect(events).toContainEqual({ stage: "web_search", outcome: "received", data: { sources: evidence } });
  expect(events).toContainEqual({ stage: "answer_sources", outcome: "reported", data: { usedIndices: [2] } });
});

test("provider outputs remain in audit, and effort is sent only to the chat API", async () => {
  const fetcher = mockFetch(async (input) => {
    if (String(input).endsWith("/embeddings")) return Response.json({ data: [{ index: 0, embedding: [1, 2] }] });
    return Response.json({ choices: [{ finish_reason: "stop", message: {
      content: '{"final_text":"答案"}', reasoning_content: "供應商提供的推理",
    } }] });
  });
  try {
    const config = { baseUrl: "http://provider.test/v1", model: "example", apiKey: "secret", effort: "low" };
    const events: Audit[] = [];
    const model = createLanguageModel(config);
    const audit = async (event: Audit) => { events.push(event); };
    const answer = await model.json("answer", [{ role: "user", content: "問題" }],
      z.object({ final_text: z.string() }), audit);
    expect(answer).toEqual({ final_text: "答案" });
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body)).reasoning_effort).toBe("low");
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body)).max_tokens).toBe(4096);
    expect(JSON.stringify(events)).toContain("供應商提供的推理");
    expect(JSON.stringify(events)).not.toContain("secret");
    expect(await createEmbedder(config).encode(["問題"], audit)).toEqual([[1, 2]]);
    expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).not.toHaveProperty("reasoning_effort");
  } finally {
    fetcher.mockRestore();
  }
});

test("a malformed moderation result is audited and fails closed", async () => {
  const fetcher = mockFetch(async () => Response.json({
    choices: [{ finish_reason: "stop", message: { content: '{"verdict":"maybe"}' } }],
  }));
  try {
    const model = createLanguageModel({ baseUrl: "http://provider.test/v1", model: "example" });
    const events: Audit[] = [];
    await expect(model.json("filter_input", [], z.object({ verdict: z.enum(["allow", "reject"]) }),
      async (event) => { events.push(event); })).rejects.toThrow(ModelError);
    expect(events.map(({ outcome }) => outcome)).toEqual([
      "started", "received", "invalid", "retry", "started", "received", "invalid",
    ]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  } finally {
    fetcher.mockRestore();
  }
});

test("SearXNG parses ranked results without visiting their URLs", async () => {
  const fetcher = mockFetch(async () => Response.json({
    results: [
      { title: "A", content: "摘要", url: "https://example.com/a" },
      { title: "Duplicate", url: "https://example.com/a" },
      { title: "Unsafe", url: "file:///etc/hosts" },
    ],
  }));
  try {
    expect(await createWebSearch("http://localhost:8888")("公開 資訊")).toEqual([
      { title: "A", snippet: "摘要", url: "https://example.com/a" },
    ]);
    const url = new URL(String(fetcher.mock.calls[0][0]));
    expect(url.pathname).toBe("/search");
    expect(url.searchParams.get("format")).toBe("json");
    expect(url.searchParams.get("q")).toBe("公開 資訊");
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally {
    fetcher.mockRestore();
  }
});

test("context keeps same-epoch earlier messages and degrades on OCR and embedding errors", async () => {
  const older = message("555000000000000001");
  const beforeScope = { ...message("555000000000000000"), createdAt: "2026-11-03T23:00:00.000Z" };
  const image = { id: "1", filename: "test.png", url: "https://cdn.discordapp.com/attachments/1/2/test.png",
    contentType: "image/png", bytes: 2000, width: 100, height: 100 };
  const current = turn({
    message: { ...turn().message, attachments: [image] },
    scope: { ...initialScope, historyAfter: "2026-11-03T23:30:00.000Z" },
  });
  expect(eligibleImage(image)).toBe(true);
  expect(eligibleImage({ ...image, width: 20000, height: 20000 })).toBe(false);
  expect(eligibleImage({ ...image, url: "https://example.com/image.png" })).toBe(false);
  const saved: string[] = [];
  const store: ContextStore = {
    recent: async () => [],
    saveContext: async (_, items) => { saved.push(...items.map(({ id }) => id)); },
    saveOcr: async () => {},
    missingVectors: async (_, ids) => ids,
    saveVectors: async () => {},
    search: async () => [],
  };
  const ctx = new ConversationContext(store, { botId, history: async () => [current.message, older, beforeScope] },
    { key: "test", encode: async () => { throw new ModelError("embedding"); } },
    async () => { throw new Error("tesseract unavailable"); });
  const events: Audit[] = [];
  const result = await ctx.build(current, async (event) => { events.push(event); });
  expect(saved).toEqual([older.id]);
  expect(result.history.map(({ id }) => id)).toEqual([older.id]);
  expect(result.current.imageText).toBeUndefined();
  expect(events).toContainEqual({ stage: "memory_index", outcome: "degraded" });
  expect(events).toContainEqual({ stage: "ocr", outcome: "failed", data: { attachmentId: image.id } });
});

test("human direct calls refresh and save recent Discord history even with twenty stored messages", async () => {
  const stored = Array.from({ length: 20 }, (_, index) => message(String(100 + index), "較早的對話"));
  const fresh = message("200", "剛才沒有呼叫 Bot 的對話");
  const saved: string[] = [];
  let fetches = 0;
  const store: ContextStore = {
    recent: async () => stored,
    saveContext: async (_, items) => { saved.push(...items.map(({ id }) => id)); },
    saveOcr: async () => {},
    missingVectors: async (_, ids) => ids,
    saveVectors: async () => {},
    search: async () => [],
  };
  const ctx = new ConversationContext(store, { botId, history: async (channelId, before, limit) => {
    expect(channelId).toBe(initialScope.channelId);
    expect(before).toBe("300");
    expect(limit).toBe(20);
    fetches++;
    return [fresh];
  } }, undefined, undefined);
  for (const trigger of ["mention", "reply"] as const) {
    const result = await ctx.build(turn({ id: "300", message: message("300"), trigger }), ignore);
    expect(result.history).toHaveLength(20);
    expect(result.history.at(-1)).toMatchObject({ id: fresh.id, text: fresh.text });
    expect(result.history.some(({ id }) => id === stored[0].id)).toBe(false);
  }
  expect(saved).toEqual([fresh.id, fresh.id]);
  expect(fetches).toBe(2);
  await ctx.build(turn({ trigger: "installed" }), ignore);
  expect(fetches).toBe(2);
});

test("corrupted bot messages are excluded from recent context and retrieved memory", async () => {
  const broken = { ...message("555000000000000001", malformedReply), role: "assistant" as const };
  const olderBroken = { ...broken, id: "555000000000000000" };
  const report = message("555000000000000002", malformedReply);
  const saved: string[] = [];
  const store: ContextStore = {
    recent: async () => [broken],
    saveContext: async (_, items) => { saved.push(...items.map(({ id }) => id)); },
    saveOcr: async () => {},
    missingVectors: async (_, ids) => ids,
    saveVectors: async () => {},
    search: async () => [olderBroken],
  };
  const ctx = new ConversationContext(store, { botId, history: async () => [broken] },
    { key: "test", encode: async (texts) => {
      expect(texts).toHaveLength(1);
      return [[1, 2]];
    } }, undefined);
  const result = await ctx.build(turn({ message: report }), ignore);
  expect(result.current.text).toBe(malformedReply);
  expect(result.history).toEqual([]);
  expect(await ctx.searchMemory(turn({ message: report }), result, "過往對話", ignore, ignore)).toBeUndefined();
  expect(saved).toEqual([]);
});

test("OCR decodes the image locally and passes PNG bytes to the Tesseract CLI", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "fatfish-ocr-"));
  const binary = join(scratch, "tesseract");
  const png = await sharp({ create: { width: 10, height: 10, channels: 3, background: "#fff" } }).png().toBuffer();
  const fetcher = mockFetch(async () => new Response(new Uint8Array(png)));
  const previousPath = process.env.PATH;
  try {
    await writeFile(binary, `#!/bin/sh
set -eu
test "$1" = stdin
test "$2" = stdout
test "$4" = chi_tra+chi_sim+eng
test "$OMP_THREAD_LIMIT" = 1
test "$(head -c 8 | od -An -tx1 | tr -d ' \n')" = 89504e470d0a1a0a
cat >/dev/null
printf '  測試文字  \n'
`);
    await chmod(binary, 0o700);
    process.env.PATH = `${scratch}:${previousPath}`;
    expect(await readImage({
      id: "1", filename: "test.png", url: "https://cdn.discordapp.com/attachments/1/2/test.png",
      contentType: "image/png", bytes: png.length, width: 10, height: 10,
    })).toBe("測試文字");
  } finally {
    process.env.PATH = previousPath;
    fetcher.mockRestore();
    await rm(scratch, { recursive: true, force: true });
  }
});
