import { databaseConfig } from "../src/config.ts";
import { migrateDatabase } from "../src/db/open.ts";

const database = databaseConfig();
await migrateDatabase(database);
console.log(`${database.driver === "duckdb" ? "DuckDB" : "PostgreSQL"} migrations applied.`);
