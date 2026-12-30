// Driver sign-up invites. Any office login (Main Admin, Admin, Manager, Staff,
// Customer service) can send a driver the sign-up form for one of *their*
// companies. The link carries a long random invite code: it opens registration
// already set to that company (even if public sign-up is switched off), and the
// new driver is recorded as invited by the person who sent it.
import type { AppEnv } from './env.js';
import { Account, subadminScope } from './access.js';
import { clientIp, currentAccount, fail, json, jsonBody } from './auth.js';
import { sendEmail } from './email.js';
import { logActivity } from './activity.js';
import { randomToken } from './security/crypto.js';

export const INVITES = 'driverInvites';
const DAYS = 30;
const SENDERS = ['admin', 'manager', 'subadmin', 'staff', 'support'];
const canSend = (a: Account) => SENDERS.includes(a.role) && !(a.role === 'subadmin' && a.kind === 'subcontractor');

/** The delivery companies this person can invite drivers to. */
export async function inviteCompanies(env: AppEnv, a: Account) {
  const all = (await env.store.list('companies')).filter((c) => c.data?.active !== false && (c.data?.type || 'delivery') !== 'labour')
    .map((c) => ({ id: c.id, name: String(c.data?.name || '') })).sort((x, y) => x.name.localeCompare(y.name));
  if (a.role === 'admin') return all;
  if (a.role === 'subadmin') { const scope = await subadminScope(env, a); return all.filter((c) => scope.companyIds.has(c.id)); }
  // Managers, Staff and Customer service aren't tied to companies, so they choose any.
  return all;
}

/** A live invite for this code, or null. Used by the public sign-up screen. */
export async function findInvite(env: AppEnv, token: unknown) {
  const t = String(token || '').trim();
  if (t.length < 20 || t.length > 80) return null;
  const doc = (await env.store.list(INVITES)).find((d) => d.data?.token === t);
  if (!doc || doc.data.cancelled) return null;
  if (Date.now() - Date.parse(doc.data.sentAt) > DAYS * 86400000) return null;
  const company = await env.store.get('companies', doc.data.companyId);
  if (!company || company.data?.active === false) return null;
  return { id: doc.id, data: doc.data, company };
}
export async function inviteUsed(env: AppEnv, inviteId: string, driverId: string) {
  const doc = await env.store.get(INVITES, inviteId);
  if (doc) await env.store.put(INVITES, inviteId, { ...doc.data, driverId, registeredAt: env.clock().toISOString() });
}

const valid = (e: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);
const mobileOk = (m: string) => { const d = m.replace(/\D/g, ''); return !m || (d.length >= 8 && d.length <= 15); };

export async function inviteRoutes(request: Request, env: AppEnv, path: string, method: string) {
  if (!path.startsWith('/api/driver-invites')) return null;
  const account = await currentAccount(request, env);
  if (!account) return fail('Sign in required.', 401);
  if (!canSend(account)) return fail('You can\u2019t send driver sign-up forms.', 403);
  const companies = await inviteCompanies(env, account);
  const allowed = new Set(companies.map((c) => c.id));
  const base = env.config.publicUrl || new URL(request.url).origin;
  const visible = (d: any) => account.role === 'admin' || account.role === 'manager' || d.sentById === account.id || (account.role === 'subadmin' && allowed.has(d.companyId));
  const out = async (id: string, d: any, drivers: Map<string, any>) => {
    const drv = d.driverId ? drivers.get(d.driverId) : null;
    const expired = !d.driverId && Date.now() - Date.parse(d.sentAt) > DAYS * 86400000;
    return { id, companyId: d.companyId, companyName: d.companyName, name: d.name, email: d.email, mobile: d.mobile, sentBy: d.sentBy, sentById: d.sentById, sentAt: d.sentAt, emailed: !!d.emailed,
      link: d.cancelled || expired || d.driverId ? '' : `${base}/#invite=${d.token}`,
      status: d.cancelled ? 'cancelled' : drv ? String(drv.onboardingStatus || 'registration_started') : expired ? 'expired' : 'sent',
      driverId: d.driverId || '', driverName: drv ? drv.name : '' };
  };

  if (path === '/api/driver-invites' && method === 'GET') {
    const drivers = new Map((await env.store.list('drivers')).map((d) => [d.id, d.data]));
    const rows = (await env.store.list(INVITES)).filter((d) => visible(d.data)).sort((a, b) => String(b.data.sentAt).localeCompare(String(a.data.sentAt))).slice(0, 200);
    const list: any[] = []; for (const r of rows) list.push(await out(r.id, r.data, drivers));
    return json({ invites: list, companies, me: account.id });
  }

  if (path === '/api/driver-invites' && method === 'POST') {
    const b = await jsonBody(request);
    const companyId = String(b?.companyId || '');
    if (!allowed.has(companyId)) return fail(companies.length ? 'Choose one of your companies.' : 'You aren\u2019t linked to a company yet. Ask a Main Admin to add you to one.', companies.length ? 400 : 403);
    const name = String(b?.name || '').trim().slice(0, 80), email = String(b?.email || '').trim().toLowerCase().slice(0, 120), mobile = String(b?.mobile || '').trim().slice(0, 20);
    if (email && !valid(email)) return fail('That email address doesn\u2019t look right.');
    if (!mobileOk(mobile)) return fail('That mobile number doesn\u2019t look right.');
    const company = companies.find((c) => c.id === companyId)!;
    const at = env.clock().toISOString(), id = `${at.slice(0, 10)}_${randomToken(4).replace(/[^A-Za-z0-9]/g, '').slice(0, 6)}`;
    const token = randomToken(24).replace(/[^A-Za-z0-9]/g, '').slice(0, 32);
    const doc: any = { companyId, companyName: company.name, name, email, mobile, token, sentBy: account.name, sentById: account.id, sentAt: at, emailed: false };
    const link = `${base}/#invite=${token}`;
    if (email && b?.sendEmail !== false) {
      doc.emailed = await sendEmail(env, email, `Your driver sign-up form for ${company.name}`, {
        preheader: `Sign up to drive for ${company.name}. It takes about 10 minutes.`,
        greeting: `Hi ${name ? name.split(' ')[0] : 'there'},`,
        heading: `Drive with ${company.name}`,
        intro: [`${account.name} has invited you to sign up as a driver for ${company.name} with The Big Box Group.`, 'Create your account, fill in your details and upload your licence and other documents. You can stop and come back any time.'],
        rows: [['Company', company.name], ['Invited by', account.name], ['Link works for', `${DAYS} days`]],
        button: { label: 'Start my sign-up', url: link },
        after: ['Have your driver licence, vehicle registration and ABN ready. You can take photos of your documents with your phone.'],
        note: 'Didn\u2019t expect this email? You can ignore it.',
      }).catch(() => false);
    }
    await env.store.put(INVITES, id, doc, { createdAt: at });
    await logActivity(env, account, { action: 'create', entity: INVITES, entityId: id, summary: `${account.name} sent a driver sign-up form for ${company.name}${name ? ` to ${name}` : ''}`, companyIds: [companyId], ip: clientIp(request) });
    return json({ ...(await out(id, doc, new Map())), link }, 201);
  }

  const m = path.match(/^\/api\/driver-invites\/([A-Za-z0-9_-]{1,40})$/);
  if (m && method === 'DELETE') {
    const doc = await env.store.get(INVITES, m[1]);
    if (!doc || !visible(doc.data)) return fail('That invite isn\u2019t in the list any more.', 404);
    if (account.role !== 'admin' && doc.data.sentById !== account.id) return fail('Only the person who sent it or a Main Admin can cancel it.', 403);
    if (doc.data.driverId) return fail('This driver has already signed up, so the invite can\u2019t be cancelled.');
    await env.store.put(INVITES, m[1], { ...doc.data, cancelled: true, cancelledBy: account.name });
    return json({ ok: true });
  }
  return null;
}
