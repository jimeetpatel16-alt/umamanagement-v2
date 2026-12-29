// Settings → Driver documents, Notifications and Security (Main Admins only).
// Values are checked here and saved inside settings/config.
import type { AppEnv } from './env.js';
import { sendEmail } from './email.js';
import { currentAccount, fail, json, jsonBody, securitySettings } from './auth.js';
import { complianceSettings } from './compliance.js';
import { EVENT_TYPES } from './notify.js';
import { logActivity } from './activity.js';
import { TIME_ZONE } from './jobs.js';

const int = (v: unknown, lo: number, hi: number) => { const n = Number(v); return Number.isInteger(n) && n >= lo && n <= hi ? n : null; };

function cleanCompliance(b: any, errors: string[]) {
  const out: Record<string, unknown> = {};
  if (b.documentTypes !== undefined) {
    if (!Array.isArray(b.documentTypes) || !b.documentTypes.length || b.documentTypes.length > 30) errors.push('Add between 1 and 30 document types.');
    else {
      const keys = new Set<string>();
      out.documentTypes = b.documentTypes.map((t: any, i: number) => {
        const label = String(t?.label || '').trim().slice(0, 80);
        let key = String(t?.key || label).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);
        if (!label) errors.push(`Document type ${i + 1} needs a name.`);
        if (key.length < 2) key = `doc_${i + 1}`;
        while (keys.has(key)) key = `${key}_2`.slice(0, 40);
        keys.add(key);
        return { key, label, required: !!t?.required, expiry: ['required', 'optional', 'none'].includes(t?.expiry) ? t.expiry : 'optional', ...(t?.help ? { help: String(t.help).slice(0, 200) } : {}) };
      });
    }
  }
  if (b.reminderDays !== undefined) {
    const days = (Array.isArray(b.reminderDays) ? b.reminderDays : String(b.reminderDays).split(/[\s,]+/)).filter((x: any) => String(x).trim() !== '').map((x: any) => int(x, 0, 365));
    if (!days.length || days.some((d: any) => d === null)) errors.push('Reminder days must be whole numbers from 0 to 365.');
    else out.reminderDays = [...new Set(days as number[])].sort((a, b) => b - a).slice(0, 10);
  }
  if (b.overdueEveryDays !== undefined) { const n = int(b.overdueEveryDays, 1, 60); if (n === null) errors.push('Repeat overdue reminders every 1–60 days.'); else out.overdueEveryDays = n; }
  for (const k of ['registrationOpen', 'blockOverdueDrivers']) if (b[k] !== undefined) out[k] = !!b[k];
  return out;
}

const SECURITY_LIMITS: Record<string, [number, number, string]> = {
  idleMinutes: [5, 240, 'Inactivity sign-out must be 5–240 minutes.'],
  elevatedSessionHours: [1, 24, 'Admin session length must be 1–24 hours.'],
  portalSessionDays: [1, 60, 'Driver session length must be 1–60 days.'],
  maxFailedAttempts: [3, 10, 'Lock after 3–10 wrong attempts.'],
  lockMinutes: [5, 1440, 'Lock for 5–1440 minutes.'],
};

function cleanPrefs(b: any) {
  const pick = (o: any) => Object.fromEntries(Object.entries(o || {}).filter(([k, v]) => k in EVENT_TYPES && typeof v === 'boolean'));
  return { email: pick(b?.email), sms: pick(b?.sms) };
}

export async function settingsRoutes(request: Request, env: AppEnv, path: string, method: string) {
  if (path === '/api/settings/test-email' && method === 'POST') return testEmail(request, env);
  if (path !== '/api/settings/platform') return null;
  const account = await currentAccount(request, env);
  if (!account) return fail('Sign in required.', 401);
  if (account.role !== 'admin' || !account.adminPermissions.includes('settings.manage')) return fail('Only Main Admins with settings access can change this.', 403);
  const read = async () => {
    const cfg = (await env.store.get('settings', 'config'))?.data || {};
    return {
      compliance: await complianceSettings(env),
      security: await securitySettings(env),
      notifications: { defaults: cleanPrefs(cfg.notifications), types: EVENT_TYPES },
      smsAvailable: !!env.sms, emailAvailable: env.mail.enabled,
      email: { provider: env.mail.provider, from: env.mail.from, testSender: env.mail.from === 'onboarding@resend.dev' },
      lastCheck: (await env.store.get('_jobs', 'last-daily'))?.data || null, timeZone: TIME_ZONE,
    };
  };
  if (method === 'GET') return json(await read());
  if (method !== 'PUT') return fail('Method not allowed.', 405);
  const body = await jsonBody(request);
  if (!body || typeof body !== 'object') return fail('Nothing to save.', 400);
  const errors: string[] = [];
  const doc = await env.store.get('settings', 'config');
  const cfg: any = { ...(doc?.data || {}) };
  const changed: string[] = [];
  if (body.compliance) { cfg.compliance = { ...(cfg.compliance || {}), ...cleanCompliance(body.compliance, errors) }; changed.push('driver documents'); }
  if (body.security) {
    const sec: Record<string, number> = { ...(cfg.security || {}) };
    for (const [k, [lo, hi, msg]] of Object.entries(SECURITY_LIMITS)) if (body.security[k] !== undefined) { const n = int(body.security[k], lo, hi); if (n === null) errors.push(msg); else sec[k] = n; }
    cfg.security = sec; changed.push('security');
  }
  if (body.notifications) { cfg.notifications = cleanPrefs(body.notifications); changed.push('notification defaults'); }
  if (errors.length) return fail(errors.join(' '), 400);
  await env.store.put('settings', 'config', cfg);
  await logActivity(env, account, { action: 'settings_changed', entity: 'settings', entityId: 'config', summary: `${account.name} changed ${changed.join(', ') || 'settings'}`, companyIds: [] });
  return json({ ok: true, ...(await read()) });
}

// Sends a short email to the signed-in admin, to check the email set-up works.
async function testEmail(request: Request, env: AppEnv) {
  const account = await currentAccount(request, env);
  if (!account) return fail('Sign in required.', 401);
  if (account.role !== 'admin' || !account.adminPermissions.includes('settings.manage')) return fail('Only Main Admins with settings access can do this.', 403);
  const profile = (await env.store.get('staff', account.id))?.data || {};
  const to = String(profile.email || '').trim();
  if (!to) return fail('Add your email address on your login first (Users and access), then try again.', 400);
  if (!env.mail.enabled) return fail('Email isn\u2019t set up yet. Add RESEND_API_KEY in Cloudflare (Settings > Variables and secrets).', 400);
  const ok = await sendEmail(env, to, 'Test email from The Big Box Group', {
    heading: 'Emails are working',
    intro: ['This is a test from The Big Box Group. If you can read it, sign-in codes, invites and notifications will reach people too.'],
    rows: [['Sent from', env.mail.from], ['Sent through', env.mail.provider === 'resend' ? 'Resend' : 'SendGrid']],
  });
  if (!ok) return fail(env.mail.provider === 'resend' ? 'Resend refused the email. Check the API key, and that the sending domain is verified in Resend.' : 'The email could not be sent. Check the email settings.', 502);
  return json({ ok: true, to });
}
