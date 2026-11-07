import { createHash } from "node:crypto";
import { z } from "zod";
import { failoverDefaults, modelDefaults, type ModelConfig } from "../config.ts";
import type { Audit } from "../types.ts";

export type RecordAudit = (event: Audit) => Promise<void>;
export type Prompt = { role: "system" | "user"; content: string }[];

const completion = z.object({
  choices: z.array(z.object({
    finish_reason: z.string().nullish(),
    message: z.object({ content: z.string().nullish() }),
  })).nonempty(),
});

const embeddings = z.object({
  data: z.array(z.object({
    index: z.number().int().nonnegative(),
    embedding: z.array(z.number().finite()).min(1).max(16_000),
  })),
});

class ProviderError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
    readonly requestId: string | null,
    readonly retryAfterMs: number,
  ) { super(status === 200 ? "provider_invalid_json" : `provider_http_${status}`); }
}

class TransportError extends Error {
  constructor(readonly original: unknown) { super("provider_transport_failure"); }
}

const quotaCodes = new Set([
  "insufficient_quota", "insufficient_balance", "insufficient_credits",
  "credit_balance_too_low", "quota_exceeded", "billing_hard_limit_reached", "billing_not_active",
]);
const policyCodes = new Set(["content_filter", "content_policy_violation", "safety_violation", "policy_violation", "moderation_blocked"]);

function errorCodes(body: unknown): string[] {
  if (!body || typeof body !== "object") return [];
  const item = "error" in body ? body.error : body;
  if (!item || typeof item !== "object") return [];
  return Object.entries(item).filter(([name, value]) => ["code", "type", "status"].includes(name) &&
    (typeof value === "string" || typeof value === "number")).map(([, value]) => String(value).toLowerCase());
}

async function request(
  config: ModelConfig,
  endpoint: string,
  payload: Record<string, unknown>,
  timeout: number,
): Promise<unknown> {
  const headers = new Headers({ "content-type": "application/json" });
  if (config.apiKey) headers.set("authorization", `Bearer ${config.apiKey}`);
  const json = JSON.stringify(payload);
  let response: Response;
  let text: string;
  try {
    response = await fetch(`${config.baseUrl.replace(/\/+$/, "")}/${endpoint}`, {
      method: "POST",
      headers,
      body: json,
      signal: AbortSignal.timeout(timeout),
      redirect: "error",
    });
    text = await response.text();
  } catch (error) {
    throw new TransportError(error);
  }
  let body: unknown = text;
  let validJson = false;
  try { body = JSON.parse(text); validJson = true; } catch { /* Audit malformed provider responses too. */ }
  const embeddedError = body && typeof body === "object" && "error" in body && body.error &&
    !("choices" in body || "data" in body);
  if (!response.ok || !validJson || embeddedError) {
    const retryAfter = response.headers.get("retry-after");
    const seconds = retryAfter === null ? NaN : Number(retryAfter);
    const retryAfterMs = Math.min(86_400_000, Number.isFinite(seconds) ? Math.max(0, seconds * 1000) :
      retryAfter && Number.isFinite(Date.parse(retryAfter)) ? Math.max(0, Date.parse(retryAfter) - Date.now()) : 250);
    const reportedStatus = embeddedError && response.ok ? errorCodes(body).map(Number)
      .find((code) => Number.isInteger(code) && code >= 400 && code <= 599) : undefined;
    throw new ProviderError(reportedStatus ?? response.status, body, response.headers.get("x-request-id"), retryAfterMs);
  }
  return body;
}

async function loggedRequest(
  config: ModelConfig,
  endpoint: string,
  payload: Record<string, unknown>,
  timeout: number,
  stage: string,
  audit: RecordAudit,
) {
  await audit({ stage, outcome: "started", data: payload });
  let raw: unknown;
  try {
    raw = await request(config, endpoint, payload, timeout);
  } catch (error) {
    const cause = error instanceof TransportError ? error.original : error;
    const outcome = cause instanceof Error && cause.name === "TimeoutError" ? "timeout" : "failed";
    const provider = error instanceof ProviderError ? error : undefined;
    await audit({ stage, outcome, data: {
      code: provider?.message,
      errorName: cause instanceof Error ? cause.name : undefined,
      ...(provider && { body: provider.body, requestId: provider.requestId, retryAfterMs: provider.retryAfterMs }),
    } });
    const status = provider?.status;
    const codes = errorCodes(provider?.body);
    const policy = codes.some((code) => policyCodes.has(code));
    const quota = status === 402 || codes.some((code) => quotaCodes.has(code));
    const unavailable = status === 401 || status === 404;
    const transient = status === undefined ? error instanceof TransportError :
      status === 200 || status === 408 || status === 429 || status >= 500;
    throw new ModelError(stage, !policy && !quota && transient, provider?.retryAfterMs ?? 250,
      policy ? undefined : quota ? "quota" : unavailable ? "unavailable" : transient ? "transient" : undefined);
  }
  // Keep the provider's returned reasoning, usage and other fields in the audit only.
  await audit({ stage, outcome: "received", data: raw });
  return raw;
}

export class ModelError extends Error {
  constructor(stage: string, readonly retryable = false, readonly retryAfterMs = 0,
    readonly failover?: "quota" | "unavailable" | "transient" | "format") { super(stage); }
}

export interface LanguageModel {
  json<T>(stage: string, messages: Prompt, schema: z.ZodType<T>, audit: RecordAudit,
    beforeRequest?: () => Promise<void>): Promise<T>;
}

function profile(config: ModelConfig, stage: string) {
  const timeout = config.requestTimeoutMs ?? modelDefaults.requestTimeoutMs;
  if (stage === "filter_input" || stage === "filter_output") {
    return { effort: config.reviewEffort ?? modelDefaults.reviewEffort,
      tokens: config.reviewMaxTokens ?? modelDefaults.reviewMaxTokens, timeout: Math.min(timeout, 60_000) };
  }
  if (stage === "decide" || stage === "search_gate") {
    return { effort: config.controlEffort ?? modelDefaults.controlEffort,
      tokens: config.controlMaxTokens ?? modelDefaults.controlMaxTokens, timeout: Math.min(timeout, 30_000) };
  }
  return { effort: config.effort ?? modelDefaults.effort,
    tokens: config.maxOutputTokens ?? modelDefaults.maxOutputTokens, timeout };
}

// Only consider a complete object at the start; never invent missing braces or scan past reasoning.
function leadingObject(text: string): string | undefined {
  const input = text.trimStart();
  if (!input.startsWith("{")) return;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return input.slice(0, i + 1);
  }
}

function parse<T>(text: string, schema: z.ZodType<T>) {
  try { return schema.safeParse(JSON.parse(text)); } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

function createSingleModel(config: ModelConfig): LanguageModel {
  return {
    async json<T>(stage: string, messages: Prompt, schema: z.ZodType<T>, audit: RecordAudit,
      beforeRequest?: () => Promise<void>) {
      const settings = profile(config, stage);
      const attempts = Math.min(2, Math.max(1, config.maxAttempts ?? modelDefaults.maxAttempts));
      let effort = settings.effort;
      let retryFormat = false;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        // Scope checks also guard the second paid request, including after an HTTP backoff.
        await beforeRequest?.();
        const retryHint = "上次輸出未能通過格式驗證。請重新產生簡短且符合指定欄位的完整 JSON 物件；reason 最多 60 字。物件結束後立即停止，不輸出 Markdown、思考或其他文字。";
        const input: Prompt = !retryFormat ? messages : messages[0]?.role === "system" ? [
          { role: "system", content: `${messages[0].content}\n${retryHint}` }, ...messages.slice(1),
        ] : [{ role: "system", content: retryHint }, ...messages];
        let raw: unknown;
        try {
          raw = await loggedRequest(config, "chat/completions", {
            model: config.model, messages: input,
            ...(config.jsonMode !== false && { response_format: { type: "json_object" } }), stream: false,
            [config.tokenParameter ?? "max_tokens"]: settings.tokens,
            ...(effort !== "provider" && { reasoning_effort: effort }),
          }, settings.timeout, stage, audit);
        } catch (error) {
          if (!(error instanceof ModelError) || !error.retryable || attempt === attempts || error.retryAfterMs > 5000) {
            throw error;
          }
          await audit({ stage, outcome: "retry", data: { attempt: attempt + 1, reason: "transient_provider_failure",
            delayMs: error.retryAfterMs } });
          await Bun.sleep(error.retryAfterMs);
          continue;
        }
        const envelope = completion.safeParse(raw);
        const choice = envelope.success ? envelope.data.choices[0] : undefined;
        const finish = choice?.finish_reason;
        const content = choice?.message.content;
        const normalFinish = !finish || finish === "stop";
        const result = typeof content === "string" ? parse(content, schema) : undefined;
        if (normalFinish && result?.success) return result.data;

        // Recover generation only. Moderation, decisions and search permission must finish normally.
        if ((stage === "answer" || stage === "draft") && (normalFinish || finish === "length") &&
            typeof content === "string") {
          const object = leadingObject(content);
          const recovered = object ? parse(object, schema) : undefined;
          if (recovered?.success) {
            await audit({ stage, outcome: "recovered", data: { attempt, finishReason: finish,
              reason: "complete_json_object", discardedCharacters: content.trimStart().length - object!.length } });
            return recovered.data;
          }
        }

        const reason = finish === "length" ? "output_limit" : !normalFinish ? "unexpected_finish_reason" :
          !choice || typeof content !== "string" ? "invalid_envelope" : result ? "schema_mismatch" : "invalid_json";
        await audit({ stage, outcome: "invalid", data: { attempt, reason, finishReason: finish } });
        if (!normalFinish && finish !== "length") throw new ModelError(stage);
        if (attempt === attempts) throw new ModelError(stage, false, 0, "format");
        // A fresh request lowers expensive reasoning rather than silently exceeding the configured token cap.
        effort = effort === "provider" || effort === "none" ? effort : "low";
        if (stage === "decide" || stage === "search_gate") effort = effort === "provider" ? effort : "none";
        retryFormat = true;
        await audit({ stage, outcome: "retry", data: { attempt: attempt + 1, reason,
          maxTokens: settings.tokens, effort } });
      }
      throw new ModelError(stage);
    },
  };
}

export function createLanguageModel(config: ModelConfig | ModelConfig[], policy = failoverDefaults): LanguageModel {
  const routes = (Array.isArray(config) ? config : [config]).map((entry) => ({
    id: entry.routeId, requestedModel: entry.model, model: createSingleModel(entry), availableAt: 0, reason: undefined as ModelError["failover"],
  }));
  if (!routes.length) throw new Error("Configure at least one language model");
  return {
    async json<T>(stage: string, messages: Prompt, schema: z.ZodType<T>, audit: RecordAudit,
      beforeRequest?: () => Promise<void>): Promise<T> {
      let lastError: ModelError | undefined;
      for (const route of routes) {
        if (routes.length > 1 && route.availableAt > Date.now()) {
          await audit({ stage, outcome: "provider_skipped", routeId: route.id, data: {
            reason: route.reason, availableAt: new Date(route.availableAt).toISOString(),
          } });
          continue;
        }
        const routeAudit: RecordAudit = route.id ? (event) => audit({ ...event, routeId: route.id, requestedModel: route.requestedModel }) : audit;
        try {
          return await route.model.json(stage, messages, schema, routeAudit, beforeRequest);
        } catch (error) {
          if (routes.length === 1 || !(error instanceof ModelError) || !error.failover) throw error;
          lastError = error;
          route.reason = error.failover;
          // A bad answer does not mean this provider is unavailable for other stages.
          route.availableAt = error.failover === "format" ? 0 : Date.now() + Math.max(error.retryAfterMs,
            1000 * (error.failover === "quota" || error.failover === "unavailable" ?
              policy.quotaCooldownSeconds : policy.failureCooldownSeconds));
          await routeAudit({ stage, outcome: "provider_unavailable", data: {
            reason: error.failover,
            ...(route.availableAt && { availableAt: new Date(route.availableAt).toISOString() }),
          } });
        }
      }
      throw lastError ?? new ModelError(stage);
    },
  };
}

export function createEmbedder(config: ModelConfig) {
  return {
    key: createHash("sha256").update(JSON.stringify([
      config.baseUrl.replace(/\/+$/, ""), config.model,
    ])).digest("hex"),
    async encode(input: string[], audit: RecordAudit): Promise<number[][]> {
      const raw = await loggedRequest(config, "embeddings", { model: config.model, input },
        12_000, "embedding", audit);
      const parsed = embeddings.safeParse(raw);
      const values = parsed.success ? parsed.data.data.sort((a, b) => a.index - b.index) : [];
      if (values.length !== input.length || values.some(({ index, embedding }, position) =>
        index !== position || embedding.length !== values[0].embedding.length ||
        !embedding.some((value) => value !== 0))) {
        await audit({ stage: "embedding", outcome: "invalid" });
        throw new ModelError("embedding");
      }
      return values.map(({ embedding }) => embedding);
    },
  };
}

export type Embedder = ReturnType<typeof createEmbedder>;
