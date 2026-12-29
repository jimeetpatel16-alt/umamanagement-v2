// Forms on the public website: "Hire a labourer", "Register for work" and
// the newsletter sign-up. Each one is saved in `enquiries` and emailed to the
// office. Main Admins read them on the Website enquiries page.
import { randomUUID } from 'node:crypto';
import type { AppEnv } from './env.js';
import { clientIp, currentAccount, fail, json, jsonBody, normEmail } from './auth.js';
import { RateLimiter } from './security/policy.js';

export const ENQUIRIES = 'enquiries';
const DEFAULT_TO = 'info@umamanagement.com.au';
const limiter = new RateLimiter(10, 60 * 60_000);
export const SERVICES = ['Process Workers', 'Pickers & Packers', 'General Labourer', 'Assemblers', 'Forklift Drivers', 'Store Persons', 'Warehouse Cleaners', 'Courier Delivery', 'Delivery Drivers'];
const WORK_RIGHTS = ['PR', 'TR', 'Citizens', 'Students', 'Spouses', 'Work Visa'];

type Field = { key: string; label: string; max: number; required?: boolean; kind?: 'email' | 'phone' | 'date' | 'time' | 'number'; options?: string[] };
const FORMS: Record<string, { title: string; fields: Field[] }> = {
  hire: {
    title: 'Hire a labourer',
    fields: [
      { key: 'name', label: 'Name', max: 80, required: true },
      { key: 'phone', label: 'Phone', max: 20, required: true, kind: 'phone' },
      { key: 'email', label: 'Email', max: 120, required: true, kind: 'email' },
      { key: 'location', label: 'Location', max: 160, required: true },
      { key: 'service', label: 'Service', max: 40, required: true, options: SERVICES },
      { key: 'time', label: 'Time', max: 10, kind: 'time' },
      { key: 'date', label: 'Date', max: 10, kind: 'date' },
      { key: 'note', label: 'Note', max: 2000 },
    ],
  },
  job: {
    title: 'Register for work',
    fields: [
      { key: 'firstName', label: 'First name', max: 60, required: true },
      { key: 'lastName', label: 'Last name', max: 60, required: true },
      { key: 'email', label: 'Email', max: 120, required: true, kind: 'email' },
      { key: 'street', label: 'Street address', max: 160, required: true },
      { key: 'street2', label: 'Street address line 2', max: 160 },
      { key: 'suburb', label: 'Suburb', max: 80, required: true },
      { key: 'state', label: 'State', max: 40, required: true },
      { key: 'postcode', label: 'Postcode', max: 10, required: true },
      { key: 'country', label: 'Country', max: 60, required: true },
      { key: 'mobile', label: 'Mobile', max: 20, required: true, kind: 'phone' },
      { key: 'alternate', label: 'Alternate number', max: 20, kind: 'phone' },
      { key: 'emergency', label: 'Emergency contact number', max: 20, required: true, kind: 'phone' },
      { key: 'hours', label: 'Availability (hours per week)', max: 4, required: true, kind: 'number' },
      { key: 'workRights', label: 'Work rights', max: 20, required: true, options: WORK_RIGHTS },
      { key: 'role', label: 'Work you want', max: 40, options: SERVICES },
      { key: 'note', label: 'About you', max: 2000 },
    ],
  },
  newsletter: { title: 'Newsletter sign-up', fields: [{ key: 'email', label: 'Email', max: 120, required: true, kind: 'email' }] },
};

function check(f: Field, raw: unknown): { value?: string; error?: string } {
  let v = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, f.max);
  if (f.key === 'note') v = String(raw ?? '').trim().slice(0, f.max);
  if (!v) return f.required ? { error: `Enter ${f.label.toLowerCase()}.` } : { value: '' };
  if (f.kind === 'email') { v = normEmail(v); if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) return { error: 'Enter a valid email address.' }; }
  if (f.kind === 'phone' && !/^[+\d][\d ()-]{6,19}$/.test(v)) return { error: `Enter a valid ${f.label.toLowerCase()}.` };
  if (f.kind === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return { error: 'Choose a date.' };
  if (f.kind === 'time' && !/^\d{2}:\d{2}$/.test(v)) return { error: 'Choose a time.' };
  if (f.kind === 'number' && !(/^\d{1,3}$/.test(v) && Number(v) <= 168)) return { error: 'Enter your available hours as a number.' };
  if (f.options && !f.options.includes(v)) return { error: `Choose ${f.label.toLowerCase()}.` };
  return { value: v };
}

export async function publicRoutes(request: Request, env: AppEnv, path: string, method: string) {
  if (path === '/api/public/enquiry' && method === 'POST') {
    const body = await jsonBody(request);
    const kind = String(body?.kind || '');
    const form = FORMS[kind];
    if (!form) return fail('Unknown form.');
    // Bots fill the hidden "website" box; pretend it worked.
    if (String(body?.website || '').trim()) return json({ ok: true });
    if (!limiter.take(`enq:${clientIp(request)}`)) return fail('Too many messages from this connection. Please call us instead.', 429);
    const data: Record<string, string> = {};
    for (const f of form.fields) {
      const r = check(f, body?.fields?.[f.key]);
      if (r.error) return fail(r.error);
      data[f.key] = r.value || '';
    }
    const at = env.clock().toISOString(), id = `${at}_${randomUUID().slice(0, 8)}`;
    const cfg = (await env.store.get('settings', 'config'))?.data || {};
    const to = normEmail(cfg.enquiryEmail) || DEFAULT_TO;
    const lines = form.fields.filter((f) => data[f.key]).map((f) => `${f.label}: ${data[f.key]}`);
    const who = kind === 'job' ? `${data.firstName} ${data.lastName}` : kind === 'hire' ? data.name : data.email;
    const emailed = await env.mail.send({
      to,
      subject: `${form.title}: ${who}${kind === 'hire' ? ` (${data.service})` : ''}`,
      text: `New ${form.title.toLowerCase()} from the website.\n\n${lines.join('\n')}\n\nSent ${new Date(at).toLocaleString('en-AU', { timeZone: 'Australia/Sydney' })}.`,
    }).catch(() => false);
    await env.store.put(ENQUIRIES, id, { kind, title: form.title, fields: data, at, emailed: !!emailed, read: false }, { createdAt: at });
    return json({ ok: true }, 201);
  }
  if (path === '/api/public/enquiries') {
    const account = await currentAccount(request, env);
    if (!account) return fail('Sign in required.', 401);
    if (account.role !== 'admin') return fail('Only Main Admins can see website enquiries.', 403);
    if (method === 'GET') {
      const rows = (await env.store.list(ENQUIRIES)).map((r) => ({ id: r.id, ...r.data })).sort((a: any, b: any) => (a.at < b.at ? 1 : -1));
      return json({ enquiries: rows.slice(0, 500) });
    }
    if (method === 'POST') {
      const body = await jsonBody(request);
      const doc = await env.store.get(ENQUIRIES, String(body?.id || ''));
      if (!doc) return fail('Not found.', 404);
      if (body?.delete === true) await env.store.delete(ENQUIRIES, doc.id);
      else await env.store.put(ENQUIRIES, doc.id, { ...doc.data, read: body?.read !== false });
      return json({ ok: true });
    }
  }
  return null;
}
