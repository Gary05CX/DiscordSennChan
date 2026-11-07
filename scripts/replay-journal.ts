import { databaseConfig } from "../src/config.ts";
import { openStore } from "../src/db/open.ts";
import { Journal } from "../src/logging/journal.ts";

const directory = process.env.SPOOL_DIR;
if (!directory) throw new Error("Set SPOOL_DIR to the stopped bot's journal directory");
const store = await openStore(databaseConfig());
try {
  await store.verify();
  const journal = new Journal(directory, (id, entry) => store.apply(id, entry));
  await journal.initialize();
  await journal.flush();
  console.log("Local journal replayed into the configured database.");
} finally {
  await store.close();
}
