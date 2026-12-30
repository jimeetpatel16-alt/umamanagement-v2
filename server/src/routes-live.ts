// Live driver locations for the Live map.
// A driver presses "Start delivery" on their Route page: their phone sends its
// location every few seconds until they press "Delivery finished", which deletes
// it. Only the latest point is kept (never a history), and anything left behind
// for more than 3 hours is thrown away. Who can see it:
//   - Main Admins and Managers: every driver
//   - Admins / Sub-contractors: drivers in their companies
//   - Staff: only if they have the Routes page
// Customers never see it.
import type { AppEnv } from './env.js';
import { Account, staffPages, subadminScope } from './access.js';
import { currentAccount, fail, json, jsonBody } from './auth.js';
import { logActivity } from './activity.js';

const LIVE = 'liveLocations';
const MAX_AGE_MS = 3 * 60 * 60 * 1000;
const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);

async function canWatch(env: AppEnv, a: Account): Promise<null | ((driverId: string) => boolean)> {
  if (a.role === 'admin' || a.role === 'manager') return () => true;
  if (a.role === 'subadmin' && a.permissions.includes('drivers.view')) { const scope = await subadminScope(env, a); return (id) => scope.driverIds.has(id); }
  if (a.role === 'staff' && staffPages(a).includes('routes')) return () => true;
  return null;
}

export async function liveRoutes(request: Request, env: AppEnv, path: string, method: string) {
  if (!path.startsWith('/api/live')) return null;
  const account = await currentAccount(request, env);
  if (!account) return fail('Sign in required.', 401);
  const now = env.clock().getTime();

  if (path === '/api/live/me') {
    if (account.role !== 'driver' || !account.driverId) return fail('Only drivers share their location.', 403);
    const id = String(account.driverId);
    if (method === 'GET') {
      const doc = await env.store.get(LIVE, id);
      return json({ sharing: !!doc && now - Date.parse(doc.data.at) < MAX_AGE_MS, startedAt: doc?.data?.startedAt || null });
    }
    if (method === 'POST') {
      const b = await jsonBody(request);
      const lat = num(b?.lat), lng = num(b?.lng);
      if (lat === null || lng === null || lat < -90 || lat > 90 || lng < -180 || lng > 180) return fail('That location doesn\u2019t look right.');
      const prev = await env.store.get(LIVE, id);
      const driver = (await env.store.get('drivers', id))?.data;
      const at = env.clock().toISOString();
      const startedAt = prev && now - Date.parse(prev.data.at) < MAX_AGE_MS ? prev.data.startedAt : at;
      await env.store.put(LIVE, id, {
        driverId: id, name: String(driver?.name || account.name), vehicle: String(driver?.vehicleType || ''),
        lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6,
        accuracy: num(b?.accuracy), heading: num(b?.heading), speed: num(b?.speed), routeId: String(b?.routeId || '').slice(0, 80),
        at, startedAt,
      });
      if (!prev || startedAt === at) await logActivity(env, account, { action: 'update', entity: LIVE, entityId: id, summary: `${account.name} started sharing their location for a delivery`, companyIds: [] });
      return json({ ok: true, at });
    }
    if (method === 'DELETE') {
      if (await env.store.get(LIVE, id)) {
        await env.store.delete(LIVE, id);
        await logActivity(env, account, { action: 'update', entity: LIVE, entityId: id, summary: `${account.name} finished the delivery and stopped sharing their location`, companyIds: [] });
      }
      return json({ ok: true });
    }
    return null;
  }

  if (path === '/api/live' && method === 'GET') {
    const allowed = await canWatch(env, account);
    if (!allowed) return fail('You can\u2019t see the live map.', 403);
    const out: any[] = [];
    for (const d of await env.store.list(LIVE)) {
      if (now - Date.parse(d.data.at) > MAX_AGE_MS) { await env.store.delete(LIVE, d.id); continue; }
      if (!allowed(d.id)) continue;
      out.push({ ...d.data, ageSec: Math.max(0, Math.round((now - Date.parse(d.data.at)) / 1000)) });
    }
    out.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    return json({ drivers: out, serverTime: env.clock().toISOString() });
  }
  return null;
}
