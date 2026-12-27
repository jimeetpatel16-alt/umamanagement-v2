// Complete activity log: who did what, and when. Written only by the server
// (never through /api/data), so nobody can edit or delete history.
import type { AppEnv } from './env.js';
import type { Account } from './access.js';
import { randomUUID } from 'node:crypto';

// One collection per month (activity#2026-12) keeps reads fast as history grows.
export const ACTIVITY = 'activity';
export const activityCollection = (isoDate: string) => `${ACTIVITY}#${isoDate.slice(0, 7)}`;

export type ActivityEntry = {
  at: string;
  actorId: string;
  actorName: string;
  actorRole: string;
  action: string;          // e.g. create, update, delete, login, login_failed, approve, reject …
  entity: string;          // collection or area, e.g. drivers, auth, driverDocuments
  entityId: string;
  summary: string;         // one plain-English line
  companyIds: string[];    // lets Sub-Admins see activity for their companies only
  driverId?: string;
  ip?: string;
  changes?: Array<{ field: string; from: unknown; to: unknown }>;
};

const SKIP_FIELDS = new Set(['updatedAt', 'createdAt', 'photo', 'photos', 'image', 'signature', 'stops', 'records']);
const MAX_SHOWN = 300;

function short(v: unknown) {
  if (v === undefined) return null;
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s && s.length > MAX_SHOWN ? s.slice(0, MAX_SHOWN) + '…' : v;
}

/** Field-by-field differences (top level only; large or noisy fields skipped). */
export function diff(before: any, after: any) {
  const out: Array<{ field: string; from: unknown; to: unknown }> = [];
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  for (const k of keys) {
    if (SKIP_FIELDS.has(k) || /pin|password|secret|token/i.test(k)) continue;
    const a = before?.[k], b = after?.[k];
    if (JSON.stringify(a) !== JSON.stringify(b)) out.push({ field: k, from: short(a), to: short(b) });
    if (out.length >= 25) break;
  }
  return out;
}

export async function logActivity(env: AppEnv, actor: Partial<Account> | null, entry: Omit<ActivityEntry, 'at' | 'actorId' | 'actorName' | 'actorRole'> & { at?: string }) {
  const at = entry.at || env.clock().toISOString();
  const doc: ActivityEntry = {
    at, actorId: actor?.id || '', actorName: actor?.name || 'System', actorRole: actor?.role || 'system',
    ...entry, companyIds: entry.companyIds || [],
  };
  // Time-ordered ids keep the log in order.
  const id = `${at}_${randomUUID().slice(0, 8)}`;
  try { await env.store.put(activityCollection(at), id, doc, { createdAt: at }); } catch (e) { console.error('activity log write failed', e); }
}

/** Months (YYYY-MM) from `from` to `to`, newest first, at most `max`. */
export function monthsBetween(from: string, to: string, max = 24) {
  const out: string[] = [];
  let y = Number(to.slice(0, 4)), m = Number(to.slice(5, 7));
  const stop = from.slice(0, 7);
  while (out.length < max) {
    const key = `${y}-${String(m).padStart(2, '0')}`;
    out.push(key);
    if (key <= stop) break;
    m -= 1; if (m === 0) { m = 12; y -= 1; }
  }
  return out;
}
