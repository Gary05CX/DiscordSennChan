import { databaseUrl } from "../src/config.ts";
import { migrate } from "../src/db/migrate.ts";

await migrate(databaseUrl());
console.log("PostgreSQL migrations applied.");
