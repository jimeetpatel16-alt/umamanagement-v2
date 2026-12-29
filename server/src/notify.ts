// Notifications: in the app (bell), by email (Resend) and optionally by SMS
// (Amazon SNS). Who gets what is decided here; each person can turn email/SMS
// off per type on their My Account page, and Main Admins set the defaults.
import type { AppEnv } from './env.js';
import { sendEmail } from './email.js';
import { safeAccount, Account, can } from './access.js';
import { randomUUID } from 'node:crypto';

export const notificationsCollection = (staffId: string) => `notifications#${staffId}`;

export const EVENT_TYPES: Record<string, { label: string; email: boolean; sms: boolean; severity: 'info' | 'warning' | 'critical' }> = {
  driver_registered: { label: 'A new driver registers', email: true, sms: false, severity: 'info' },
  application_submitted: { label: 'A driver submits their application', email: true, sms: false, severity: 'info' },
  document_uploaded: { label: 'A driver uploads a document', email: false, sms: false, severity: 'info' },
  document_approved: { label: 'A document is approved', email: true, sms: false, severity: 'info' },
  document_rejected: { label: 'A document is rejected', email: true, sms: true, severity: 'warning' },
  document_expiring: { label: 'A document is about to expire', email: true, sms: true, severity: 'warning' },
  document_expired: { label: 'A document has expired', email: true, sms: true, severity: 'critical' },
  driver_updated: { label: 'A driver updates their information', email: false, sms: false, severity: 'info' },
  info_requested: { label: 'More information is requested', email: true, sms: true, severity: 'warning' },
  driver_approved: { label: 'A driver is approved', email: true, sms: true, severity: 'info' },
  driver_rejected: { label: 'An application is rejected', email: true, sms: false, severity: 'warning' },
  driver_suspended: { label: 'A driver is suspended or reinstated', email: true, sms: true, severity: 'critical' },
  company_updated: { label: 'A Admin changes a company', email: false, sms: false, severity: 'info' },
  security: { label: 'Account and security changes', email: true, sms: false, severity: 'critical' },
  invoice_overdue: { label: 'An invoice is past its due date', email: true, sms: false, severity: 'warning' },
};

export type Notice = {
  type: keyof typeof EVENT_TYPES | string;
  title: string;
  body: string;
  link?: string;              // app page, e.g. "onboarding/drv_123"
  driverId?: string;
  companyIds?: string[];
  documentId?: string;
};

type Prefs = { email?: Record<string, boolean>; sms?: Record<string, boolean> };

async function defaults(env: AppEnv): Promise<Prefs> {
  return (await env.store.get('settings', 'config'))?.data?.notifications || {};
}

function wants(channel: 'email' | 'sms', type: string, user: Prefs | undefined, global: Prefs) {
  const own = user?.[channel]?.[type];
  if (typeof own === 'boolean') return own;
  const g = global?.[channel]?.[type];
  if (typeof g === 'boolean') return g;
  return !!EVENT_TYPES[type]?.[channel];
}

export type Recipient = { id: string; account: Account; profile: any };

/** Everyone who should hear about something to do with a driver / companies. */
export async function recipientsFor(env: AppEnv, opts: { companyIds?: string[]; permission?: string; includeAdmins?: boolean; includeManagers?: boolean; driverId?: string; includeDriver?: boolean; exclude?: string }): Promise<Recipient[]> {
  const staff = await env.store.list('staff');
  const out: Recipient[] = [];
  const companies = new Set(opts.companyIds || []);
  for (const s of staff) {
    if (s.data?.active === false || s.id === opts.exclude) continue;
    const a = safeAccount(s.id, s.data);
    let yes = false;
    if (a.role === 'admin' && opts.includeAdmins !== false) yes = true;
    if (a.role === 'manager' && opts.includeManagers) yes = true;
    if (a.role === 'subadmin' && a.companyIds.some((c) => companies.has(c)) && (!opts.permission || can(a, opts.permission))) yes = true;
    if (a.role === 'driver' && opts.includeDriver && opts.driverId && a.driverId === opts.driverId) yes = true;
    if (yes) out.push({ id: s.id, account: a, profile: s.data });
  }
  return out;
}

/** Driver's own login(s). */
export async function driverRecipients(env: AppEnv, driverId: string): Promise<Recipient[]> {
  return (await env.store.list('staff'))
    .filter((s) => s.data?.active !== false && String(s.data?.role) === 'driver' && s.data?.driverId === driverId)
    .map((s) => ({ id: s.id, account: safeAccount(s.id, s.data), profile: s.data }));
}

export async function sendSms(env: AppEnv, to: string, text: string) {
  if (!env.sms) return false;
  try { return await env.sms(to, text); } catch (e) { console.warn('SMS failed', String(e)); return false; }
}

/** Store the notification for each person and send email/SMS where they want it. */
export async function notify(env: AppEnv, recipients: Recipient[], n: Notice) {
  const global = await defaults(env);
  const at = env.clock().toISOString();
  const seen = new Set<string>();
  const base = env.config.publicUrl || '';
  for (const r of recipients) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    const id = `${at}_${randomUUID().slice(0, 8)}`;
    await env.store.put(notificationsCollection(r.id), id, {
      at, type: n.type, title: n.title, body: n.body, link: n.link || '', driverId: n.driverId || '', documentId: n.documentId || '',
      companyIds: n.companyIds || [], severity: EVENT_TYPES[n.type]?.severity || 'info', readAt: null,
    }, { createdAt: at, expiresAt: Math.floor(Date.parse(at) / 1000) + 400 * 86400 });
    const prefs: Prefs = r.profile?.notificationPrefs || {};
    const email = String(r.profile?.email || '').trim();
    if (email && wants('email', n.type, prefs, global)) {
      const link = n.link ? `${base}/#${n.link}` : base;
      await sendEmail(env, email, n.title, {
        preheader: n.body,
        greeting: `Hi ${String(r.profile?.name || '').split(' ')[0] || 'there'},`,
        heading: n.title,
        intro: [n.body],
        ...(link ? { button: { label: 'Open The Big Box Group', url: link } } : {}),
        note: 'You can choose which emails you get on your My account page.',
      }).catch((e) => console.warn('email failed', String(e)));
    }
    const mobile = String(r.profile?.mobile || '').trim();
    if (mobile && env.sms && wants('sms', n.type, prefs, global)) {
      await sendSms(env, mobile, `${n.title}. ${n.body}`.slice(0, 300));
    }
  }
}

// API
import { currentAccount, fail, json, jsonBody } from './auth.js';

export async function notificationRoutes(request: Request, env: AppEnv, path: string, method: string) {
  if (!path.startsWith('/api/notifications')) return null;
  const account = await currentAccount(request, env);
  if (!account) return fail('Sign in required.', 401);
  const col = notificationsCollection(account.id);
  if (path === '/api/notifications' && method === 'GET') {
    const q = new URL(request.url).searchParams;
    const all = (await env.store.list(col)).sort((a, b) => b.id.localeCompare(a.id));
    const unread = all.filter((n) => !n.data.readAt).length;
    const onlyUnread = q.get('unread') === '1';
    const list = (onlyUnread ? all.filter((n) => !n.data.readAt) : all).slice(0, Math.min(200, Number(q.get('limit')) || 50));
    return json({ unread, notifications: list.map((n) => ({ id: n.id, ...n.data })) });
  }
  if (path === '/api/notifications/read' && method === 'POST') {
    const body = await jsonBody(request);
    const ids: string[] = body?.all ? (await env.store.list(col)).filter((n) => !n.data.readAt).map((n) => n.id) : (Array.isArray(body?.ids) ? body.ids.map(String).slice(0, 200) : []);
    const at = env.clock().toISOString();
    for (const id of ids) {
      const d = await env.store.get(col, id);
      if (d && !d.data.readAt) await env.store.put(col, id, { ...d.data, readAt: at });
    }
    return json({ ok: true, marked: ids.length });
  }
  if (path === '/api/notifications/preferences' && method === 'GET') {
    const profile = (await env.store.get('staff', account.id))?.data || {};
    return json({ types: EVENT_TYPES, prefs: profile.notificationPrefs || {}, defaults: await defaults(env), smsAvailable: !!env.sms, email: profile.email || '' });
  }
  if (path === '/api/notifications/preferences' && method === 'PUT') {
    const body = await jsonBody(request);
    const clean = (o: any) => Object.fromEntries(Object.entries(o || {}).filter(([k, v]) => k in EVENT_TYPES && typeof v === 'boolean'));
    const prefs = { email: clean(body?.email), sms: clean(body?.sms) };
    const doc = await env.store.get('staff', account.id);
    if (!doc) return fail('Account not found.', 404);
    await env.store.put('staff', account.id, { ...doc.data, notificationPrefs: prefs });
    return json({ ok: true, prefs });
  }
  return null;
}
