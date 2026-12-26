// In-memory store for local development and tests. With a file path it also
// keeps a copy on disk (written shortly after each change) so data survives a
// restart of `npm run dev`. Production uses DynamoStore.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Doc, PutOptions, Store, isExpired, nowIso } from './types.js';

type Row = Doc & { expiresAt?: number };

export class MemoryStore implements Store {
  private data = new Map<string, Map<string, Row>>();
  private timer: NodeJS.Timeout | null = null;

  constructor(private file?: string) {
    if (file && existsSync(file)) {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, Row[]>;
      for (const [c, rows] of Object.entries(raw)) this.data.set(c, new Map(rows.map((r) => [r.id, r])));
    }
  }

  private col(c: string) {
    let m = this.data.get(c);
    if (!m) { m = new Map(); this.data.set(c, m); }
    return m;
  }

  private persist() {
    if (!this.file || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const out: Record<string, Row[]> = {};
      for (const [c, m] of this.data) out[c] = [...m.values()];
      mkdirSync(dirname(this.file!), { recursive: true });
      writeFileSync(this.file! + '.tmp', JSON.stringify(out));
      renameSync(this.file! + '.tmp', this.file!);
    }, 150);
  }

  async get(collection: string, id: string) {
    const row = this.col(collection).get(id);
    if (!row || isExpired(row.expiresAt)) return null;
    return clone(row);
  }

  async list(collection: string) {
    return [...this.col(collection).values()].filter((r) => !isExpired(r.expiresAt))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map(clone);
  }

  async put(collection: string, id: string, data: any, opts: PutOptions = {}) {
    const m = this.col(collection);
    const existing = m.get(id);
    const live = existing && !isExpired(existing.expiresAt) ? existing : undefined;
    if (opts.ifNotExists && live) return false;
    if (opts.ifUpdatedAt !== undefined && (!live || live.updatedAt !== opts.ifUpdatedAt)) return false;
    const ts = nowIso();
    m.set(id, { id, data: JSON.parse(JSON.stringify(data)), createdAt: live?.createdAt || opts.createdAt || ts, updatedAt: opts.updatedAt || ts, expiresAt: opts.expiresAt });
    this.persist();
    return true;
  }

  async delete(collection: string, id: string) {
    this.col(collection).delete(id);
    this.persist();
  }

  async ping() { return true; }
}

function clone(r: Row): Doc {
  return { id: r.id, data: JSON.parse(JSON.stringify(r.data)), createdAt: r.createdAt, updatedAt: r.updatedAt };
}
