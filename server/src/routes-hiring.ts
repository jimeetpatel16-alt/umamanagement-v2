// Hiring calls: the customer service team logs every person they talk to about
// a driver or labour job — their number, what they were told, where they want
// to work and any notes. Kept in its own store (never through /api/data):
//   - Customer service logins add calls, see the call list and edit their own calls
//   - Main Admins see and change everything, and can delete calls
// Nobody else sees them.
import type { AppEnv } from './env.js';
import { Account } from './access.js';
import { clientIp, currentAccount, fail, json, jsonBody } from './auth.js';
import { logActivity } from './activity.js';

export const HIRING = 'hiringCalls';
export const STATES = ['NSW', 'VIC', 'QLD', 'WA', 'SA', 'TAS', 'ACT', 'NT'];
export const TOLD = ['pay', 'hours', 'vehicle', 'documents', 'location', 'start', 'training'];
export const OUTCOMES = ['interested', 'callback', 'not_interested', 'no_answer', 'sent_application', 'hired'];
const ROLES_FOR = ['driver', 'labour', 'both'];

const canUse = (a: Account) => a.role === 'admin' || a.role === 'support';
const text = (v: unknown, max: number) => String(v ?? '').replace(/\r/g, '').trim().slice(0, max);

/** Australian numbers in one shape so the same person is found again: 04xx xxx xxx → 04xxxxxxxx, +614… → 04… */
export function normPhone(v: unknown) {
  let d = String(v ?? '').replace(/[^\d+]/g, '');
  if (d.startsWith('+61')) d = '0' + d.slice(3);
  else if (d.startsWith('61') && d.length === 11) d = '0' + d.slice(2);
  return d.replace(/\+/g, '');
}

function validate(body: any): { value?: Record<string, unknown>; error?: string } {
  const phone = normPhone(body?.phone);
  if (!/^0\d{9}$/.test(phone)) return { error: 'Enter the phone number with 10 digits, like 0412 345 678.' };
  const state = text(body?.state, 3).toUpperCase();
  if (!STATES.includes(state)) return { error: 'Choose the state they want to work in.' };
  const city = text(body?.city, 60);
  if (city.length < 2) return { error: 'Enter the city or suburb they want to work in.' };
  const role = ROLES_FOR.includes(body?.role) ? body.role : 'driver';
  const outcome = OUTCOMES.includes(body?.outcome) ? body.outcome : 'interested';
  const told = Array.isArray(body?.told) ? [...new Set(body.told.map(String).filter((t: string) => TOLD.includes(t)))] : [];
  const callbackOn = /^\d{4}-\d{2}-\d{2}$/.test(String(body?.callbackOn || '')) ? String(body.callbackOn) : '';
  return {
    value: {
      phone, name: text(body?.name, 80), role, state, city, told,
      toldDetails: text(body?.toldDetails, 2000), notes: text(body?.notes, 4000), outcome, callbackOn,
      vehicle: text(body?.vehicle, 40), source: text(body?.source, 60),
    },
  };
}

const view = (doc: { id: string; data: any }) => ({ id: doc.id, ...doc.data });

export async function hiringRoutes(request: Request, env: AppEnv, path: string, method: string) {
  if (!path.startsWith('/api/hiring-calls')) return null;
  const account = await currentAccount(request, env);
  if (!account) return fail('Sign in required.', 401);
  if (!canUse(account)) return fail('Only customer service and Main Admins can see hiring calls.', 403);
  const url = new URL(request.url);

  if (path === '/api/hiring-calls' && method === 'GET') {
    const from = url.searchParams.get('from') || '', to = url.searchParams.get('to') || '';
    const calls = (await env.store.list(HIRING)).map(view)
      .filter((c: any) => (!from || String(c.calledAt).slice(0, 10) >= from) && (!to || String(c.calledAt).slice(0, 10) <= to))
      .sort((a: any, b: any) => String(b.calledAt).localeCompare(String(a.calledAt)));
    const team = (await env.store.list('staff')).filter((s) => String(s.data?.role || '').toLowerCase() === 'support').map((s) => ({ id: s.id, name: String(s.data?.name || '') }));
    return json({ calls, team, me: account.id, canDelete: account.role === 'admin' });
  }

  // Has anyone talked to this number before?
  if (path === '/api/hiring-calls/check' && method === 'GET') {
    const phone = normPhone(url.searchParams.get('phone'));
    if (!/^0\d{9}$/.test(phone)) return json({ calls: [] });
    const calls = (await env.store.list(HIRING)).map(view).filter((c: any) => c.phone === phone)
      .sort((a: any, b: any) => String(b.calledAt).localeCompare(String(a.calledAt)));
    return json({ calls: calls.map((c: any) => ({ id: c.id, name: c.name, calledAt: c.calledAt, byName: c.byName, outcome: c.outcome, city: c.city, state: c.state })) });
  }

  if (path === '/api/hiring-calls' && method === 'POST') {
    const v = validate(await jsonBody(request));
    if (v.error) return fail(v.error);
    const at = env.clock().toISOString();
    const id = `${at.slice(0, 10)}_${crypto.randomUUID().slice(0, 8)}`;
    const doc = { ...v.value, calledAt: at, byId: account.id, byName: account.name, updatedAt: at, updatedBy: account.name };
    await env.store.put(HIRING, id, doc, { createdAt: at });
    await logActivity(env, account, { action: 'create', entity: HIRING, entityId: id, summary: `${account.name} logged a hiring call with ${v.value!.name || v.value!.phone} (${v.value!.city}, ${v.value!.state})`, companyIds: [], ip: clientIp(request) });
    return json({ id, ...doc }, 201);
  }

  const m = path.match(/^\/api\/hiring-calls\/([A-Za-z0-9_.:-]{1,80})$/);
  if (m) {
    const doc = await env.store.get(HIRING, m[1]);
    if (!doc) return fail('That call isn\u2019t in the list any more.', 404);
    const mine = doc.data?.byId === account.id;
    if (method === 'PUT') {
      if (account.role !== 'admin' && !mine) return fail('You can only change calls you logged. Ask a Main Admin to change this one.', 403);
      const v = validate(await jsonBody(request));
      if (v.error) return fail(v.error);
      const at = env.clock().toISOString();
      const next = { ...doc.data, ...v.value, updatedAt: at, updatedBy: account.name };
      await env.store.put(HIRING, m[1], next);
      await logActivity(env, account, { action: 'update', entity: HIRING, entityId: m[1], summary: `${account.name} updated the hiring call with ${next.name || next.phone}`, companyIds: [], ip: clientIp(request) });
      return json({ id: m[1], ...next });
    }
    if (method === 'DELETE') {
      if (account.role !== 'admin') return fail('Only a Main Admin can delete a hiring call.', 403);
      await env.store.delete(HIRING, m[1]);
      await logActivity(env, account, { action: 'delete', entity: HIRING, entityId: m[1], summary: `${account.name} deleted the hiring call with ${doc.data?.name || doc.data?.phone}`, companyIds: [], ip: clientIp(request) });
      return json({ ok: true });
    }
  }
  return null;
}
