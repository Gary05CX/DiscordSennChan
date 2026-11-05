import { z } from "zod";

const snowflake = z.string().regex(/^\d{17,20}$/);
const optional = (value: string | undefined) => value?.trim() || undefined;
const url = z.string().url().refine((value) => {
  const parsed = new URL(value);
  return ["http:", "https:"].includes(parsed.protocol) &&
    !parsed.username && !parsed.password && !parsed.search && !parsed.hash;
}, "Expected an HTTP API root without credentials, query or fragment");

export interface ModelConfig {
  baseUrl: string;
  apiKey?: string;
  model: string;
  effort?: string;
  controlEffort?: string;
  reviewEffort?: string;
  maxOutputTokens?: number;
  controlMaxTokens?: number;
  reviewMaxTokens?: number;
  requestTimeoutMs?: number;
  maxAttempts?: number;
}

export const modelDefaults = {
  effort: "low", controlEffort: "none", reviewEffort: "low",
  maxOutputTokens: 4096, controlMaxTokens: 1024, reviewMaxTokens: 2048,
  requestTimeoutMs: 90_000, maxAttempts: 2,
} as const;

export interface PeerPolicy {
  ids: string[];
  maxTurnsPerHuman: number;
  cooldownSeconds: number;
  humanWindowSeconds: number;
}

export function peerPolicy(env = process.env): PeerPolicy {
  const ids = (optional(env.PEER_BOT_IDS) ?? "").split(",").map((id) => id.trim()).filter(Boolean);
  const integer = (name: string, fallback: number, min: number, max: number) =>
    setting(name, z.coerce.number().int().min(min).max(max), optional(env[name]) ?? String(fallback));
  return {
    ids: [...new Set(setting("PEER_BOT_IDS", z.array(snowflake), ids))],
    maxTurnsPerHuman: integer("PEER_MAX_TURNS_PER_HUMAN", 1, 0, 3),
    cooldownSeconds: integer("PEER_COOLDOWN_SECONDS", 60, 1, 3600),
    humanWindowSeconds: integer("PEER_HUMAN_WINDOW_SECONDS", 120, 1, 600),
  };
}

export class ConfigError extends Error {}

function setting<T>(name: string, schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ConfigError(`Set a valid ${name}`);
  return result.data;
}

function readModel(env: NodeJS.ProcessEnv, prefix: "LLM" | "EMBEDDING"): ModelConfig | undefined {
  const baseUrl = optional(env[`${prefix}_BASE_URL`]);
  const apiKey = optional(env[`${prefix}_API_KEY`]);
  const model = optional(env[`${prefix}_MODEL`]);
  const effort = optional(env[`${prefix}_EFFORT`]);
  if (!baseUrl && !model && !apiKey && !effort) return undefined;
  if (!baseUrl || !model || !url.safeParse(baseUrl).success) {
    throw new ConfigError(`Set valid ${prefix}_BASE_URL and ${prefix}_MODEL`);
  }
  return { baseUrl, apiKey, model, effort,
    ...(prefix === "LLM" && {
      effort: effort ?? modelDefaults.effort,
      controlEffort: optional(env.LLM_CONTROL_EFFORT) ?? modelDefaults.controlEffort,
      reviewEffort: optional(env.LLM_REVIEW_EFFORT) ?? modelDefaults.reviewEffort,
      maxOutputTokens: setting("LLM_MAX_OUTPUT_TOKENS", z.coerce.number().int().min(128).max(16384),
        optional(env.LLM_MAX_OUTPUT_TOKENS) ?? String(modelDefaults.maxOutputTokens)),
      controlMaxTokens: setting("LLM_CONTROL_MAX_TOKENS", z.coerce.number().int().min(128).max(8192),
        optional(env.LLM_CONTROL_MAX_TOKENS) ?? String(modelDefaults.controlMaxTokens)),
      reviewMaxTokens: setting("LLM_REVIEW_MAX_TOKENS", z.coerce.number().int().min(128).max(8192),
        optional(env.LLM_REVIEW_MAX_TOKENS) ?? String(modelDefaults.reviewMaxTokens)),
      requestTimeoutMs: setting("LLM_TIMEOUT_MS", z.coerce.number().int().min(5000).max(300000),
        optional(env.LLM_TIMEOUT_MS) ?? String(modelDefaults.requestTimeoutMs)),
      maxAttempts: setting("LLM_MAX_ATTEMPTS", z.coerce.number().int().min(1).max(2),
        optional(env.LLM_MAX_ATTEMPTS) ?? String(modelDefaults.maxAttempts)),
    }),
  };
}

export function databaseUrl(env = process.env): string {
  const value = optional(env.DATABASE_URL);
  const parsed = value ? URL.parse(value) : null;
  if (!value || !parsed || !["postgres:", "postgresql:"].includes(parsed.protocol) ||
      !value.includes("://") || parsed.pathname.length < 2 || parsed.hash) {
    throw new ConfigError("Set DATABASE_URL to a PostgreSQL URL with a database name");
  }
  return value;
}

export function discordCredentials(env = process.env) {
  const token = optional(env.DISCORD_TOKEN);
  if (!token) throw new ConfigError("Set DISCORD_TOKEN");
  return {
    token,
    applicationId: setting("DISCORD_APPLICATION_ID", snowflake.optional(), optional(env.DISCORD_APPLICATION_ID)),
    testGuildId: setting("DISCORD_TEST_GUILD_ID", snowflake.optional(), optional(env.DISCORD_TEST_GUILD_ID)),
  };
}

export function loadConfig(env = process.env) {
  const llm = readModel(env, "LLM");
  if (!llm) throw new ConfigError("Set LLM_BASE_URL and LLM_MODEL");
  return {
    discord: discordCredentials(env),
    databaseUrl: databaseUrl(env),
    llm,
    peers: peerPolicy(env),
    embedding: readModel(env, "EMBEDDING"),
    searxngUrl: setting("SEARXNG_URL", url.optional(), optional(env.SEARXNG_URL)),
    privacyPolicyUrl: setting("PRIVACY_POLICY_URL", url.optional(), optional(env.PRIVACY_POLICY_URL)),
    ocrEnabled: setting("OCR_ENABLED", z.enum(["true", "false"]).optional(), optional(env.OCR_ENABLED)) !== "false",
    spoolDir: optional(env.SPOOL_DIR) ?? ".state/inbox",
  };
}
