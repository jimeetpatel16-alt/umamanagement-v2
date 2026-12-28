// Store on Cloudflare D1, using the live site's existing `app_documents`
// table so all current records keep working. Two columns are added on first
// use (additive): expires_at for short-lived records (sessions, codes).
import type { Doc, PutOptions, Store } from '../store/types.js';
import { nowIso } from '../store/types.js';

type D1Result = { results?: any[]; meta?: { changes?: number } };
type D1Stmt = { bind(...v: unknown[]): D1Stmt; first<T = any>(): Promise<T | null>; all<T = any>(): Promise<{ results: T[] }>; run(): Promise<D1Result> };
export type D1Database = { prepare(sql: string): D1Stmt; batch(s: D1Stmt[]): Promise<D1Result[]>; exec(sql: string): Promise<unknown> };

const nowSec = () => Math.floor(Date.now() / 1000);
let schemaReady: Promise<void> | null = null;

export class D1Store implements Store {
  constructor(private db: D1Database) {}

  private ready() {
    if (!schemaReady) {
      schemaReady = (async () => {
        await this.db.prepare(`CREATE TABLE IF NOT EXISTS app_documents (collection TEXT NOT NULL, doc_id TEXT NOT NULL, data_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (collection, doc_id))`).run();
        const cols = (await this.db.prepare(`PRAGMA table_info(app_documents)`).all<{ name: string }>()).results.map((c) => c.name);
        if (!cols.includes('expires_at')) {
          try { await this.db.prepare(`ALTER TABLE app_documents ADD COLUMN expires_at INTEGER`).run(); }
          catch (e) { if (!/duplicate column/i.test(String(e))) throw e; }
        }
        await this.db.prepare(`CREATE INDEX IF NOT EXISTS app_documents_expiry_idx ON app_documents(expires_at) WHERE expires_at IS NOT NULL`).run();
      })().catch((e) => { schemaReady = null; throw e; });
    }
    return schemaReady;
  }

  private toDoc(r: any): Doc | null {
    if (!r) return null;
    if (r.expires_at && Number(r.expires_at) <= nowSec()) return null;
    let data: any;
    try { data = JSON.parse(r.data_json); } catch { return null; }
    return { id: String(r.doc_id), data, createdAt: String(r.created_at || ''), updatedAt: String(r.updated_at || '') };
  }

  async get(collection: string, id: string) {
    await this.ready();
    return this.toDoc(await this.db.prepare(`SELECT doc_id, data_json, created_at, updated_at, expires_at FROM app_documents WHERE collection=? AND doc_id=?`).bind(collection, id).first());
  }

  async list(collection: string) {
    await this.ready();
    const { results } = await this.db.prepare(`SELECT doc_id, data_json, created_at, updated_at, expires_at FROM app_documents WHERE collection=? AND (expires_at IS NULL OR expires_at>?) ORDER BY created_at ASC, doc_id ASC`).bind(collection, nowSec()).all();
    return results.map((r) => this.toDoc(r)).filter(Boolean) as Doc[];
  }

  async put(collection: string, id: string, data: any, opts: PutOptions = {}) {
    await this.ready();
    const ts = opts.updatedAt || nowIso();
    const created = opts.createdAt || ts;
    const json = JSON.stringify(data ?? null);
    const exp = opts.expiresAt ?? null;
    if (opts.ifNotExists) {
      // An expired leftover counts as absent.
      await this.db.prepare(`DELETE FROM app_documents WHERE collection=? AND doc_id=? AND expires_at IS NOT NULL AND expires_at<=?`).bind(collection, id, nowSec()).run();
      const r = await this.db.prepare(`INSERT INTO app_documents(collection, doc_id, data_json, created_at, updated_at, expires_at) VALUES(?,?,?,?,?,?) ON CONFLICT(collection, doc_id) DO NOTHING`).bind(collection, id, json, created, ts, exp).run();
      return (r.meta?.changes ?? 0) > 0;
    }
    if (opts.ifUpdatedAt !== undefined) {
      const r = await this.db.prepare(`UPDATE app_documents SET data_json=?, updated_at=?, expires_at=? WHERE collection=? AND doc_id=? AND updated_at=?`).bind(json, ts, exp, collection, id, opts.ifUpdatedAt).run();
      return (r.meta?.changes ?? 0) > 0;
    }
    await this.db.prepare(`INSERT INTO app_documents(collection, doc_id, data_json, created_at, updated_at, expires_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(collection, doc_id) DO UPDATE SET data_json=excluded.data_json, updated_at=excluded.updated_at, expires_at=excluded.expires_at`).bind(collection, id, json, created, ts, exp).run();
    return true;
  }

  async delete(collection: string, id: string) {
    await this.ready();
    await this.db.prepare(`DELETE FROM app_documents WHERE collection=? AND doc_id=?`).bind(collection, id).run();
  }

  async ping() {
    try { await this.ready(); await this.db.prepare('SELECT 1').first(); return true; } catch { return false; }
  }

  /** Remove expired sessions and codes (run by the scheduled job). */
  async purgeExpired() {
    await this.ready();
    const r = await this.db.prepare(`DELETE FROM app_documents WHERE expires_at IS NOT NULL AND expires_at<=?`).bind(nowSec()).run();
    return r.meta?.changes ?? 0;
  }

  /** Bring the live site's PIN logins (old app_auth_accounts table) across once. */
  async importLegacyLogins() {
    await this.ready();
    const done = await this.get('_meta', 'legacy-logins');
    if (done) return 0;
    let rows: any[] = [];
    try { rows = (await this.db.prepare(`SELECT staff_id, mobile_norm, pin_salt_hex, pin_hash_hex, active, created_at FROM app_auth_accounts`).all()).results; }
    catch { rows = []; } // table doesn't exist on a brand-new database
    let n = 0;
    for (const r of rows) {
      const ok = await this.put('_auth', String(r.staff_id), {
        mobileNorm: String(r.mobile_norm || ''), pinSalt: String(r.pin_salt_hex || ''), pinHash: String(r.pin_hash_hex || ''),
        active: Number(r.active) === 1 ? 1 : 0, failedAttempts: 0, lockedUntil: null,
      }, { createdAt: String(r.created_at || '') || undefined, ifNotExists: true });
      if (ok) n++;
    }
    await this.put('_meta', 'legacy-logins', { at: nowIso(), imported: n, found: rows.length });
    return n;
  }
}
