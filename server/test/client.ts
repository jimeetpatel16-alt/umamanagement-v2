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

/** Sign in with the original mobile + 4-digit PIN flow. */
export async function pinLogin(base: string, mobile: string, pin: string, pick?: (a: any) => boolean) {
  const c = new Client(base);
  const look = await c.post('/api/auth/lookup', { mobile });
  const acct = pick ? look.data.accounts.find(pick) : look.data.accounts[0];
  if (!acct) throw new Error('no account for ' + mobile);
  const r = await c.post('/api/auth/verify', { staffId: acct.id, pin });
  if (r.status !== 200) throw new Error(`login failed ${r.status} ${JSON.stringify(r.data)}`);
  return c;
}
