// Private file storage (driver documents, oversized records).
// Files are never public: the app streams them to signed-in users who are
// allowed to see them.
export type BlobInfo = { contentType: string; size: number; tags: Record<string, string> };

export interface BlobStore {
  put(key: string, body: Uint8Array, contentType: string, meta?: Record<string, string>): Promise<void>;
  get(key: string): Promise<{ body: Uint8Array; info: BlobInfo } | null>;
  head(key: string): Promise<BlobInfo | null>;
  delete(key: string): Promise<void>;
}
