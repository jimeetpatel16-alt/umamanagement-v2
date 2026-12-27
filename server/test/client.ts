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

/**
 * Sign in like a person would: identifier + password/PIN, then (for admin-type
 * accounts) first-time setup or the authenticator code.
 */
export async function login(base: string, identifier: string, secret: string, opts: { newPassword?: string; pick?: (a: any) => boolean } = {}) {
  const c = new Client(base);
  let r = await c.post('/api/auth/login', { identifier, secret });
  if (r.data?.choose) {
    const pick = opts.pick ? r.data.choose.find(opts.pick) : r.data.choose[0];
    r = await c.post('/api/auth/login', { identifier, secret, staffId: pick.id });
  }
  if (r.status !== 200) throw new Error(`login failed ${r.status} ${JSON.stringify(r.data)}`);
  if (r.data.setup) r = await completeSetup(c, r.data.ticket, r.data.needs, identifier, opts.newPassword || 'Str0ng!Passphrase#2026');
  else if (r.data.mfa) {
    const secretKey = authenticator.get(identifier);
    if (!secretKey) throw new Error('no authenticator secret for ' + identifier);
    r = await c.post('/api/auth/mfa', { ticket: r.data.ticket, code: nextCode(secretKey) });
  }
  if (r.status !== 200 || !r.data.user) throw new Error(`login step failed ${r.status} ${JSON.stringify(r.data)}`);
  (c as any).user = r.data.user;
  (c as any).recoveryCodes = r.data.recoveryCodes;
  return c;
}

export async function completeSetup(c: Client, ticket: string, needs: string[], identifier: string, password: string) {
  let t = ticket;
  if (needs.includes('password')) {
    const p = await c.post('/api/auth/setup/password', { ticket: t, password });
    if (p.status !== 200) throw new Error('setup password ' + JSON.stringify(p.data));
    if (p.data.user) return p;
    if (p.data.ticket) t = p.data.ticket;
    if (!p.data.needs?.includes('totp')) return p;
  }
  const s = await c.post('/api/auth/setup/totp', { ticket: t });
  if (s.status !== 200) throw new Error('setup totp ' + JSON.stringify(s.data));
  authenticator.set(identifier, s.data.secret);
  return c.post('/api/auth/setup/totp/confirm', { ticket: t, code: totpCode(s.data.secret, currentStep(testNow())) });
}

/** Original mobile + 4-digit PIN sign-in (drivers and labour). */
export async function pinLogin(base: string, mobile: string, pin: string, pick?: (a: any) => boolean) {
  return login(base, mobile, pin, { pick });
}
