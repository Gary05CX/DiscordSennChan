import { databaseUrl } from "../src/config.ts";
import { PostgresStore } from "../src/db/store.ts";
import { Journal } from "../src/logging/journal.ts";

const directory = process.env.SPOOL_DIR;
if (!directory) throw new Error("Set SPOOL_DIR to the stopped bot's journal directory");
const store = new PostgresStore(databaseUrl());
try {
  await store.verify();
  const journal = new Journal(directory, (id, entry) => store.apply(id, entry));
  await journal.initialize();
  await journal.flush();
  console.log("Local journal replayed into PostgreSQL.");
} finally {
  await store.close();
}
