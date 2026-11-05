import { expect, spyOn, test } from "bun:test";
import { z } from "zod";
import { loadConfig, type ModelConfig } from "../src/config.ts";
import { Conversation } from "../src/ai/conversation.ts";
import { createLanguageModel, ModelError, type Prompt } from "../src/ai/model.ts";
import { contextMessage } from "../src/discord/context.ts";
import type { Audit } from "../src/types.ts";
import { botId, initialScope, message, turn } from "./fixtures.ts";

const config: ModelConfig = { baseUrl: "http://provider.test/v1", model: "fixture", apiKey: "test-secret", effort: "high" };
const answer = z.object({ final_text: z.string().min(1) }).strict();
const review = z.object({ verdict: z.enum(["allow", "reject"]) }).strict();
const input: Prompt = [{ role: "system", content: "只輸出 JSON。" }, { role: "user", content: "測試" }];
const context = { self: { id: botId }, current: contextMessage(message(turn().id, "問題"), botId, true), history: [] };
const completion = (content: string | null, finish_reason = "stop", reasoning_tokens = 0) => ({
  model: "fixture", choices: [{ finish_reason, message: { content, reasoning_content: "audit-only" } }],
  usage: { prompt_tokens: 100, completion_tokens: finish_reason === "length" ? 4096 : 30,
    completion_tokens_details: { reasoning_tokens } },
});

async function withProvider(run: (harness: {
  model: ReturnType<typeof createLanguageModel>;
  events: Audit[];
  calls: Record<string, unknown>[];
  audit: (event: Audit) => Promise<void>;
}) => Promise<void>, respond: (payload: Record<string, unknown>, call: number, init: RequestInit) => Promise<Response>,
settings = config) {
  const calls: Record<string, unknown>[] = [];
  const events: Audit[] = [];
  const mock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (_: unknown, init?: RequestInit) => {
    const payload = JSON.parse(String(init!.body));
    calls.push(payload);
    return respond(payload, calls.length, init!);
  }, { preconnect: globalThis.fetch.preconnect }));
  try {
    await run({ model: createLanguageModel(settings), events, calls,
      audit: async (event) => { events.push(event); } });
  } finally { mock.mockRestore(); }
}

test("configuration separates reasoning for controls, review and generation even with legacy high effort", () => {
  const env = { LLM_BASE_URL: config.baseUrl, LLM_MODEL: config.model, LLM_EFFORT: "high",
    DISCORD_TOKEN: "fixture", DATABASE_URL: "postgres://fixture@localhost/fixture" };
  expect(loadConfig(env).llm).toMatchObject({ effort: "high", controlEffort: "none", reviewEffort: "low",
    maxOutputTokens: 4096, controlMaxTokens: 1024, reviewMaxTokens: 2048, maxAttempts: 2, requestTimeoutMs: 90_000 });
  expect(loadConfig({ ...env, LLM_CONTROL_MAX_TOKENS: "512", LLM_REVIEW_MAX_TOKENS: "3072",
    LLM_MAX_ATTEMPTS: "1", LLM_CONTROL_EFFORT: "provider" }).llm)
    .toMatchObject({ controlMaxTokens: 512, reviewMaxTokens: 3072, maxAttempts: 1, controlEffort: "provider" });
  for (const invalid of [{ LLM_MAX_ATTEMPTS: "3" }, { LLM_REVIEW_MAX_TOKENS: "0" }, { LLM_TIMEOUT_MS: "1" }]) {
    expect(() => loadConfig({ ...env, ...invalid })).toThrow();
  }
});

test("high effort applies to chat while decision and moderation use their own bounded profiles", async () => {
  await withProvider(async ({ model, calls, audit }) => {
    for (const stage of ["decide", "search_gate", "filter_input", "filter_output", "draft", "answer"]) {
      await model.json(stage, input, answer, audit);
    }
    expect(calls.map((p) => [p.reasoning_effort, p.max_tokens])).toEqual([
      ["none", 1024], ["none", 1024], ["low", 2048], ["low", 2048], ["high", 4096], ["high", 4096],
    ]);
  }, async () => Response.json(completion('{"final_text":"完整答案"}')));
});

test("reasoning-only truncation retries once at low effort within the same output cap and keeps both usage reports", async () => {
  const first = completion(null, "length", 4096);
  const second = completion('{"final_text":"完成"}');
  await withProvider(async ({ model, calls, audit, events }) => {
    expect(await model.json("answer", input, answer, audit)).toEqual({ final_text: "完成" });
    expect(calls.map((p) => [p.reasoning_effort, p.max_tokens])).toEqual([["high", 4096], ["low", 4096]]);
    expect(events.filter((e) => e.outcome === "received").map((e) => e.data)).toEqual([first, second]);
    expect(events).toContainEqual({ stage: "answer", outcome: "invalid",
      data: { attempt: 1, reason: "output_limit", finishReason: "length" } });
    expect(JSON.stringify(events)).not.toContain(config.apiKey!);
    expect(input).toHaveLength(2);
  }, async (_, call) => Response.json(call === 1 ? first : second));
});

test("GLM-style garbage after a complete answer is discarded without another model request", async () => {
  const final_text = '括號 } 與跳脫引號 "，反斜線 \\ 都要保留。';
  const raw = completion(JSON.stringify({ final_text }) + 'NPC_NO_OUTPUT=1”}’}!==‘', "length", 13);
  await withProvider(async ({ model, calls, audit, events }) => {
    expect(await model.json("answer", input, answer, audit)).toEqual({ final_text });
    expect(calls).toHaveLength(1);
    expect(events.find((e) => e.outcome === "received")?.data).toEqual(raw);
    expect(events.find((e) => e.outcome === "recovered")?.data).toMatchObject({
      reason: "complete_json_object", finishReason: "length", attempt: 1,
    });
  }, async () => Response.json(raw));
});

test.each(["decide", "search_gate", "filter_input", "filter_output"])(
  "%s never recovers a truncated or trailing-garbage permission result", async (stage) => {
    await withProvider(async ({ model, calls, audit, events }) => {
      await expect(model.json(stage, input, review, audit)).rejects.toThrow(ModelError);
      expect(calls).toHaveLength(2);
      expect(events.some((e) => e.outcome === "recovered")).toBe(false);
    }, async () => Response.json(completion('{"verdict":"allow"}untrusted-tail', "length")));
  },
);

test.each(['{"final_text":"未完成', 'prefix {"final_text":"偽裝答案"}', '{"final_text":"答案","unexpected":true}'])(
  "incomplete, prefixed or wrong-schema JSON is not salvaged: %s", async (content) => {
    await withProvider(async ({ model, calls, audit, events }) => {
      await expect(model.json("answer", input, answer, audit)).rejects.toThrow(ModelError);
      expect(calls).toHaveLength(2);
      expect(events.filter((e) => e.outcome === "invalid")).toHaveLength(2);
    }, async () => Response.json(completion(content, "length")));
  },
);

test("a recovered adult-channel answer still goes through output moderation", async () => {
  await withProvider(async ({ model, calls, audit, events }) => {
    const service = new Conversation(model, { general: "角色", adult: "角色", filter: "審查", refusal: "拒絕文案" });
    const result = await service.run(turn({ scope: { ...initialScope, adult: true } }), context, audit, async () => {});
    expect(result).toEqual({ outcome: "refused", reply: "拒絕文案" });
    expect(calls).toHaveLength(3);
    expect(calls[2].messages).toBeDefined();
    expect(JSON.parse((calls[2].messages as Prompt)[1].content).candidate).toBe("候選正文");
    expect(events).toContainEqual({ stage: "filter_output", outcome: "reject",
      data: { reason: "minor_sexualization_or_exploitation" } });
  }, async (_, call) => Response.json(completion(call === 1 ? '{"verdict":"allow"}' :
    call === 2 ? '{"final_text":"候選正文"}NPC_NO_OUTPUT=1' : '{"verdict":"reject"}', call === 2 ? "length" : "stop")));
});

test("a truncated input verdict is retried and only the completed verdict controls moderation", async () => {
  await withProvider(async ({ model, calls, audit }) => {
    const service = new Conversation(model, { general: "角色", adult: "角色", filter: "審查", refusal: "拒絕文案" });
    expect(await service.run(turn({ scope: { ...initialScope, adult: true } }), context, audit, async () => {}))
      .toEqual({ outcome: "refused", reply: "拒絕文案" });
    expect(calls).toHaveLength(2);
  }, async (_, call) => Response.json(completion(call === 1 ? '{"verdict":"allow","reason":"未完' :
    '{"verdict":"reject"}', call === 1 ? "length" : "stop")));
});

test.each([429, 503])("HTTP %s retries once and preserves provider error details", async (status) => {
  const body = { error: { code: "server_overloaded", request_id: "fixture-request" } };
  await withProvider(async ({ model, audit, calls, events }) => {
    expect(await model.json("answer", input, answer, audit)).toEqual({ final_text: "完成" });
    expect(calls).toHaveLength(2);
    expect(events.find((e) => e.outcome === "failed")?.data).toMatchObject({
      code: `provider_http_${status}`, body, requestId: "fixture-request",
    });
  }, async (_, call) => call === 1 ? Response.json(body, { status,
    headers: { "retry-after": "0", "x-request-id": "fixture-request" } }) : Response.json(completion('{"final_text":"完成"}')));
});

test.each([400, 401, 402, 403, 404])("HTTP %s is not retried", async (status) => {
  await withProvider(async ({ model, audit, calls }) => {
    await expect(model.json("answer", input, answer, audit)).rejects.toThrow(ModelError);
    expect(calls).toHaveLength(1);
  }, async () => Response.json({ error: { code: "fixture-error" } }, { status }));
});

test("long Retry-After is respected without blocking the worker or retrying early", async () => {
  await withProvider(async ({ model, audit, calls }) => {
    await expect(model.json("answer", input, answer, audit)).rejects.toThrow(ModelError);
    expect(calls).toHaveLength(1);
  }, async () => new Response("busy", { status: 429, headers: { "retry-after": "60" } }));
});

test("malformed HTTP-success bodies are audited before a bounded retry", async () => {
  await withProvider(async ({ model, audit, calls, events }) => {
    expect(await model.json("answer", input, answer, audit)).toEqual({ final_text: "完成" });
    expect(calls).toHaveLength(2);
    expect(events.find((e) => e.outcome === "failed")?.data).toMatchObject({
      code: "provider_invalid_json", body: "malformed-response",
    });
  }, async (_, call) => call === 1 ? new Response("malformed-response", { headers: { "retry-after": "0" } }) :
    Response.json(completion('{"final_text":"完成"}')));
});

test("even complete moderation JSON must finish normally before it can allow content", async () => {
  await withProvider(async ({ model, audit, calls }) => {
    expect(await model.json("filter_input", input, review, audit)).toEqual({ verdict: "reject" });
    expect(calls).toHaveLength(2);
  }, async (_, call) => Response.json(completion(call === 1 ? '{"verdict":"allow"}' :
    '{"verdict":"reject"}', call === 1 ? "length" : "stop")));
});

test("unexpected finish reasons are not treated as recoverable answers", async () => {
  await withProvider(async ({ model, audit, calls }) => {
    await expect(model.json("answer", input, answer, audit)).rejects.toThrow(ModelError);
    expect(calls).toHaveLength(1);
  }, async () => Response.json(completion('{"final_text":"不採用"}', "content_filter")));
});

test("channel scope is rechecked before retry and changed scope prevents the next paid request", async () => {
  let checks = 0;
  await withProvider(async ({ model, audit, calls }) => {
    await expect(model.json("filter_input", input, review, audit, async () => {
      if (++checks === 2) throw new Error("scope_changed");
    })).rejects.toThrow("scope_changed");
    expect(calls).toHaveLength(1);
  }, async () => Response.json(completion(null, "length")));
});

test("an audit write failure stops generation without a retry", async () => {
  await withProvider(async ({ model, calls }) => {
    await expect(model.json("answer", input, answer, async (e) => {
      if (e.outcome === "received") throw new Error("journal_write_failed");
    })).rejects.toThrow("journal_write_failed");
    expect(calls).toHaveLength(1);
  }, async () => Response.json(completion('{"final_text":"完成"}')));
});

test("provider effort mode omits reasoning parameters and maxAttempts=1 disables retries", async () => {
  await withProvider(async ({ model, audit, calls }) => {
    await expect(model.json("answer", input, answer, audit)).rejects.toThrow(ModelError);
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toHaveProperty("reasoning_effort");
  }, async () => Response.json(completion(null, "length")), { ...config, effort: "provider", maxAttempts: 1 });
});

test("request timeout is audited and retried at most once", async () => {
  await withProvider(async ({ model, audit, calls, events }) => {
    await expect(model.json("answer", input, answer, audit)).rejects.toThrow(ModelError);
    expect(calls).toHaveLength(2);
    expect(events.filter((e) => e.outcome === "timeout")).toHaveLength(2);
  }, async (_, __, init) => new Promise<Response>((_, reject) => {
    init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
  }), { ...config, requestTimeoutMs: 1 });
});
