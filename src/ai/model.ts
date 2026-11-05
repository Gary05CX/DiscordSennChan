import { createHash } from "node:crypto";
import { z } from "zod";
import type { ModelConfig } from "../config.ts";
import type { Audit } from "../types.ts";

export type RecordAudit = (event: Audit) => Promise<void>;
export type Prompt = { role: "system" | "user"; content: string }[];

const completion = z.object({
  choices: z.array(z.object({
    finish_reason: z.string().nullish(),
    message: z.object({ content: z.string() }),
  })).nonempty(),
});

const embeddings = z.object({
  data: z.array(z.object({
    index: z.number().int().nonnegative(),
    embedding: z.array(z.number().finite()).min(1).max(16_000),
  })),
});

async function request(
  config: ModelConfig,
  endpoint: string,
  payload: Record<string, unknown>,
  timeout: number,
): Promise<unknown> {
  const headers = new Headers({ "content-type": "application/json" });
  if (config.apiKey) headers.set("authorization", `Bearer ${config.apiKey}`);
  const response = await fetch(`${config.baseUrl.replace(/\/+$/, "")}/${endpoint}`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeout),
    redirect: "error",
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`provider_http_${response.status}`);
  }
  return response.json();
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
    const outcome = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "failed";
    const code = error instanceof Error && /^provider_http_\d{3}$/.test(error.message)
      ? error.message : undefined;
    await audit({ stage, outcome, data: { code } });
    throw new ModelError(stage);
  }
  // Keep the provider's returned reasoning, usage and other fields in the audit only.
  await audit({ stage, outcome: "received", data: raw });
  return raw;
}

export class ModelError extends Error {}

export interface LanguageModel {
  json<T>(stage: string, messages: Prompt, schema: z.ZodType<T>, audit: RecordAudit): Promise<T>;
}

export function createLanguageModel(config: ModelConfig): LanguageModel {
  return {
    async json<T>(stage: string, messages: Prompt, schema: z.ZodType<T>, audit: RecordAudit) {
      const raw = await loggedRequest(config, "chat/completions", {
        model: config.model,
        messages,
        response_format: { type: "json_object" },
        stream: false,
        max_tokens: ["decide", "filter_input", "filter_output", "search_gate"].includes(stage)
          ? config.controlMaxTokens ?? 512 : config.maxOutputTokens ?? 2048,
        ...(config.effort && { reasoning_effort: config.effort }),
      }, 25_000, stage, audit);
      const parsed = completion.safeParse(raw);
      if (parsed.success) {
        const choice = parsed.data.choices[0];
        if (!choice.finish_reason || choice.finish_reason === "stop") {
          try {
            const result = schema.safeParse(JSON.parse(choice.message.content));
            if (result.success) return result.data;
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
          }
        }
      }
      await audit({ stage, outcome: "invalid" });
      throw new ModelError(stage);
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
