// Private files on Cloudflare R2 (the live site's uma-management-private bucket).
import type { BlobInfo, BlobStore } from '../blobs/types.js';

type R2Object = { size: number; httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string>; arrayBuffer(): Promise<ArrayBuffer> };
export type R2Bucket = {
  put(key: string, body: Uint8Array, opts?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> }): Promise<unknown>;
  get(key: string): Promise<R2Object | null>;
  head(key: string): Promise<Omit<R2Object, 'arrayBuffer'> | null>;
  delete(key: string): Promise<void>;
};
const info = (o: Omit<R2Object, 'arrayBuffer'>): BlobInfo => ({ contentType: o.httpMetadata?.contentType || 'application/octet-stream', size: o.size, tags: o.customMetadata || {} });

export class R2BlobStore implements BlobStore {
  constructor(private bucket: R2Bucket, private prefix = 'app/') {}
  async put(key: string, body: Uint8Array, contentType: string, meta: Record<string, string> = {}) {
    await this.bucket.put(this.prefix + key, body, { httpMetadata: { contentType }, customMetadata: meta });
  }
  async get(key: string) {
    const o = await this.bucket.get(this.prefix + key);
    return o ? { body: new Uint8Array(await o.arrayBuffer()), info: info(o) } : null;
  }
  async head(key: string) { const o = await this.bucket.head(this.prefix + key); return o ? info(o) : null; }
  async delete(key: string) { await this.bucket.delete(this.prefix + key); }
}
