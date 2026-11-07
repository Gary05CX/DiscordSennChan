import { ConfigError, loadConfig, loadFileConfig } from "../src/config.ts";

try {
  const config = loadConfig(process.env, await loadFileConfig());
  console.log(JSON.stringify({
    database: config.database.driver,
    chatRoutes: config.llmProviders.map(({ routeId, model }) => ({ id: routeId, model })),
    embedding: config.embedding?.model ?? null,
    search: Boolean(config.searxngUrl),
    ocr: config.ocrEnabled,
  }, null, 2));
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
