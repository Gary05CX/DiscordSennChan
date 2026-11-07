import type { DatabaseConfig } from "../config.ts";
import { latestDuckMigration, openDuckDatabase } from "./duckdb.ts";
import { migrate } from "./migrate.ts";
import { PostgresStore, Store } from "./store.ts";

export async function openStore(config: DatabaseConfig): Promise<Store> {
  if (config.driver === "postgres") return new PostgresStore(config.url);
  const database = await openDuckDatabase(config.path);
  try {
    await database.migrate();
    return new Store(database, latestDuckMigration);
  } catch (error) {
    await database.close();
    throw error;
  }
}

export async function migrateDatabase(config: DatabaseConfig) {
  if (config.driver === "postgres") await migrate(config.url);
  else await (await openStore(config)).close();
}
