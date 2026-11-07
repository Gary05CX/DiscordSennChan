import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ConfigError, databaseConfig, loadConfig, loadFileConfig } from "../src/config.ts";
import { userId } from "./fixtures.ts";

test("config.json accepts only Discord user ID strings and defaults to an empty allowlist", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "remember-config-"));
  const path = join(scratch, "config.json");
  try {
    expect(await loadFileConfig(path)).toEqual({ rememberAllowedUserIds: [] });
    await writeFile(path, "{}");
    expect(await loadFileConfig(path)).toEqual({ rememberAllowedUserIds: [] });
    await writeFile(path, JSON.stringify({ rememberAllowedUserIds: [userId, userId] }));
    expect(await loadFileConfig(path)).toEqual({ rememberAllowedUserIds: [userId] });
    for (const invalid of ["{", '{"rememberAllowedUserIds":[123]}',
      '{"rememberAllowedUserIds":["not-a-user-id"]}', '{"rememberAllowedUserIds":"everyone"}',
      '{"rememberAllowedUserIds":[],"allowEveryone":true}']) {
      await writeFile(path, invalid);
      await expect(loadFileConfig(path)).rejects.toBeInstanceOf(ConfigError);
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("local storage is the default and PostgreSQL remains selected by an existing URL", () => {
  const pg = "postgresql://user@localhost/db";
  expect(databaseConfig({})).toEqual({ driver: "duckdb", path: ".state/bot.duckdb" });
  expect(databaseConfig({ DATABASE_URL: pg })).toEqual({ driver: "postgres", url: pg });
  expect(databaseConfig({ DATABASE_URL: pg, DATABASE_DRIVER: "duckdb", SPOOL_DIR: "/data/inbox" }))
    .toEqual({ driver: "duckdb", path: "/data/bot.duckdb" });
  expect(() => databaseConfig({ DATABASE_DRIVER: "postgres" })).toThrow("DATABASE_URL");
  expect(() => databaseConfig({ DATABASE_DRIVER: "invalid" })).toThrow("DATABASE_DRIVER");
});

test("JSON routes resolve presets, validate keys, and support per-route overrides without forwarding preset secrets", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "provider-config-"));
  const path = join(scratch, "config.json");
  const env = { DISCORD_TOKEN: "fixture", OPENAI_API_KEY: "openai-fixture", DEEPSEEK_API_KEY: "deepseek-fixture" };
  try {
    await writeFile(path, JSON.stringify({
      modelDefaults: { maxAttempts: 1, maxOutputTokens: 2000 },
      failover: { quotaCooldownSeconds: 600 },
      conversation: { historyMessages: 12, memoryResults: 3 },
      llmProviders: [
        { id: "primary", provider: "openai", model: "first", maxOutputTokens: 3000 },
        { id: "backup", provider: "deepseek", baseUrl: "http://localhost:8000/v1", model: "second" },
      ],
    }));
    const file = await loadFileConfig(path);
    const config = loadConfig(env, file);
    expect(config.llmProviders).toMatchObject([
      { routeId: "primary", baseUrl: "https://api.openai.com/v1", apiKey: env.OPENAI_API_KEY, model: "first",
        tokenParameter: "max_completion_tokens", maxAttempts: 1, maxOutputTokens: 3000, controlEffort: "provider" },
      { routeId: "backup", baseUrl: "http://localhost:8000/v1", apiKey: undefined, model: "second",
        maxAttempts: 1, maxOutputTokens: 2000 },
    ]);
    expect(config.failover).toEqual({ quotaCooldownSeconds: 600, failureCooldownSeconds: 30 });
    expect(config.conversation).toEqual({ historyMessages: 12, memoryResults: 3, ocrAttachments: 2 });
    expect(() => loadConfig({ DISCORD_TOKEN: "fixture" }, file)).toThrow("OPENAI_API_KEY");
    expect(() => loadConfig(env, { ...file, llmProviders: [file.llmProviders![0], file.llmProviders![0]] }))
      .toThrow("Duplicate llmProviders id");
    await writeFile(path, '{"llmProviders":[{"id":"a","provider":"openai","model":"one","apiKey":"not-allowed"}]}');
    await expect(loadFileConfig(path)).rejects.toBeInstanceOf(ConfigError);
    expect(loadConfig({ ...env, LLM_PROVIDER: "ollama", LLM_MODEL: "local-model",
      EMBEDDING_PROVIDER: "openai", EMBEDDING_MODEL: "embedding-model" }))
      .toMatchObject({ llmProviders: [{ baseUrl: "http://127.0.0.1:11434/v1" }],
        embedding: { baseUrl: "https://api.openai.com/v1", apiKey: env.OPENAI_API_KEY } });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
