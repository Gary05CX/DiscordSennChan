import postgres from "postgres";

const migrations = [
  [1, new URL("./migrations/001-initial.sql", import.meta.url)],
  [2, new URL("./migrations/002-channel-installation-events.sql", import.meta.url)],
  [3, new URL("./migrations/003-thinking-replies.sql", import.meta.url)],
  [4, new URL("./migrations/004-relational-audit.sql", import.meta.url)],
  [5, new URL("./migrations/005-wide-turn-log.sql", import.meta.url)],
  [6, new URL("./migrations/006-command-log.sql", import.meta.url)],
  [7, new URL("./migrations/007-peer-conversations.sql", import.meta.url)],
  [8, new URL("./migrations/008-manual-memory.sql", import.meta.url)],
  [9, new URL("./migrations/009-dm-memory.sql", import.meta.url)],
  [10, new URL("./migrations/010-model-routes.sql", import.meta.url)],
] as const;

export const latestMigration = migrations.at(-1)![0];

export async function migrate(url: string) {
  const sql = postgres(url, { max: 1, connect_timeout: 5 });
  try {
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(471938205)`;
      await tx`CREATE TABLE IF NOT EXISTS bot_migrations (version integer PRIMARY KEY)`;
      await tx`SELECT 'vector'::regtype`;
      const applied = await tx<{ version: number }[]>`SELECT version FROM bot_migrations`;
      for (const [version, path] of migrations) {
        if (applied.some((row) => row.version === version)) continue;
        await tx.unsafe(await Bun.file(path).text()).simple();
        await tx`INSERT INTO bot_migrations (version) VALUES (${version})`;
      }
    });
  } finally {
    await sql.end();
  }
}
