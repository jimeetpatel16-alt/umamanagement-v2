// GET /api/activity — the activity log with filters.
// Main Admins see everything; Sub-Admins only activity for their companies
// (and their own actions); Managers see everything except sign-in events of others.
import type { AppEnv } from './env.js';
import { currentAccount, fail, json } from './auth.js';
import { activityCollection, monthsBetween } from './activity.js';

export async function activityRoutes(request: Request, env: AppEnv, path: string, method: string) {
  if (path !== '/api/activity' || method !== 'GET') return null;
  const account = await currentAccount(request, env);
  if (!account) return fail('Sign in required.', 401);
  if (!['admin', 'manager', 'subadmin'].includes(account.role)) return fail('You do not have access to the activity log.', 403);
  const q = new URL(request.url).searchParams;
  const today = env.clock().toISOString().slice(0, 10);
  const to = /^\d{4}-\d{2}-\d{2}$/.test(q.get('to') || '') ? q.get('to')! : today;
  const fromDefault = new Date(Date.parse(to) - 30 * 86400_000).toISOString().slice(0, 10);
  const from = /^\d{4}-\d{2}-\d{2}$/.test(q.get('from') || '') ? q.get('from')! : fromDefault;
  const limit = Math.min(2000, Math.max(1, Number(q.get('limit')) || 500));
  const actor = q.get('actor') || '', action = q.get('action') || '', entity = q.get('entity') || '', company = q.get('companyId') || '', driver = q.get('driverId') || '';
  const text = (q.get('q') || '').toLowerCase().trim();
  const mine = new Set(account.companyIds);
  const rows: any[] = [];
  for (const month of monthsBetween(from, to)) {
    const list = await env.store.list(activityCollection(month + '-01'));
    for (const r of list) {
      const e = r.data;
      const day = String(e.at).slice(0, 10);
      if (day < from || day > to) continue;
      if (account.role === 'subadmin' && e.actorId !== account.id && !(e.companyIds || []).some((c: string) => mine.has(c))) continue;
      if (account.role === 'manager' && e.entity === 'auth' && e.actorId !== account.id && !['login_failed', 'account_locked'].includes(e.action)) continue;
      if (actor && e.actorId !== actor) continue;
      if (action && e.action !== action) continue;
      if (entity && e.entity !== entity) continue;
      if (company && !(e.companyIds || []).includes(company)) continue;
      if (driver && e.driverId !== driver && e.entityId !== driver) continue;
      if (text && !`${e.summary} ${e.actorName} ${e.entity} ${e.action}`.toLowerCase().includes(text)) continue;
      rows.push({ id: r.id, ...e });
    }
  }
  rows.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  return json({ entries: rows.slice(0, limit), total: rows.length, from, to });
}
