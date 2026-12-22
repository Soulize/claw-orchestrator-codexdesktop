import { stat } from 'node:fs/promises';
import type { Detail, Entry, LocalItem } from './history.js';

const MAX_BYTES = 16 * 1024 * 1024;
const MAX_PAGES = 64;
const TTL = 30_000;

interface Page {
  detail: Detail;
  expires: number;
  bytes: number;
}

/** Shares concurrent reads, but never replays a running session or a failed read. */
export class DetailCache {
  private readonly pages = new Map<string, Page>();
  private readonly loading = new Map<string, Promise<Detail>>();
  private bytes = 0;
  private generation = 0;

  clear() {
    this.generation++;
    this.pages.clear();
    this.bytes = 0;
  }

  async read(
    entry: Entry,
    source: LocalItem | undefined,
    cursor: string | undefined,
    native: boolean,
    load: () => Promise<Detail>,
  ): Promise<Detail> {
    const generation = this.generation;
    const stable = !entry.managed && entry.state !== 'active' && entry.state !== 'waiting' ? source?.path : undefined;
    // A growing rollout invalidates the page even between two overview refreshes.
    const file = stable ? await stat(stable).catch(() => undefined) : undefined;
    const id = JSON.stringify([
      generation,
      entry.key,
      cursor,
      native,
      entry.updated,
      entry.state,
      source?.path,
      file?.ino,
      file?.size,
      file?.mtimeMs,
    ]);
    const cached = this.pages.get(id);
    if (cached) {
      this.pages.delete(id);
      if (cached.expires > Date.now()) {
        this.pages.set(id, cached);
        return cached.detail;
      }
      this.bytes -= cached.bytes;
    }
    const pending = this.loading.get(id);
    if (pending) return pending;
    const read = load()
      .then((detail) => {
        if (file && generation === this.generation && !detail.warning && detail.items.length) {
          const bytes = Buffer.byteLength(JSON.stringify(detail));
          if (bytes <= MAX_BYTES) {
            while (this.pages.size >= MAX_PAGES || this.bytes + bytes > MAX_BYTES) {
              const oldest = this.pages.keys().next().value!;
              this.bytes -= this.pages.get(oldest)!.bytes;
              this.pages.delete(oldest);
            }
            this.pages.set(id, { detail, bytes, expires: Date.now() + TTL });
            this.bytes += bytes;
          }
        }
        return detail;
      })
      .finally(() => {
        this.loading.delete(id);
      });
    this.loading.set(id, read);
    return read;
  }
}
