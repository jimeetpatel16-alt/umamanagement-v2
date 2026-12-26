// Document storage used by the whole app.
//
// Everything the app keeps is a JSON document identified by (collection, id),
// exactly like the old Cloudflare D1 `app_documents` table. Login details and
// sessions live in internal collections (names starting with "_") that the
// public /api/data routes never expose.

export type Doc = { id: string; data: any; createdAt: string; updatedAt: string };

export type PutOptions = {
  /** Creation time to record when the document is new (an existing document keeps its own). */
  createdAt?: string;
  updatedAt?: string;
  /** Unix time (seconds) after which the store may delete the document. */
  expiresAt?: number;
  /** Only write when no document with this id exists yet. Returns false if one did. */
  ifNotExists?: boolean;
  /** Only write when the stored document's updatedAt equals this value (optimistic lock). */
  ifUpdatedAt?: string;
};

export interface Store {
  get(collection: string, id: string): Promise<Doc | null>;
  /** All documents in a collection, oldest first. */
  list(collection: string): Promise<Doc[]>;
  /** Create or replace a document. Resolves false only when a condition in opts failed. */
  put(collection: string, id: string, data: any, opts?: PutOptions): Promise<boolean>;
  delete(collection: string, id: string): Promise<void>;
  /** Connectivity check for /api/health. */
  ping(): Promise<boolean>;
}

export const nowIso = () => new Date().toISOString();

export function isExpired(expiresAt?: number) {
  return typeof expiresAt === 'number' && expiresAt > 0 && expiresAt * 1000 <= Date.now();
}
