// The daily compliance check: expiry reminders and overdue alerts.
//
// Runs once a day (7am in the business's time zone) from inside the server,
// and can also be started by the AWS EventBridge schedule (POST /api/cron/daily
// with the CRON_SECRET header) or by a Main Admin ("Run now"). A lock makes
// sure only one server instance does the work each day, and every reminder is
// recorded on the document so nobody gets the same reminder twice.
import type { AppEnv } from './env.js';
import { complianceSettings } from './compliance.js';
import { DOCS, recheckCompliance } from './routes-onboarding.js';
import { driverRecipients, notify, recipientsFor } from './notify.js';
import { logActivity } from './activity.js';
import { driverCompanyIds } from './access.js';
import { currentAccount, fail, json } from './auth.js';
import { safeEqual } from './security/crypto.js';

export const TIME_ZONE = process.env.APP_TIMEZONE || 'Australia/Sydney';

/** Today's date (YYYY-MM-DD) where the business is. */
export function localToday(env: AppEnv, tz = TIME_ZONE) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(env.clock());
}
export function localHour(env: AppEnv, tz = TIME_ZONE) {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hour12: false }).format(env.clock()));
}
const daysBetween = (from: string, to: string) => Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400_000);

/** Which reminder (if any) is due for a document today. */
export function dueReminder(expiryDate: string, today: string, reminderDays: number[], overdueEvery: number, sent: string[]) {
  const days = daysBetween(today, expiryDate);
  if (days < 0) {
    const idx = Math.floor((-days - 1) / overdueEvery);
    const key = `overdue-${idx}`;
    return sent.includes(key) ? null : { key, days, kind: 'expired' as const };
  }
  // The closest reminder point we've reached (e.g. 25 days left → the 30-day reminder).
  const reached = [...reminderDays].sort((a, b) => a - b).find((d) => days <= d);
  if (reached === undefined) return null;
  const key = reached === 0 ? 'day-0' : `before-${reached}`;
  // Don't send an earlier, longer reminder after a later one (e.g. a late upload).
  const laterSent = sent.some((k) => k === 'day-0' || (k.startsWith('before-') && Number(k.slice(7)) <= reached));
  if (sent.includes(key) || (laterSent && key !== 'day-0')) return null;
  return { key, days, kind: days === 0 ? ('today' as const) : ('expiring' as const) };
}

export type DailySummary = { date: string; reminders: number; expiredMarked: number; driversChecked: number; driversOverdue: number; digests: number; invoicesOverdue: number; ranAt: string; trigger: string };

export async function runDailyCompliance(env: AppEnv, trigger: 'schedule' | 'cron' | 'manual' = 'schedule', force = false): Promise<DailySummary | null> {
  const today = localToday(env);
  if (!force) {
    const got = await env.store.put('_jobs', `daily-${today}`, { startedAt: env.clock().toISOString(), trigger }, { ifNotExists: true, expiresAt: Math.floor(env.clock().getTime() / 1000) + 3 * 86400 });
    if (!got) return null; // another instance already ran today
  }
  const settings = await complianceSettings(env);
  const typeLabel = (k: string) => settings.documentTypes.find((t) => t.key === k)?.label || k;
  const drivers = new Map((await env.store.list('drivers')).map((d) => [d.id, d.data]));
  const digest = new Map<string, { recipient: any; lines: string[]; companyIds: Set<string> }>();
  const touchedDrivers = new Set<string>();
  let reminders = 0, expiredMarked = 0;

  for (const d of await env.store.list(DOCS)) {
    const doc = d.data;
    if (doc.deleted || !doc.expiryDate || !['approved', 'pending', 'expired'].includes(doc.status)) continue;
    const driver = drivers.get(doc.driverId);
    if (!driver || driver.active === false || ['rejected'].includes(driver.onboardingStatus)) continue;
    const sent: string[] = Array.isArray(doc.remindersSent) ? doc.remindersSent : [];
    const due = dueReminder(doc.expiryDate, today, settings.reminderDays, settings.overdueEveryDays, sent);
    const next: any = { ...doc };
    if (due?.kind === 'expired' || daysBetween(today, doc.expiryDate) < 0) {
      if (doc.status === 'approved') { next.status = 'expired'; expiredMarked++; touchedDrivers.add(doc.driverId); }
    }
    if (due) {
      next.remindersSent = [...sent, due.key];
      const label = typeLabel(doc.type);
      const when = due.kind === 'expired' ? `expired ${-due.days} day${due.days === -1 ? '' : 's'} ago (${doc.expiryDate})` : due.kind === 'today' ? 'expires today' : `expires in ${due.days} day${due.days === 1 ? '' : 's'} (${doc.expiryDate})`;
      await notify(env, await driverRecipients(env, doc.driverId), {
        type: due.kind === 'expired' ? 'document_expired' : 'document_expiring',
        title: due.kind === 'expired' ? `Your ${label.toLowerCase()} has expired` : `Your ${label.toLowerCase()} ${due.kind === 'today' ? 'expires today' : `expires in ${due.days} days`}`,
        body: `Your ${label.toLowerCase()} ${when}. Upload the new one on your profile page${due.kind === 'expired' && settings.blockOverdueDrivers ? ' — you can\u2019t start work until it\u2019s approved' : ''}.`,
        link: 'onboarding', driverId: doc.driverId, documentId: d.id,
      });
      reminders++;
      const companies = driverCompanyIds(driver);
      for (const r of await recipientsFor(env, { companyIds: companies, permission: 'drivers.view' })) {
        const entry = digest.get(r.id) || { recipient: r, lines: [], companyIds: new Set<string>() };
        entry.lines.push(`${driver.name}: ${label} ${when}`);
        companies.forEach((c) => entry.companyIds.add(c));
        digest.set(r.id, entry);
      }
    }
    if (JSON.stringify(next) !== JSON.stringify(doc)) await env.store.put(DOCS, d.id, next);
  }

  // Drivers whose required documents expired (or are valid again).
  let driversOverdue = 0;
  const allDocs = (await env.store.list(DOCS)).filter((d) => !d.data.deleted);
  for (const [id, v] of drivers) {
    if (!['approved', 'compliance_overdue'].includes(v.onboardingStatus)) continue;
    const after = await recheckCompliance(env, id, null, allDocs.filter((d) => d.data.driverId === id), settings);
    if (after?.onboardingStatus === 'compliance_overdue') driversOverdue++;
  }
  void touchedDrivers;

  // One summary per reviewer instead of one message per document.
  for (const { recipient, lines, companyIds } of digest.values()) {
    const expired = lines.filter((l) => l.includes('expired')).length;
    await notify(env, [recipient], {
      type: expired ? 'document_expired' : 'document_expiring',
      title: `Document expiry: ${lines.length} reminder${lines.length === 1 ? '' : 's'} today${expired ? ` (${expired} expired)` : ''}`,
      body: lines.slice(0, 30).join('\n') + (lines.length > 30 ? `\n…and ${lines.length - 30} more` : ''),
      link: 'documents', companyIds: [...companyIds],
    });
  }

  const invoicesOverdue = await flagOverdueInvoices(env, today);
  const summary: DailySummary = { date: today, reminders, expiredMarked, driversChecked: drivers.size, driversOverdue, digests: digest.size, invoicesOverdue, ranAt: env.clock().toISOString(), trigger };
  await env.store.put('_jobs', 'last-daily', summary);
  await logActivity(env, null, { action: 'data_update', entity: 'system', entityId: 'daily-compliance', summary: `Daily compliance check: ${reminders} reminder${reminders === 1 ? '' : 's'} sent, ${expiredMarked} document${expiredMarked === 1 ? '' : 's'} expired, ${driversOverdue} driver${driversOverdue === 1 ? '' : 's'} overdue`, companyIds: [] });
  return summary;
}

function addDays(date: string, n: number) {
  return new Date(Date.parse(date + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
}
/** Tells Main Admins and Managers once when a sent invoice passes its due date. */
export async function flagOverdueInvoices(env: AppEnv, today: string) {
  const settings = (await env.store.get('settings', 'config'))?.data || {};
  const defaultTerms = Number(settings.invoiceTermsDays ?? 14) || 0;
  const late: { id: string; data: any; due: string }[] = [];
  for (const d of await env.store.list('invoices')) {
    const inv = d.data || {};
    if (inv.status !== 'Sent' || inv.overdueNotifiedAt) continue;
    const issued = String(inv.issuedDate || inv.createdAt || '').slice(0, 10);
    if (!issued) continue;
    const due = inv.dueDate || addDays(issued, inv.termsDays != null ? Number(inv.termsDays) || 0 : defaultTerms);
    if (due < today) late.push({ id: d.id, data: inv, due });
  }
  if (!late.length) return 0;
  const money = (n: number) => '$' + n.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const total = (inv: any) => (Number(inv.subtotal ?? inv.total) || 0) * (settings.invoiceGst === 'add10' ? 1.1 : 1);
  const lines = late.map((l) => `${l.data.invoiceRef} ${l.data.companyName}: ${money(total(l.data))}, due ${l.due}`);
  const recipients = (await recipientsFor(env, { includeManagers: true })).filter((r) => r.account.role !== 'admin' || r.account.adminPermissions.includes('finance.view'));
  await notify(env, recipients, {
    type: 'invoice_overdue',
    title: late.length === 1 ? `Invoice ${late[0].data.invoiceRef} is overdue` : `${late.length} invoices are overdue`,
    body: lines.slice(0, 30).join('\n'),
    link: 'invoices',
  });
  for (const l of late) await env.store.put('invoices', l.id, { ...l.data, overdueNotifiedAt: env.clock().toISOString() });
  return late.length;
}

/** Checks every 15 minutes whether today's run (from 7am) has happened yet. */
export function startScheduler(env: AppEnv, hour = 7) {
  const tick = () => {
    if (localHour(env) >= hour) runDailyCompliance(env, 'schedule').catch((e) => console.error('Daily compliance check failed', e));
  };
  setTimeout(tick, 30_000);
  return setInterval(tick, 15 * 60_000);
}

export async function jobRoutes(request: Request, env: AppEnv, path: string, method: string) {
  if (path === '/api/cron/daily' && method === 'POST') {
    const secret = request.headers.get('x-cron-secret') || '';
    if (!env.config.cronSecret || !safeEqual(secret, env.config.cronSecret)) return fail('Not allowed.', 403);
    const summary = await runDailyCompliance(env, 'cron');
    return json({ ok: true, ran: !!summary, summary: summary || (await env.store.get('_jobs', 'last-daily'))?.data || null });
  }
  if (path === '/api/jobs/compliance' && (method === 'GET' || method === 'POST')) {
    const account = await currentAccount(request, env);
    if (!account) return fail('Sign in required.', 401);
    if (account.role !== 'admin') return fail('Only Main Admins can do this.', 403);
    if (method === 'POST') {
      const summary = await runDailyCompliance(env, 'manual', true);
      return json({ ok: true, summary });
    }
    return json({ last: (await env.store.get('_jobs', 'last-daily'))?.data || null, timeZone: TIME_ZONE });
  }
  return null;
}
