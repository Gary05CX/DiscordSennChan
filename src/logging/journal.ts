import { mkdir, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { JournalEntry } from "../types.ts";

const spoolFile = /^\d{16}-([0-9a-f-]{36})\.json$/;
const maxBytes = 256 * 1024 * 1024;
const reservedBytes = 16 * 1024 * 1024;

export class JournalError extends Error {}

export class Journal {
  private queue: string[] = [];
  private lastOrder = 0;
  private bytes = 0;
  private writing: Promise<unknown> = Promise.resolve();
  private flushing?: Promise<void>;
  private readonly confirmations = new Map<string, () => void>();

  constructor(
    readonly directory: string,
    private readonly apply: (id: string, entry: JournalEntry) => Promise<void>,
  ) {}

  async initialize() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    for (const filename of (await readdir(this.directory)).sort()) {
      if (filename.endsWith(".tmp") && spoolFile.test(filename.slice(0, -4))) {
        await unlink(join(this.directory, filename));
      } else if (spoolFile.test(filename)) {
        this.queue.push(filename);
        this.bytes += (await stat(join(this.directory, filename))).size;
        this.lastOrder = Number(filename.slice(0, 16));
      }
    }
  }

  private enqueue(entry: JournalEntry, confirmed?: () => void) {
    const result = this.writing.then(async () => {
      const body = JSON.stringify(entry);
      const size = Buffer.byteLength(body);
      const limit = confirmed ? maxBytes : maxBytes - reservedBytes;
      if (this.bytes + size > limit) throw new JournalError("journal_full");
      this.lastOrder = Math.max(Date.now() * 1000, this.lastOrder + 1);
      const id = crypto.randomUUID();
      const name = `${String(this.lastOrder).padStart(16, "0")}-${id}.json`;
      const file = join(this.directory, name);
      const pending = `${file}.tmp`;
      try {
        const handle = await open(pending, "wx", 0o600);
        try {
          await handle.writeFile(body);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(pending, file);
        const directory = await open(this.directory, "r");
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      } catch {
        throw new JournalError("journal_write_failed");
      }
      if (confirmed) this.confirmations.set(name, confirmed);
      this.bytes += size;
      this.queue.push(name);
    });
    this.writing = result.catch(() => {});
    return result;
  }

  append(entry: JournalEntry) {
    return this.enqueue(entry);
  }

  async commit(entry: JournalEntry) {
    const { promise, resolve } = Promise.withResolvers<void>();
    await this.enqueue(entry, resolve);
    await promise;
  }

  flush() {
    if (!this.flushing) {
      this.flushing = this.drain().finally(() => { this.flushing = undefined; });
    }
    return this.flushing;
  }

  private async drain() {
    while (this.queue.length) {
      const name = this.queue[0];
      const id = spoolFile.exec(name)![1];
      const file = join(this.directory, name);
      let body: Buffer;
      let entry: JournalEntry;
      try {
        body = await readFile(file);
        entry = JSON.parse(body.toString());
      } catch {
        throw new JournalError("journal_read_failed");
      }
      await this.apply(id, entry);
      try {
        await unlink(file);
      } catch {
        throw new JournalError("journal_remove_failed");
      }
      this.queue.shift();
      this.bytes -= body.length;
      this.confirmations.get(name)?.();
      this.confirmations.delete(name);
    }
  }

  async written() { await this.writing; }
}
