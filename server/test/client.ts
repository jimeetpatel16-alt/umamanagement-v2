// Minimal HTTP client with a cookie jar, used by the API tests.
export class Client {
  cookie = '';
  constructor(public base: string) {}
  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const h: Record<string, string> = { 'x-requested-with': 'uma', ...headers };
    if (this.cookie) h.cookie = this.cookie;
    let payload: any;
    if (body instanceof Uint8Array) payload = body;
    else if (body !== undefined) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(this.base + path, { method, headers: h, body: payload, redirect: 'manual' });
    const set = res.headers.getSetCookie();
    for (const c of set) {
      const [pair] = c.split(';');
      const [name, value] = pair.split('=');
      const jar = new Map(this.cookie ? this.cookie.split('; ').map((x) => x.split('=') as [string, string]) : []);
      if (/Max-Age=0/i.test(c) || value === '') jar.delete(name); else jar.set(name, value);
      this.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    const type = res.headers.get('content-type') || '';
    const data: any = type.includes('json') ? await res.json() : new Uint8Array(await res.arrayBuffer());
    return { status: res.status, data, headers: res.headers };
  }
  get(p: string) { return this.req('GET', p); }
  post(p: string, b?: unknown) { return this.req('POST', p, b ?? {}); }
  put(p: string, b?: unknown) { return this.req('PUT', p, b ?? {}); }
  patch(p: string, b?: unknown) { return this.req('PATCH', p, b ?? {}); }
  del(p: string) { return this.req('DELETE', p); }
}

import { totpCode, currentStep } from '../src/security/totp.js';
import { advance, testNow } from './clock.js';

/** Authenticator secrets remembered per account, like a phone app would. */
export const authenticator = new Map<string, string>();
/** A fresh code each call: codes can't be reused, so move the test clock to the next 30-second step first. */
export function nextCode(secret: string) { advance(31_000); return totpCode(secret, currentStep(testNow())); }

/** Emails the test server has "sent"; set by startTestServer. */
let mailbox: () => Array<{ to: string; subject: string; text: string }> = () => [];
export function useMailbox(fn: typeof mailbox) { mailbox = fn; }
/** The newest emailed sign-in code (to one address, if given). */
export function lastCode(to?: string) {
  const mail = mailbox().filter((m) => /^\d{6} is your/.test(m.subject) && (!to || m.to === to)).pop();
  if (!mail) throw new Error('no sign-in code was emailed' + (to ? ' to ' + to : ''));
  return mail.subject.slice(0, 6);
}

type Opts = { newPassword?: string; pick?: (a: any) => boolean; email?: string };

/** Follows the sign-in steps the server asks for until there's a session. */
export async function finishSignIn(c: Client, r: any, identifier: string, opts: Opts = {}) {
  for (let i = 0; i < 6; i++) {
    if (r.status !== 200) throw new Error(`sign-in step failed ${r.status} ${JSON.stringify(r.data)}`);
    const d = r.data;
    if (d.user) return r;
    if (d.setup) r = await c.post('/api/auth/setup/password', { ticket: d.ticket, password: opts.newPassword || 'Str0ng!Passphrase#2026' });
    else if (d.needEmail) r = await c.post('/api/auth/mfa/email', { ticket: d.ticket, email: opts.email || `${String(identifier).replace(/[^a-z0-9]/gi, '').toLowerCase()}@test.example` });
    else if (d.mfa && d.via === 'email') r = await c.post('/api/auth/mfa', { ticket: d.ticket, code: lastCode() });
    else if (d.mfa) {
      const key = authenticator.get(identifier);
      if (!key) throw new Error('no authenticator secret for ' + identifier);
      r = await c.post('/api/auth/mfa', { ticket: d.ticket, code: nextCode(key) });
    } else throw new Error('unexpected sign-in step ' + JSON.stringify(d));
  }
  throw new Error('sign-in did not finish');
}

/** Sign in like a person would: identifier + password/PIN, then the emailed code (or app code). */
export async function login(base: string, identifier: string, secret: string, opts: Opts = {}) {
  const c = new Client(base);
  let r = await c.post('/api/auth/login', { identifier, secret });
  if (r.data?.choose) {
    const pick = opts.pick ? r.data.choose.find(opts.pick) : r.data.choose[0];
    r = await c.post('/api/auth/login', { identifier, secret, staffId: pick.id });
  }
  if (r.status !== 200) throw new Error(`login failed ${r.status} ${JSON.stringify(r.data)}`);
  r = await finishSignIn(c, r, identifier, opts);
  (c as any).user = r.data.user;
  (c as any).recoveryCodes = r.data.recoveryCodes;
  return c;
}

/** Invite or first-time setup: set the password, then the second step. */
export async function completeSetup(c: Client, ticket: string, needs: string[], identifier: string, password: string) {
  const r = needs.includes('password') ? await c.post('/api/auth/setup/password', { ticket, password }) : { status: 200, data: { setup: false } };
  return finishSignIn(c, r, identifier, { newPassword: password });
}

/** Switch a signed-in account to an authenticator app (as in My account). */
export async function useAuthenticatorApp(c: Client, identifier: string, password: string) {
  const s = await c.post('/api/auth/totp/start', { password });
  if (s.status !== 200) throw new Error('totp start ' + JSON.stringify(s.data));
  authenticator.set(identifier, s.data.secret);
  const r = await c.post('/api/auth/totp/confirm', { code: nextCode(s.data.secret) });
  if (r.status !== 200) throw new Error('totp confirm ' + JSON.stringify(r.data));
  return r.data.recoveryCodes as string[];
}

/** Original mobile + 4-digit PIN sign-in (drivers and labour). */
export async function pinLogin(base: string, mobile: string, pin: string, pick?: (a: any) => boolean) {
  return login(base, mobile, pin, { pick });
}
