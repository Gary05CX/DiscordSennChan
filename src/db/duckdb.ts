import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { ConfigError } from "../config.ts";
import { queryWith, type Database, type Query } from "./query.ts";

const migrations = [[1, new URL("./duckdb/001-initial.sql", import.meta.url)]] as const;
export const latestDuckMigration = migrations.at(-1)![0];

export async function openDuckDatabase(path: string) {
  // Load the native driver only when DuckDB is selected.
  const { DuckDBInstance, listValue, LIST, VARCHAR } = await import("@duckdb/node-api").catch(() => {
    throw new ConfigError("The DuckDB driver could not load on this platform. Reinstall dependencies or select PostgreSQL.");
  });
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const instance = await DuckDBInstance.create(path, { threads: "2", autoinstall_known_extensions: "false" }).catch(() => {
    throw new ConfigError("Cannot open DuckDB. Check DUCKDB_PATH, file permissions, and whether another process is using the file.");
  });
  const connection = await instance.connect().catch((error: unknown) => {
    instance.closeSync();
    throw error;
  });
  // A single queue ensures that independent reads and writes cannot run inside
  // another operation's transaction. DuckDB also locks the file across processes.
  let tail: Promise<unknown> = Promise.resolve();
  function schedule<T>(run: () => Promise<T>): Promise<T> {
    const task = tail.then(run);
    tail = task.catch(() => {});
    return task;
  }
  const read: Parameters<typeof queryWith>[0] = async (text, values) => {
    if (!values.length) return (await connection.runAndReadAll(text)).getRowObjectsJS();
    const prepared = await connection.prepare(text);
    try {
      for (const [index, value] of values.entries()) {
        if (Array.isArray(value)) prepared.bindValue(index + 1, listValue(value), LIST(VARCHAR));
        else prepared.bindValue(index + 1, value);
      }
      return (await prepared.runAndReadAll()).getRowObjectsJS();
    } finally {
      prepared.destroySync();
    }
  };
  const query = queryWith(read);
  const run = (text: string) => connection.run(text);
  const database = {
    driver: "duckdb",
    query: queryWith((text, values) => schedule(() => read(text, values))),
    transaction<T>(work: (tx: Query) => Promise<T>): Promise<T> {
      return schedule(async () => {
        await run("BEGIN");
        try {
          const result = await work(query);
          await run("COMMIT");
          return result;
        } catch (error) {
          await run("ROLLBACK").catch(() => {});
          throw error;
        }
      });
    },
    close: () => schedule(async () => {
      connection.closeSync();
      instance.closeSync();
    }),
    async migrate() {
      await database.transaction(async (tx) => {
        await run("CREATE TABLE IF NOT EXISTS bot_migrations (version INTEGER PRIMARY KEY)");
        const applied = await tx<{ version: number }[]>`SELECT version FROM bot_migrations`;
        if (applied.some(({ version }) => version > latestDuckMigration)) {
          throw new ConfigError("This DuckDB file was created by a newer version of the bot");
        }
        for (const [version, sql] of migrations) {
          if (applied.some((row) => row.version === version)) continue;
          await run(await Bun.file(sql).text());
          await tx`INSERT INTO bot_migrations VALUES (${version})`;
        }
      });
    },
  } satisfies Database & { migrate(): Promise<void> };
  return database;
}
