// Local-disk file storage for development and tests.
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { BlobInfo, BlobStore } from './types.js';

export class FsBlobStore implements BlobStore {
  constructor(private root: string) {}

  private path(key: string) {
    const p = resolve(this.root, key.replace(/\.\.+/g, '_'));
    if (!p.startsWith(resolve(this.root))) throw new Error('Bad file key');
    return p;
  }

  async put(key: string, body: Uint8Array, contentType: string, meta: Record<string, string> = {}) {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, body);
    await writeFile(p + '.meta.json', JSON.stringify({ contentType, meta, tags: {} }));
  }

  async get(key: string) {
    const info = await this.head(key);
    if (!info) return null;
    return { body: new Uint8Array(await readFile(this.path(key))), info };
  }

  async head(key: string): Promise<BlobInfo | null> {
    try {
      const p = this.path(key);
      const s = await stat(p);
      const m = JSON.parse(await readFile(p + '.meta.json', 'utf8'));
      return { contentType: m.contentType, size: s.size, tags: m.tags || {} };
    } catch { return null; }
  }

  async delete(key: string) {
    const p = this.path(key);
    await rm(p, { force: true });
    await rm(p + '.meta.json', { force: true });
  }

  /** Tests: pretend a malware scanner tagged the file. */
  async setTags(key: string, tags: Record<string, string>) {
    const p = this.path(key) + '.meta.json';
    const m = JSON.parse(await readFile(p, 'utf8'));
    m.tags = tags;
    await writeFile(p, JSON.stringify(m));
  }
}

export const defaultBlobRoot = (dataDir: string) => join(dataDir, 'files');
