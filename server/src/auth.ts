// Sign-in, two-factor authentication, sessions, invites and password resets.
//
// Everyone signs in in two steps: password (or a driver's PIN), then a 6-digit
// one-time code emailed to them. Anyone can switch to an authenticator app in
// My account instead. Admin, Manager, Staff and Sub-Admin logins need a strong
// password; accounts still on an old 4-digit PIN set one after the PIN.
// An account with no email address is asked for one at sign-in, and the code
// sent to it confirms the address.
import type { AppEnv } from './env.js';
import { sendEmail } from './email.js';
import { Account, ELEVATED_ROLES, isElevated, safeAccount, staffPages, SUBADMIN_PERMISSIONS, ADMIN_PERMISSIONS } from './access.js';
import { decrypt, encrypt, hashPassword, hashPin, randomDigits, randomToken, sha256, verifyPassword, verifyPin } from './security/crypto.js';
import { newTotpSecret, otpauthUrl, verifyTotp } from './security/totp.js';
import { passwordProblem, RateLimiter } from './security/policy.js';
import { logActivity } from './activity.js';

export const AUTH = '_auth';
export const SESSIONS = '_sessions';
const TICKETS = '_tickets';
const RESETS = '_resets';
export const COOKIE = 'uma_shared';

export type AuthRow = {
  mobileNorm: string;
  email?: string;
  username?: string;
  pinSalt?: string;
  pinHash?: string;
  pwHash?: string;
  passwordChangedAt?: string;
  totpEnc?: string;          // encrypted authenticator secret (enabled)
  totpPendingEnc?: string;   // during setup
  totpLastStep?: number;
  recovery?: string[];       // sha256 of unused one-time recovery codes
  mfaMethod?: 'email' | 'totp';
  active: number;
  failedAttempts: number;
  lockedUntil: string | null;
  lastLoginAt?: string;
  lastLoginIp?: string;
};

// Setting a password removes the old 4-digit PIN.
const noPin = { pinHash: undefined, pinSalt: undefined };

// small helpers
export const json = (value: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra } });
export const fail = (message: string, status = 400, extra: Record<string, unknown> = {}) => json({ error: message, ...extra }, status);
export const jsonBody = async (request: Request): Promise<any> => { try { return await request.json(); } catch { return null; } };
export const clientIp = (request: Request) => request.headers.get('x-uma-client-ip') || '';

export function normalizeMobile(value: unknown): string {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('0061')) digits = digits.slice(2);
  if (digits.startsWith('61')) digits = `0${digits.slice(2)}`;
  else if (digits.length === 9) digits = `0${digits}`;
  return digits;
}
export const normEmail = (v: unknown) => String(v || '').trim().toLowerCase();
export const normUsername = (v: unknown) => String(v || '').trim().toLowerCase();
const validEmail = (v: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v);

function getCookie(request: Request, name: string) {
  const raw = (request.headers.get('cookie') || '').split(';').map((p) => p.trim()).find((p) => p.startsWith(`${name}=`))?.slice(name.length + 1);
  if (!raw) return '';
  try { return decodeURIComponent(raw); } catch { return raw; }
}

export async function getAuth(env: AppEnv, id: string): Promise<AuthRow | null> {
  const d = await env.store.get(AUTH, id);
  return d ? (d.data as AuthRow) : null;
}
export async function putAuth(env: AppEnv, id: string, row: AuthRow, createdAt?: string) {
  await env.store.put(AUTH, id, row, createdAt ? { createdAt } : {});
}
export async function deleteSessionsFor(env: AppEnv, staffId: string, keepHash?: string) {
  const all = await env.store.list(SESSIONS);
  await Promise.all(all.filter((s) => s.data.staffId === staffId && s.id !== keepHash).map((s) => env.store.delete(SESSIONS, s.id)));
}
export async function deleteLogin(env: AppEnv, staffId: string) {
  await env.store.delete('staff', staffId);
  await env.store.delete(AUTH, staffId);
  await deleteSessionsFor(env, staffId);
}

// security settings (Settings → Security)
export async function securitySettings(env: AppEnv) {
  const cfg = (await env.store.get('settings', 'config'))?.data?.security || {};
  const clamp = (v: unknown, lo: number, hi: number, d: number) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d; };
  return {
    idleMinutes: clamp(cfg.idleMinutes, 5, 240, 30),             // admins/staff signed out after this much inactivity
    elevatedSessionHours: clamp(cfg.elevatedSessionHours, 1, 24, 12),
    portalSessionDays: clamp(cfg.portalSessionDays ?? env.config.sessionDays, 1, 60, 30), // drivers/labour on phones
    maxFailedAttempts: clamp(cfg.maxFailedAttempts, 3, 10, 5),
    lockMinutes: clamp(cfg.lockMinutes, 5, 1440, 15),
  };
}

// tickets: short-lived steps of a sign-in (2FA, setup, invite, reset)
export async function issueTicket(env: AppEnv, staffId: string, purpose: string, ttlSeconds: number, extra: Record<string, unknown> = {}) {
  const token = randomToken(24);
  await env.store.put(TICKETS, sha256(token), { staffId, purpose, attempts: 0, ...extra }, { expiresAt: Math.floor(env.clock().getTime() / 1000) + ttlSeconds });
  return token;
}
export async function readTicket(env: AppEnv, token: unknown, purposes: string[]) {
  if (!token || typeof token !== 'string' || token.length > 200) return null;
  const doc = await env.store.get(TICKETS, sha256(token));
  if (!doc || !purposes.includes(doc.data.purpose)) return null;
  return { id: doc.id, ...doc.data } as { id: string; staffId: string; purpose: string; attempts: number; [k: string]: any };
}
export async function bumpTicket(env: AppEnv, t: { id: string; attempts: number }, max = 5) {
  const doc = await env.store.get(TICKETS, t.id);
  if (!doc) return false;
  const attempts = Number(doc.data.attempts || 0) + 1;
  if (attempts >= max) { await env.store.delete(TICKETS, t.id); return false; }
  await env.store.put(TICKETS, t.id, { ...doc.data, attempts }, { expiresAt: Math.floor(Date.parse(doc.updatedAt) / 1000) + 600 });
  return true;
}

// sessions
export type Session = { hash: string; staffId: string; role: string; createdAt: string; expiresAt: string; lastSeenAt: string };

export async function createSession(request: Request, env: AppEnv, account: Account, extraBody: Record<string, unknown> = {}) {
  const sec = await securitySettings(env);
  const token = randomToken(32);
  const now = env.clock();
  const lifeMs = isElevated(account) ? sec.elevatedSessionHours * 3600_000 : sec.portalSessionDays * 86400_000;
  const expires = new Date(now.getTime() + lifeMs);
  await env.store.put(SESSIONS, sha256(token), {
    staffId: account.id, role: account.role, createdAt: now.toISOString(), expiresAt: expires.toISOString(), lastSeenAt: now.toISOString(),
    ip: clientIp(request), ua: String(request.headers.get('user-agent') || '').slice(0, 200),
  }, { expiresAt: Math.ceil(expires.getTime() / 1000) });
  const auth = await getAuth(env, account.id);
  if (auth) await putAuth(env, account.id, { ...auth, failedAttempts: 0, lockedUntil: null, lastLoginAt: now.toISOString(), lastLoginIp: clientIp(request) });
  await logActivity(env, account, { action: 'login', entity: 'auth', entityId: account.id, summary: `${account.name} signed in`, companyIds: account.companyIds, ip: clientIp(request) });
  const cookie = `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(lifeMs / 1000)}`;
  return json({ user: await accountResponse(env, account), ...extraBody }, 200, { 'set-cookie': cookie });
}

/** The signed-in account, or null. Admin-type sessions end after the idle time. */
export async function currentAccount(request: Request, env: AppEnv): Promise<Account | null> {
  const token = getCookie(request, COOKIE);
  if (!token) return null;
  const hash = sha256(token);
  const doc = await env.store.get(SESSIONS, hash);
  if (!doc) return null;
  const s = doc.data;
  const now = env.clock();
  if (!(s.expiresAt > now.toISOString())) return null;
  const auth = await getAuth(env, s.staffId);
  if (!auth || auth.active !== 1) return null;
  const profile = (await env.store.get('staff', s.staffId))?.data;
  if (!profile || profile.active === false || profile.active === 0) return null;
  const account = safeAccount(s.staffId, profile);
  if (isElevated(account)) {
    const sec = await securitySettings(env);
    if (now.getTime() - Date.parse(s.lastSeenAt || s.createdAt) > sec.idleMinutes * 60_000) {
      await env.store.delete(SESSIONS, hash);
      return null;
    }
  }
  // Background refreshes (e.g. checking for notifications) don't count as activity.
  if (request.headers.get('x-uma-background') !== '1' && now.getTime() - Date.parse(s.lastSeenAt || 0 as any) > 60_000) {
    await env.store.put(SESSIONS, hash, { ...s, lastSeenAt: now.toISOString() }, { expiresAt: Math.ceil(Date.parse(s.expiresAt) / 1000) });
  }
  return account;
}

export async function accountResponse(env: AppEnv, account: Account) {
  const auth = await getAuth(env, account.id);
  const sec = await securitySettings(env);
  return {
    id: account.id, name: account.name, mobile: account.mobile, email: account.email, username: account.username, role: account.role, active: account.active,
    driverId: account.driverId, labourId: account.labourId, companyId: account.companyId,
    pages: account.role === 'staff' ? staffPages(account) : null,
    companyIds: account.role === 'subadmin' ? account.companyIds : undefined,
    permissions: account.role === 'subadmin' ? account.permissions : account.role === 'admin' ? account.adminPermissions : undefined,
    subcontractorName: account.subcontractorName || undefined,
    kind: account.kind,
    mfaEnabled: true,
    mfaMethod: auth?.totpEnc && auth.mfaMethod !== 'email' ? 'totp' : 'email',
    recoveryCodesLeft: (auth?.recovery || []).length,
    hasPassword: !!auth?.pwHash,
    idleMinutes: isElevated(account) ? sec.idleMinutes : null,
  };
}

// finding accounts by mobile, email or username
async function findCandidates(env: AppEnv, identifier: string) {
  const id = String(identifier || '').trim();
  if (!id) return [];
  const mobile = normalizeMobile(id);
  const email = normEmail(id);
  const username = normUsername(id);
  const isMobile = /^[\d\s+()-]{8,}$/.test(id) && mobile.length >= 8 && mobile.length <= 15;
  const rows = await env.store.list(AUTH);
  return rows.filter((r) => (isMobile && r.data.mobileNorm === mobile) || (validEmail(email) && r.data.email === email) || (username && r.data.username === username));
}

const loginByIp = new RateLimiter(40, 10 * 60_000);
const loginById = new RateLimiter(12, 10 * 60_000);
const resetLimiter = new RateLimiter(5, 60 * 60_000);

async function recordFailure(env: AppEnv, staffId: string, row: AuthRow, request: Request, name: string) {
  const sec = await securitySettings(env);
  const attempts = Number(row.failedAttempts || 0) + 1;
  const locked = attempts >= sec.maxFailedAttempts;
  await putAuth(env, staffId, { ...row, failedAttempts: locked ? 0 : attempts, lockedUntil: locked ? new Date(env.clock().getTime() + sec.lockMinutes * 60_000).toISOString() : row.lockedUntil });
  const profile = (await env.store.get('staff', staffId))?.data;
  await logActivity(env, { id: staffId, name, role: String(profile?.role || '') }, {
    action: locked ? 'account_locked' : 'login_failed', entity: 'auth', entityId: staffId,
    summary: locked ? `${name}'s login was locked for ${sec.lockMinutes} minutes after ${sec.maxFailedAttempts} wrong attempts` : `Wrong password or PIN for ${name}`,
    companyIds: Array.isArray(profile?.companyIds) ? profile.companyIds : [], ip: clientIp(request),
  });
  if (locked) {
    await securityAlert(env, staffId, `${name}'s login was locked`, `${sec.maxFailedAttempts} wrong passwords in a row. The login unlocks after ${sec.lockMinutes} minutes, or a Main Admin can unlock it.`, true, `Your login was locked after ${sec.maxFailedAttempts} wrong password attempts. If this wasn't you, change your password straight away.`);
  }
  return locked ? sec.lockMinutes : 0;
}

/** Tell Main Admins (and optionally the person) about an account security event. */
export async function securityAlert(env: AppEnv, staffId: string, title: string, body: string, toAdmins: boolean, toUserBody?: string) {
  try {
    const { notify, recipientsFor } = await import('./notify.js');
    if (toAdmins) {
      const admins = (await recipientsFor(env, { companyIds: [] })).filter((r) => r.account.adminPermissions.includes('users.manage') && r.id !== staffId);
      await notify(env, admins, { type: 'security', title, body, link: 'users' });
    }
    if (toUserBody) {
      const p = (await env.store.get('staff', staffId))?.data;
      if (p) await notify(env, [{ id: staffId, account: safeAccount(staffId, p), profile: p }], { type: 'security', title, body: toUserBody, link: 'account' });
    }
  } catch (e) { console.warn('security alert failed', e); }
}

/** After the password/PIN is right: set a password if still on a PIN (admin-type), then the second step. */
async function afterFirstFactor(request: Request, env: AppEnv, staffId: string, row: AuthRow) {
  const profile = (await env.store.get('staff', staffId))?.data;
  if (!profile || profile.active === false || profile.active === 0) return fail('This account is inactive. Contact your administrator.', 403);
  const account = safeAccount(staffId, profile);
  if (isElevated(account) && !row.pwHash) return json({ setup: true, needs: ['password'], ticket: await issueTicket(env, staffId, 'setup', 20 * 60), name: account.name });
  return secondFactor(env, staffId, row, profile);
}

// Emailed one-time codes
const CODE_TTL = 10 * 60;
const RESEND_AFTER = 30;
const MAX_SENDS = 5;
const usesApp = (row: AuthRow) => !!row.totpEnc && row.mfaMethod !== 'email';

/** Start the second step: an authenticator code, or a code emailed now. */
export async function secondFactor(env: AppEnv, staffId: string, row: AuthRow, profile: any) {
  const name = String(profile?.name || '');
  if (usesApp(row)) return json({ mfa: true, via: 'totp', ticket: await issueTicket(env, staffId, 'mfa', 10 * 60), name });
  const email = normEmail(profile?.email);
  const token = await issueTicket(env, staffId, 'mfa', 20 * 60, { via: 'email', sends: 0 });
  if (!validEmail(email)) return json({ needEmail: true, ticket: token, name });
  const sent = await emailCode(env, token, email, name);
  if (!sent.ok) return sent.response!;
  return json({ mfa: true, via: 'email', email: maskEmail(email), ticket: token, name, recovery: (row.recovery || []).length > 0 });
}

async function emailCode(env: AppEnv, token: string, email: string, name: string): Promise<{ ok: boolean; response?: Response }> {
  const id = sha256(token);
  const doc = await env.store.get(TICKETS, id);
  if (!doc) return { ok: false, response: fail('This sign-in has expired. Start again.', 401, { restart: true }) };
  const t = doc.data;
  const now = env.clock().getTime();
  if ((t.sends || 0) >= MAX_SENDS) return { ok: false, response: fail('Too many codes sent. Start again in a few minutes.', 429, { restart: true }) };
  if (t.sentAt && now - Date.parse(t.sentAt) < RESEND_AFTER * 1000) {
    const wait = Math.ceil((RESEND_AFTER * 1000 - (now - Date.parse(t.sentAt))) / 1000);
    return { ok: false, response: fail(`Wait ${wait} seconds before asking for another code.`, 429) };
  }
  const code = randomDigits(6);
  const business = String(((await env.store.get('settings', 'config'))?.data || {}).businessName || 'The Big Box Group');
  const ok = await sendEmail(env, email, `${code} is your sign-in code for ${business}`, {
    preheader: `Your code is ${code}. It works for 10 minutes.`,
    greeting: `Hi ${name.split(' ')[0] || 'there'},`,
    heading: 'Your sign-in code',
    intro: ['Enter this code to finish signing in.'],
    code, codeNote: 'It works for 10 minutes. Never share it with anyone.',
    note: 'Didn\u2019t just try to sign in? Someone may know your password or PIN. Change it, or tell your administrator.',
  });
  if (!ok) return { ok: false, response: fail('We couldn\u2019t email your code just now. Try again in a minute.', 502) };
  const expiresAt = Math.floor(now / 1000) + Math.max(CODE_TTL, 60);
  await env.store.put(TICKETS, id, { ...t, codeHash: sha256(id + ':' + code), codeExpires: new Date(now + CODE_TTL * 1000).toISOString(), sentAt: new Date(now).toISOString(), sends: (t.sends || 0) + 1, sentTo: email, attempts: 0 }, { expiresAt });
  return { ok: true };
}

async function signIn(request: Request, env: AppEnv, identifier: string, secret: string, staffId?: string) {
  const ip = clientIp(request);
  if (!loginByIp.take(`ip:${ip}`) || !loginById.take(`id:${String(identifier).toLowerCase()}`)) return fail('Too many sign-in attempts. Wait a few minutes and try again.', 429);
  let candidates = await findCandidates(env, identifier);
  if (staffId) candidates = candidates.filter((c) => c.id === staffId);
  const now = env.clock().toISOString();
  const matches: Array<{ id: string; row: AuthRow }> = [];
  let lockedMinutes = 0;
  for (const c of candidates) {
    const row = c.data as AuthRow;
    if (row.active !== 1) continue;
    if (row.lockedUntil && row.lockedUntil > now) { lockedMinutes = Math.max(lockedMinutes, Math.ceil((Date.parse(row.lockedUntil) - Date.parse(now)) / 60_000)); continue; }
    let ok = false;
    if (row.pwHash) ok = await verifyPassword(secret, row.pwHash);
    // Old 4-digit PINs still work until the account sets a password (setting one removes the PIN).
    if (!ok && row.pinHash && /^\d{4}$/.test(secret)) ok = await verifyPin(secret, row.pinSalt || '', row.pinHash);
    if (ok) matches.push({ id: c.id, row });
  }
  if (!matches.length) {
    for (const c of candidates) {
      const row = c.data as AuthRow;
      if (row.active !== 1 || (row.lockedUntil && row.lockedUntil > now)) continue;
      const name = String((await env.store.get('staff', c.id))?.data?.name || 'User');
      const m = await recordFailure(env, c.id, row, request, name);
      if (m) lockedMinutes = Math.max(lockedMinutes, m);
    }
    if (!candidates.length) await verifyPassword(secret, null); // same timing either way
    if (lockedMinutes && candidates.length === 1) return fail(`Too many wrong attempts. Try again in ${lockedMinutes} minutes.`, 429);
    return fail('Those sign-in details are not right.', 401);
  }
  if (matches.length > 1) {
    const choose: Array<{ id: string; name: string; role: string }> = [];
    for (const m of matches) { const p = (await env.store.get('staff', m.id))?.data; if (p) choose.push({ id: m.id, name: String(p.name || ''), role: String(p.role || '') }); }
    return json({ choose });
  }
  return afterFirstFactor(request, env, matches[0].id, matches[0].row);
}

function staffDocAuthFields(profile: any) {
  return { mobileNorm: normalizeMobile(profile?.mobile), email: normEmail(profile?.email) || undefined, username: normUsername(profile?.username) || undefined };
}

/** Keep the login lookup fields in step with the profile (mobile/email/username/active). */
export async function syncAuthFromProfile(env: AppEnv, id: string, profile: any, credentials: { pin?: string | null; password?: string | null }, createdAt?: string) {
  const existing = await getAuth(env, id);
  const row: AuthRow = existing ? { ...existing } : { mobileNorm: '', active: 1, failedAttempts: 0, lockedUntil: null };
  Object.assign(row, staffDocAuthFields(profile));
  row.active = profile?.active === false || profile?.active === 0 ? 0 : 1;
  if (credentials.pin) { const h = await hashPin(credentials.pin); row.pinSalt = h.salt; row.pinHash = h.hash; row.failedAttempts = 0; row.lockedUntil = null; }
  if (credentials.password) { row.pinHash = undefined; row.pinSalt = undefined; row.pwHash = await hashPassword(credentials.password); row.passwordChangedAt = env.clock().toISOString(); row.failedAttempts = 0; row.lockedUntil = null; }
  await putAuth(env, id, row, createdAt);
  if (!row.active) await deleteSessionsFor(env, id);
  return row;
}

/** Is this username free? (Usernames are unique across all accounts.) */
export async function usernameTaken(env: AppEnv, username: string, exceptId?: string) {
  const u = normUsername(username);
  if (!u) return false;
  return (await env.store.list(AUTH)).some((r) => r.id !== exceptId && r.data.username === u);
}

async function newRecoveryCodes() {
  const codes = Array.from({ length: 10 }, () => `${randomDigits(4)}-${randomDigits(4)}`);
  return { codes, hashes: codes.map((c) => sha256(c)) };
}

function personalBits(profile: any) {
  return [profile?.name, ...(String(profile?.name || '').split(/\s+/)), profile?.mobile, normalizeMobile(profile?.mobile), String(profile?.email || '').split('@')[0], profile?.username].filter(Boolean);
}

// routes
export async function authRoutes(request: Request, env: AppEnv, path: string, method: string): Promise<Response | null> {
  if (!path.startsWith('/api/auth/')) return null;

  if (path === '/api/auth/status' && method === 'GET') {
    const rows = await env.store.list(AUTH);
    const { complianceSettings } = await import('./compliance.js');
    const open = (await complianceSettings(env)).registrationOpen && (await env.store.list('companies')).some((c) => c.data?.registrationOpen && c.data?.active !== false);
    return json({ hasAccounts: rows.some((r) => r.data.active === 1), emailEnabled: env.mail.enabled, registrationOpen: open });
  }

  if (path === '/api/auth/me' && method === 'GET') {
    const account = await currentAccount(request, env);
    return account ? json({ user: await accountResponse(env, account) }) : fail('Sign in required.', 401);
  }

  if (path === '/api/auth/logout' && method === 'POST') {
    const token = getCookie(request, COOKIE);
    if (token) {
      const account = await currentAccount(request, env);
      await env.store.delete(SESSIONS, sha256(token));
      if (account) await logActivity(env, account, { action: 'logout', entity: 'auth', entityId: account.id, summary: `${account.name} signed out`, companyIds: account.companyIds, ip: clientIp(request) });
    }
    return json({ ok: true }, 200, { 'set-cookie': `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0` });
  }

  // First account on a brand-new system becomes the first Main Admin.
  if (path === '/api/auth/signup' && method === 'POST') {
    if ((await env.store.list(AUTH)).length > 0) return fail('Initial account setup is already complete.', 409);
    const body = await jsonBody(request);
    const name = String(body?.name || '').trim().slice(0, 80);
    const mobile = normalizeMobile(body?.mobile);
    const email = normEmail(body?.email);
    const password = String(body?.password || '');
    if (!name || mobile.length < 8 || mobile.length > 15) return fail('Enter your name and a valid mobile number.');
    if (!validEmail(email)) return fail('Enter your email address. Sign-in codes are sent to it.');
    const profile = { name, mobile, email, role: 'admin', active: true, createdAt: env.clock().toISOString() };
    const problem = passwordProblem(password, personalBits(profile));
    if (problem) return fail(problem);
    const id = crypto.randomUUID();
    if (!await env.store.put('_setup', 'first-admin', { staffId: id }, { ifNotExists: true })) return fail('Initial account setup is already complete.', 409);
    await env.store.put('staff', id, profile, { createdAt: profile.createdAt });
    await syncAuthFromProfile(env, id, profile, { password }, profile.createdAt);
    await logActivity(env, { id, name, role: 'admin' }, { action: 'create', entity: 'staff', entityId: id, summary: `${name} created the first Main Admin account`, companyIds: [], ip: clientIp(request) });
    return secondFactor(env, id, (await getAuth(env, id))!, profile);
  }

  if (path === '/api/auth/login' && method === 'POST') {
    const body = await jsonBody(request);
    const identifier = String(body?.identifier || '').slice(0, 120);
    const secret = String(body?.secret || '').slice(0, 200);
    if (!identifier || !secret) return fail('Enter your mobile, email or username and your password.');
    return signIn(request, env, identifier, secret, body?.staffId ? String(body.staffId) : undefined);
  }

  if (path === '/api/auth/mfa/email' && method === 'POST') {
    // No email on the account yet: take one, and the code sent to it proves it.
    const body = await jsonBody(request);
    const t = await readTicket(env, body?.ticket, ['mfa']);
    if (!t || t.via !== 'email') return fail('This sign-in has expired. Start again.', 401, { restart: true });
    const profile = (await env.store.get('staff', t.staffId))?.data;
    if (!profile || normEmail(profile.email)) return fail('This sign-in has expired. Start again.', 401, { restart: true });
    const email = normEmail(body?.email);
    if (!validEmail(email)) return fail('Enter a valid email address.');
    if ((await env.store.list(AUTH)).some((r) => r.id !== t.staffId && r.data.email === email)) return fail('That email is already used by another login. Use a different one.');
    const doc = await env.store.get(TICKETS, t.id);
    await env.store.put(TICKETS, t.id, { ...doc!.data, pendingEmail: email, sentAt: undefined }, { expiresAt: Math.floor(env.clock().getTime() / 1000) + 20 * 60 });
    const sent = await emailCode(env, String(body.ticket), email, String(profile.name || ''));
    if (!sent.ok) return sent.response!;
    return json({ mfa: true, via: 'email', email: maskEmail(email), ticket: body.ticket, name: profile.name, newEmail: true });
  }

  if (path === '/api/auth/mfa/resend' && method === 'POST') {
    const body = await jsonBody(request);
    const t = await readTicket(env, body?.ticket, ['mfa']);
    if (!t || t.via !== 'email' || !t.sentTo) return fail('This sign-in has expired. Start again.', 401, { restart: true });
    const profile = (await env.store.get('staff', t.staffId))?.data;
    const sent = await emailCode(env, String(body.ticket), t.sentTo, String(profile?.name || ''));
    if (!sent.ok) return sent.response!;
    return json({ ok: true, email: maskEmail(t.sentTo) });
  }

  if (path === '/api/auth/mfa' && method === 'POST') {
    const body = await jsonBody(request);
    const t = await readTicket(env, body?.ticket, ['mfa']);
    if (!t) return fail('This sign-in has expired. Start again.', 401, { restart: true });
    const row = await getAuth(env, t.staffId);
    const byEmail = t.via === 'email';
    if (!row || row.active !== 1 || (!byEmail && !row.totpEnc)) return fail('This sign-in has expired. Start again.', 401, { restart: true });
    const code = String(body?.code || '').trim();
    const digits = code.replace(/\s/g, '');
    const profile = (await env.store.get('staff', t.staffId))?.data;
    const name = String(profile?.name || 'User');
    let ok = false;
    let usedRecovery = false;
    if (/^\d{6}$/.test(digits)) {
      if (byEmail) {
        ok = !!t.codeHash && t.codeExpires > env.clock().toISOString() && sha256(t.id + ':' + digits) === t.codeHash;
      } else {
        const step = verifyTotp(decrypt(row.totpEnc!, env.config.encryptionKey), digits, row.totpLastStep ?? -1, env.clock().getTime());
        if (step !== null) { ok = true; await putAuth(env, t.staffId, { ...row, totpLastStep: step }); }
      }
    } else if (/^\d{4}-?\d{4}$/.test(code) && !t.pendingEmail) {
      const h = sha256(code.includes('-') ? code : `${code.slice(0, 4)}-${code.slice(4)}`);
      if ((row.recovery || []).includes(h)) {
        ok = true; usedRecovery = true;
        await putAuth(env, t.staffId, { ...row, recovery: (row.recovery || []).filter((x) => x !== h) });
        await logActivity(env, { id: t.staffId, name, role: '' }, { action: 'recovery_code_used', entity: 'auth', entityId: t.staffId, summary: `${name} used a one-time recovery code (${(row.recovery || []).length - 1} left)`, companyIds: [], ip: clientIp(request) });
      }
    }
    if (!ok) {
      const expired = byEmail && t.codeExpires && t.codeExpires <= env.clock().toISOString();
      const more = await bumpTicket(env, t);
      await logActivity(env, { id: t.staffId, name, role: '' }, { action: 'mfa_failed', entity: 'auth', entityId: t.staffId, summary: `Wrong sign-in code for ${name}`, companyIds: [], ip: clientIp(request) });
      if (!more) return fail('Too many wrong codes. Start again.', 401, { restart: true });
      if (expired) return fail('That code has expired. Ask for a new one.', 401);
      return fail(byEmail ? 'That code is not right. Use the newest code we emailed you.' : 'That code is not right. Check the time on your phone and try the newest code.', 401);
    }
    await env.store.delete(TICKETS, t.id);
    let current = profile;
    if (byEmail && !usedRecovery) {
      // A code that arrived proves the address: save a new one, mark it checked.
      const email = t.pendingEmail || normEmail(profile?.email);
      if (t.pendingEmail && (await env.store.list(AUTH)).some((r) => r.id !== t.staffId && r.data.email === email)) return fail('That email is already used by another login. Start again with a different one.', 409, { restart: true });
      if (t.pendingEmail || profile?.emailVerified === false) {
        current = { ...profile, email, emailVerified: true };
        await env.store.put('staff', t.staffId, current);
        const fresh = await getAuth(env, t.staffId);
        if (fresh) await putAuth(env, t.staffId, { ...fresh, email });
        if (t.pendingEmail) await logActivity(env, { id: t.staffId, name, role: String(profile?.role || '') }, { action: 'email_added', entity: 'auth', entityId: t.staffId, summary: `${name} added and confirmed their email address`, companyIds: profile?.companyIds || [], ip: clientIp(request) });
      }
    }
    return createSession(request, env, safeAccount(t.staffId, current));
  }

  // Switching between emailed codes and an authenticator app (My account)
  if (path === '/api/auth/totp/start' && method === 'POST') {
    const account = await currentAccount(request, env);
    if (!account) return fail('Sign in required.', 401);
    const body = await jsonBody(request);
    const row = await getAuth(env, account.id);
    if (!row?.pwHash || !await verifyPassword(String(body?.password || ''), row.pwHash)) return fail('Your password is not right.', 401);
    const secret = newTotpSecret();
    await putAuth(env, account.id, { ...row, totpPendingEnc: encrypt(secret, env.config.encryptionKey) });
    return json({ secret, otpauth: otpauthUrl(secret, String(account.email || account.username || account.mobile || account.name)) });
  }
  if (path === '/api/auth/totp/confirm' && method === 'POST') {
    const account = await currentAccount(request, env);
    if (!account) return fail('Sign in required.', 401);
    const body = await jsonBody(request);
    const row = await getAuth(env, account.id);
    if (!row?.totpPendingEnc) return fail('Start setting up the app again.');
    const step = verifyTotp(decrypt(row.totpPendingEnc, env.config.encryptionKey), String(body?.code || '').replace(/\s/g, ''), -1, env.clock().getTime());
    if (step === null) return fail('That code is not right. Enter the 6-digit code the app shows now.', 401);
    const rec = await newRecoveryCodes();
    await putAuth(env, account.id, { ...row, totpEnc: row.totpPendingEnc, totpPendingEnc: undefined, totpLastStep: step, mfaMethod: 'totp', recovery: rec.hashes });
    await logActivity(env, account, { action: 'mfa_enabled', entity: 'auth', entityId: account.id, summary: `${account.name} switched to an authenticator app for sign-in codes`, companyIds: account.companyIds, ip: clientIp(request) });
    return json({ ok: true, recoveryCodes: rec.codes });
  }
  if (path === '/api/auth/totp/off' && method === 'POST') {
    const account = await currentAccount(request, env);
    if (!account) return fail('Sign in required.', 401);
    const body = await jsonBody(request);
    const row = await getAuth(env, account.id);
    if (!row?.pwHash || !await verifyPassword(String(body?.password || ''), row.pwHash)) return fail('Your password is not right.', 401);
    if (!validEmail(normEmail(account.email))) return fail('Add an email address to your login first, so codes have somewhere to go.');
    await putAuth(env, account.id, { ...row, totpEnc: undefined, totpPendingEnc: undefined, totpLastStep: undefined, mfaMethod: 'email' });
    await logActivity(env, account, { action: 'mfa_changed', entity: 'auth', entityId: account.id, summary: `${account.name} switched to emailed sign-in codes`, companyIds: account.companyIds, ip: clientIp(request) });
    return json({ ok: true });
  }

  // first-time setup / invites
  if (path === '/api/auth/setup' && method === 'POST') {
    // Look at an invite or setup ticket: who it's for and what's still needed.
    const body = await jsonBody(request);
    const t = await readTicket(env, body?.ticket, ['setup', 'invite']);
    if (!t) return fail('This link has expired or was already used. Ask your administrator for a new one.', 401, { restart: true });
    const row = await getAuth(env, t.staffId);
    const profile = (await env.store.get('staff', t.staffId))?.data;
    if (!row || !profile || row.active !== 1) return fail('This account is not active.', 403);
    const needs = t.purpose === 'invite' || !row.pwHash ? ['password'] : [];
    return json({ name: profile.name, role: profile.role, needs });
  }

  if (path === '/api/auth/setup/password' && method === 'POST') {
    const body = await jsonBody(request);
    const t = await readTicket(env, body?.ticket, ['setup', 'invite']);
    if (!t) return fail('This link has expired. Start again.', 401, { restart: true });
    const profile = (await env.store.get('staff', t.staffId))?.data;
    const row = await getAuth(env, t.staffId);
    if (!row || !profile) return fail('This account is not active.', 403);
    const password = String(body?.password || '');
    const problem = passwordProblem(password, personalBits(profile));
    if (problem) return fail(problem);
    await putAuth(env, t.staffId, { ...row, ...noPin, pwHash: await hashPassword(password), passwordChangedAt: env.clock().toISOString(), failedAttempts: 0, lockedUntil: null });
    await logActivity(env, { id: t.staffId, name: profile.name, role: profile.role }, { action: 'password_set', entity: 'auth', entityId: t.staffId, summary: `${profile.name} set a new password`, companyIds: profile.companyIds || [], ip: clientIp(request) });
    await env.store.delete(TICKETS, t.id);
    // The password alone isn't enough: go on to the emailed code (or their app).
    return secondFactor(env, t.staffId, (await getAuth(env, t.staffId))!, profile);
  }

  if (path === '/api/auth/setup/totp' && method === 'POST') {
    const body = await jsonBody(request);
    const t = await readTicket(env, body?.ticket, ['setup']);
    if (!t) return fail('This setup has expired. Start again.', 401, { restart: true });
    const row = await getAuth(env, t.staffId);
    const profile = (await env.store.get('staff', t.staffId))?.data;
    if (!row || !profile) return fail('This account is not active.', 403);
    if (!row.pwHash) return fail('Set your password first.');
    const secret = newTotpSecret();
    await putAuth(env, t.staffId, { ...row, totpPendingEnc: encrypt(secret, env.config.encryptionKey) });
    const label = profile.email || profile.username || profile.mobile || profile.name;
    return json({ secret, otpauth: otpauthUrl(secret, String(label)) });
  }

  if (path === '/api/auth/setup/totp/confirm' && method === 'POST') {
    const body = await jsonBody(request);
    const t = await readTicket(env, body?.ticket, ['setup']);
    if (!t) return fail('This setup has expired. Start again.', 401, { restart: true });
    const row = await getAuth(env, t.staffId);
    const profile = (await env.store.get('staff', t.staffId))?.data;
    if (!row || !profile || !row.totpPendingEnc) return fail('Start the authenticator setup again.');
    const step = verifyTotp(decrypt(row.totpPendingEnc, env.config.encryptionKey), String(body?.code || ''), -1, env.clock().getTime());
    if (step === null) {
      const more = await bumpTicket(env, t, 8);
      return fail(more ? 'That code is not right. Enter the 6-digit code your app shows now.' : 'Too many wrong codes. Start again.', 401, more ? {} : { restart: true });
    }
    const rec = await newRecoveryCodes();
    await putAuth(env, t.staffId, { ...row, totpEnc: row.totpPendingEnc, totpPendingEnc: undefined, totpLastStep: step, recovery: rec.hashes });
    await env.store.delete(TICKETS, t.id);
    await logActivity(env, { id: t.staffId, name: profile.name, role: profile.role }, { action: 'mfa_enabled', entity: 'auth', entityId: t.staffId, summary: `${profile.name} turned on two-factor authentication`, companyIds: profile.companyIds || [], ip: clientIp(request) });
    return createSession(request, env, safeAccount(t.staffId, profile), { recoveryCodes: rec.codes });
  }

  // forgotten password
  if (path === '/api/auth/reset/request' && method === 'POST') {
    const body = await jsonBody(request);
    const identifier = String(body?.identifier || '').slice(0, 120);
    const generic = json({ ok: true, message: 'If that account has an email address, a reset code is on its way. It works for 15 minutes.' });
    if (!identifier || !resetLimiter.take(`reset:${clientIp(request)}`) || !resetLimiter.take(`reset:${identifier.toLowerCase()}`)) return generic;
    for (const c of await findCandidates(env, identifier)) {
      if (c.data.active !== 1) continue;
      const profile = (await env.store.get('staff', c.id))?.data;
      const email = normEmail(profile?.email);
      if (!email) continue;
      const code = randomDigits(6);
      await env.store.put(RESETS, c.id, { codeHash: sha256(code), attempts: 0 }, { expiresAt: Math.floor(env.clock().getTime() / 1000) + 15 * 60 });
      await sendEmail(env, email, 'Your password reset code for The Big Box Group', {
        preheader: `Your reset code is ${code}.`,
        greeting: `Hi ${String(profile.name || '').split(' ')[0] || 'there'},`,
        heading: 'Reset your password',
        intro: ['Enter this code on the sign-in page to choose a new password.'],
        code, codeNote: 'It works for 15 minutes.',
        note: 'Didn\u2019t ask for this? You can ignore this email. Your password hasn\u2019t changed.',
      });
      await logActivity(env, { id: c.id, name: profile.name, role: profile.role }, { action: 'password_reset_requested', entity: 'auth', entityId: c.id, summary: `Password reset code sent to ${profile.name}`, companyIds: profile.companyIds || [], ip: clientIp(request) });
    }
    return generic;
  }

  if (path === '/api/auth/reset/confirm' && method === 'POST') {
    const body = await jsonBody(request);
    const identifier = String(body?.identifier || '').slice(0, 120);
    const code = String(body?.code || '').replace(/\D/g, '');
    const password = String(body?.password || '');
    if (!identifier || code.length !== 6) return fail('Enter the 6-digit code from the email.');
    for (const c of await findCandidates(env, identifier)) {
      const r = await env.store.get(RESETS, c.id);
      if (!r) continue;
      if (r.data.codeHash !== sha256(code)) {
        const attempts = Number(r.data.attempts || 0) + 1;
        if (attempts >= 5) await env.store.delete(RESETS, c.id);
        else await env.store.put(RESETS, c.id, { ...r.data, attempts }, { expiresAt: Math.floor(Date.parse(r.createdAt) / 1000) + 15 * 60 });
        continue;
      }
      const profile = (await env.store.get('staff', c.id))?.data;
      const problem = passwordProblem(password, personalBits(profile));
      if (problem) return fail(problem);
      const row = c.data as AuthRow;
      await putAuth(env, c.id, { ...row, ...noPin, pwHash: await hashPassword(password), passwordChangedAt: env.clock().toISOString(), failedAttempts: 0, lockedUntil: null });
      await env.store.delete(RESETS, c.id);
      await deleteSessionsFor(env, c.id);
      await logActivity(env, { id: c.id, name: profile?.name, role: profile?.role }, { action: 'password_reset', entity: 'auth', entityId: c.id, summary: `${profile?.name} reset their password`, companyIds: profile?.companyIds || [], ip: clientIp(request) });
      await securityAlert(env, c.id, 'Your password was reset', '', false, 'Your password for The Big Box Group was reset using an emailed code. If this wasn\u2019t you, contact your administrator straight away.');
      return json({ ok: true });
    }
    return fail('That code is not right or has expired.', 401);
  }

  // signed-in account security
  if (path === '/api/auth/password' && method === 'POST') {
    const account = await currentAccount(request, env);
    if (!account) return fail('Sign in required.', 401);
    const body = await jsonBody(request);
    const row = await getAuth(env, account.id);
    if (!row) return fail('Sign in required.', 401);
    const current = String(body?.current || '');
    const okCurrent = row.pwHash ? await verifyPassword(current, row.pwHash) : (row.pinHash ? await verifyPin(current, row.pinSalt || '', row.pinHash) : false);
    if (!okCurrent) return fail('Your current password is not right.', 401);
    const profile = (await env.store.get('staff', account.id))?.data;
    const problem = passwordProblem(String(body?.password || ''), personalBits(profile));
    if (problem) return fail(problem);
    await putAuth(env, account.id, { ...row, ...noPin, pwHash: await hashPassword(String(body.password)), passwordChangedAt: env.clock().toISOString() });
    await deleteSessionsFor(env, account.id, sha256(getCookie(request, COOKIE)));
    await logActivity(env, account, { action: 'password_changed', entity: 'auth', entityId: account.id, summary: `${account.name} changed their password (other devices signed out)`, companyIds: account.companyIds, ip: clientIp(request) });
    await securityAlert(env, account.id, 'Your password was changed', '', false, 'Your password for The Big Box Group was just changed and your other devices were signed out. If this wasn\u2019t you, reset your password now and tell your administrator.');
    return json({ ok: true });
  }

  if (path === '/api/auth/recovery-codes' && method === 'POST') {
    const account = await currentAccount(request, env);
    if (!account) return fail('Sign in required.', 401);
    const body = await jsonBody(request);
    const row = await getAuth(env, account.id);
    if (!row?.pwHash || !await verifyPassword(String(body?.password || ''), row.pwHash)) return fail('Your password is not right.', 401);
    const rec = await newRecoveryCodes();
    await putAuth(env, account.id, { ...row, recovery: rec.hashes });
    await logActivity(env, account, { action: 'recovery_codes_renewed', entity: 'auth', entityId: account.id, summary: `${account.name} made new recovery codes`, companyIds: account.companyIds, ip: clientIp(request) });
    return json({ recoveryCodes: rec.codes });
  }

  return null;
}

// admin actions on other users' logins (Settings → Users & Access)
export async function userAdminRoutes(request: Request, env: AppEnv, path: string, method: string): Promise<Response | null> {
  const m = path.match(/^\/api\/users\/([^/]+)\/(invite|reset-2fa|unlock|sessions)$/);
  if (path === '/api/users/permissions' && method === 'GET') {
    return json({ subadmin: SUBADMIN_PERMISSIONS, admin: ADMIN_PERMISSIONS, roles: ELEVATED_ROLES });
  }
  if (!m || method !== 'POST') return null;
  const account = await currentAccount(request, env);
  if (!account) return fail('Sign in required.', 401);
  const targetId = decodeURIComponent(m[1]);
  const action = m[2];
  const profile = (await env.store.get('staff', targetId))?.data;
  const row = await getAuth(env, targetId);
  if (!profile || !row) return fail('Account not found.', 404);
  const target = safeAccount(targetId, profile);
  // Main Admins with "users.manage" can act on anyone. Others may only send driver/labour invites they manage (checked in api.ts rules).
  const allowed = account.role === 'admin' && account.adminPermissions.includes('users.manage');
  if (!allowed) return fail('Only a Main Admin who manages users can do this.', 403);
  if (targetId === account.id && action !== 'invite') return fail('Use your own account settings for this.', 409);

  if (action === 'invite') {
    const token = await issueTicket(env, targetId, 'invite', 72 * 3600);
    const link = `${env.config.publicUrl || new URL(request.url).origin}/#setup=${encodeURIComponent(token)}`;
    let emailed = false;
    if (target.email) {
      emailed = await sendEmail(env, target.email, 'Set up your login for The Big Box Group', {
        preheader: `${account.name} has set up a login for you.`,
        greeting: `Hi ${String(target.name || '').split(' ')[0] || 'there'},`,
        heading: 'Your login is ready to set up',
        intro: [`${account.name} has set up a ${roleLabel(target.kind || target.role)} login for you at The Big Box Group.`, 'Choose your password to get started. After that, each time you sign in we\u2019ll email you a 6-digit code.'],
        button: { label: 'Set up my login', url: link },
        note: 'This link works for 3 days. If you weren\u2019t expecting it, you can ignore this email.',
      }) && env.mail.enabled;
    }
    await logActivity(env, account, { action: 'invite_sent', entity: 'staff', entityId: targetId, summary: `${account.name} ${emailed ? 'emailed' : 'created'} a setup link for ${target.name}`, companyIds: target.companyIds, ip: clientIp(request) });
    return json({ ok: true, emailed, link });
  }
  if (action === 'reset-2fa') {
    await putAuth(env, targetId, { ...row, totpEnc: undefined, totpPendingEnc: undefined, totpLastStep: undefined, mfaMethod: 'email', recovery: [] });
    await deleteSessionsFor(env, targetId);
    await logActivity(env, account, { action: 'mfa_reset', entity: 'auth', entityId: targetId, summary: `${account.name} reset two-factor authentication for ${target.name}`, companyIds: target.companyIds, ip: clientIp(request) });
    await securityAlert(env, targetId, `Two-factor reset for ${target.name}`, `${account.name} reset two-factor authentication for ${target.name}.`, true, `${account.name} reset two-factor authentication on your account. Sign-in codes will now be emailed to you.`);
    return json({ ok: true });
  }
  if (action === 'unlock') {
    await putAuth(env, targetId, { ...row, failedAttempts: 0, lockedUntil: null });
    await logActivity(env, account, { action: 'unlocked', entity: 'auth', entityId: targetId, summary: `${account.name} unlocked ${target.name}'s login`, companyIds: target.companyIds, ip: clientIp(request) });
    return json({ ok: true });
  }
  if (action === 'sessions') {
    await deleteSessionsFor(env, targetId);
    await logActivity(env, account, { action: 'signed_out', entity: 'auth', entityId: targetId, summary: `${account.name} signed ${target.name} out of all devices`, companyIds: target.companyIds, ip: clientIp(request) });
    return json({ ok: true });
  }
  return null;
}

export const maskEmail = (e: string) => String(e).replace(/^(.)(.*)(@.*)$/, (_m, a, b, c) => a + '*'.repeat(Math.min(6, b.length)) + c);
export const roleLabel = (r: string) => ({ admin: 'Main Admin', subadmin: 'Admin', subcontractor: 'Sub-contractor', manager: 'Manager', staff: 'Staff', payments: 'Payments', support: 'Customer service', driver: 'Driver', labour: 'Labour' } as Record<string, string>)[r] || r;

/** Security summary for the Users list (no secrets). */
export async function loginSecuritySummary(env: AppEnv) {
  const out: Record<string, { mfa: string; password: boolean; pin: boolean; locked: boolean; email: boolean; lastLoginAt?: string }> = {};
  const now = env.clock().toISOString();
  for (const r of await env.store.list(AUTH)) {
    const a = r.data as AuthRow;
    out[r.id] = { mfa: a.totpEnc && a.mfaMethod !== 'email' ? 'app' : 'email', password: !!a.pwHash, pin: !!a.pinHash, locked: !!(a.lockedUntil && a.lockedUntil > now), email: !!a.email, lastLoginAt: a.lastLoginAt };
  }
  return out;
}
