import { z } from "zod";
import { dirname, join } from "node:path";
import { preset, providerNames } from "./ai/providers.ts";

const snowflake = z.string().regex(/^\d{17,20}$/);
const optional = (value: string | undefined) => value?.trim() || undefined;
const url = z.string().url().refine((value) => {
  const parsed = new URL(value);
  return ["http:", "https:"].includes(parsed.protocol) &&
    !parsed.username && !parsed.password && !parsed.search && !parsed.hash;
}, "Expected an HTTP API root without credentials, query or fragment");

export interface ModelConfig {
  routeId?: string;
  tokenParameter?: "max_tokens" | "max_completion_tokens";
  jsonMode?: boolean;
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

const positiveInt = (min: number, max: number) => z.number().int().min(min).max(max);
const nonempty = z.string().trim().min(1);
const providerName = z.enum(providerNames);
const modelTuning = z.object({
  effort: nonempty.optional(),
  controlEffort: nonempty.optional(),
  reviewEffort: nonempty.optional(),
  maxOutputTokens: positiveInt(128, 16384).optional(),
  controlMaxTokens: positiveInt(128, 8192).optional(),
  reviewMaxTokens: positiveInt(128, 8192).optional(),
  requestTimeoutMs: positiveInt(5000, 300000).optional(),
  maxAttempts: positiveInt(1, 2).optional(),
  tokenParameter: z.enum(["max_tokens", "max_completion_tokens"]).optional(),
  jsonMode: z.boolean().optional(),
}).strict();
const routeSchema = modelTuning.extend({
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/),
  provider: providerName.optional(),
  baseUrl: url.optional(),
  apiKeyEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/).optional(),
  model: nonempty,
});
const fileSchema = z.object({
  rememberAllowedUserIds: z.array(snowflake).default([]),
  llmProviders: z.array(routeSchema).max(5).optional(),
  modelDefaults: modelTuning.optional(),
  failover: z.object({
    quotaCooldownSeconds: positiveInt(1, 86_400).optional(),
    failureCooldownSeconds: positiveInt(1, 3600).optional(),
  }).strict().optional(),
  conversation: z.object({
    historyMessages: positiveInt(1, 50).optional(),
    memoryResults: positiveInt(1, 15).optional(),
    ocrAttachments: positiveInt(1, 5).optional(),
  }).strict().optional(),
}).strict();
export type FileConfig = z.infer<typeof fileSchema>;

export async function loadFileConfig(path?: string | URL): Promise<FileConfig> {
  const customPath = path === undefined ? optional(process.env.BOT_CONFIG_PATH) : undefined;
  const file = Bun.file(path ?? customPath ?? new URL("../config.json", import.meta.url));
  if (!(await file.exists())) {
    if (customPath) throw new ConfigError("BOT_CONFIG_PATH does not point to a readable configuration file");
    return { rememberAllowedUserIds: [] };
  }
  let value: unknown;
  try {
    value = JSON.parse(await file.text());
  } catch {
    throw new ConfigError("Set valid JSON in config.json");
  }
  const parsed = fileSchema.safeParse(value);
  if (!parsed.success) {
    const field = parsed.error.issues[0].path.join(".") || "root";
    throw new ConfigError(`Check config.json at ${field}: invalid value or unsupported field`);
  }
  return { ...parsed.data, rememberAllowedUserIds: [...new Set(parsed.data.rememberAllowedUserIds)] };
}

function setting<T>(name: string, schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ConfigError(`Set a valid ${name}`);
  return result.data;
}

function readModel(env: NodeJS.ProcessEnv, prefix: "LLM" | "EMBEDDING"): ModelConfig | undefined {
  const provider = setting(`${prefix}_PROVIDER`, providerName.optional(), optional(env[`${prefix}_PROVIDER`]));
  const known = preset(provider);
  const override = optional(env[`${prefix}_BASE_URL`]);
  const baseUrl = override ?? known?.baseUrl;
  const defaultKey = known?.keyEnv && (!override || override.replace(/\/+$/, "") === known.baseUrl);
  const apiKey = optional(env[`${prefix}_API_KEY`]) ?? (defaultKey ? optional(env[known.keyEnv!]) : undefined);
  const model = optional(env[`${prefix}_MODEL`]);
  const effort = optional(env[`${prefix}_EFFORT`]);
  if (!baseUrl && !model && !apiKey && !effort) return undefined;
  if (!baseUrl || !model || !url.safeParse(baseUrl).success) {
    throw new ConfigError(`Set ${prefix}_MODEL and either ${prefix}_PROVIDER or a valid ${prefix}_BASE_URL`);
  }
  if (defaultKey && !apiKey) throw new ConfigError(`Set ${prefix}_API_KEY or ${known.keyEnv}`);
  const defaultEffort = known ? "provider" : undefined;
  return { baseUrl, apiKey, model, effort, tokenParameter: known?.tokenParameter,
    ...(prefix === "LLM" && {
      routeId: provider ?? "legacy",
      effort: effort ?? defaultEffort ?? modelDefaults.effort,
      controlEffort: optional(env.LLM_CONTROL_EFFORT) ?? defaultEffort ?? modelDefaults.controlEffort,
      reviewEffort: optional(env.LLM_REVIEW_EFFORT) ?? defaultEffort ?? modelDefaults.reviewEffort,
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

export type DatabaseConfig = { driver: "postgres"; url: string } | { driver: "duckdb"; path: string };

export function databaseConfig(env = process.env): DatabaseConfig {
  const driver = setting("DATABASE_DRIVER", z.enum(["postgres", "duckdb"]),
    optional(env.DATABASE_DRIVER) ?? (optional(env.DATABASE_URL) ? "postgres" : "duckdb"));
  if (driver === "postgres") return { driver, url: databaseUrl(env) };
  const path = optional(env.DUCKDB_PATH) ?? join(dirname(optional(env.SPOOL_DIR) ?? ".state/inbox"), "bot.duckdb");
  if (path === ":memory:" || path.includes("\0")) throw new ConfigError("Set DUCKDB_PATH to a persistent local file");
  return { driver, path };
}

function chatRoutes(env: NodeJS.ProcessEnv, file: FileConfig): ModelConfig[] {
  if (!file.llmProviders?.length) {
    const llm = readModel(env, "LLM");
    if (!llm) throw new ConfigError("Set LLM_MODEL and LLM_PROVIDER (or LLM_BASE_URL), or configure llmProviders");
    return [{ ...llm, ...file.modelDefaults }];
  }
  const ids = new Set<string>();
  return file.llmProviders.map(({ id, provider, baseUrl: override, apiKeyEnv, model, ...tuning }) => {
    if (ids.has(id)) throw new ConfigError(`Duplicate llmProviders id: ${id}`);
    ids.add(id);
    const known = preset(provider);
    const baseUrl = override ?? known?.baseUrl;
    if (!baseUrl) throw new ConfigError(`Set provider or baseUrl for llmProviders route ${id}`);
    const keyName = apiKeyEnv ?? (baseUrl.replace(/\/+$/, "") === known?.baseUrl ? known?.keyEnv : undefined);
    const apiKey = keyName ? optional(env[keyName]) : undefined;
    if (keyName && !apiKey) throw new ConfigError(`Set ${keyName} for llmProviders route ${id}`);
    return { routeId: id, baseUrl, apiKey, model, effort: "provider", controlEffort: "provider",
      reviewEffort: "provider", tokenParameter: known?.tokenParameter, ...file.modelDefaults, ...tuning };
  });
}

export const conversationDefaults = { historyMessages: 20, memoryResults: 5, ocrAttachments: 2 };
export const failoverDefaults = { quotaCooldownSeconds: 300, failureCooldownSeconds: 30 };

export function loadConfig(env = process.env, file: FileConfig = { rememberAllowedUserIds: [] }) {
  return {
    discord: discordCredentials(env),
    database: databaseConfig(env),
    llmProviders: chatRoutes(env, file),
    failover: { ...failoverDefaults, ...file.failover },
    conversation: { ...conversationDefaults, ...file.conversation },
    peers: peerPolicy(env),
    embedding: readModel(env, "EMBEDDING"),
    memoryMinSimilarity: setting("MEMORY_MIN_SIMILARITY", z.coerce.number().min(0).max(1),
      optional(env.MEMORY_MIN_SIMILARITY) ?? "0.7"),
    searxngUrl: setting("SEARXNG_URL", url.optional(), optional(env.SEARXNG_URL)),
    privacyPolicyUrl: setting("PRIVACY_POLICY_URL", url.optional(), optional(env.PRIVACY_POLICY_URL)),
    ocrEnabled: setting("OCR_ENABLED", z.enum(["true", "false"]).optional(), optional(env.OCR_ENABLED)) !== "false",
    spoolDir: optional(env.SPOOL_DIR) ?? ".state/inbox",
  };
}
