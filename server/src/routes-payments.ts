// Payment sheets: a Main Admin or Admin shares "what we owe for this company
// between these dates" with the payments team. A sheet stores only the company,
// the dates and who it's shared with; its lines are worked out from the daily
// records (driver pay) or approved labour logs (worker pay) each time it is opened,
// so it is always up to date. The payments team marks lines Paid on the sheet,
// which marks the record or labour log itself as paid.
import { randomUUID } from 'node:crypto';
import { sendEmail } from './email.js';
import type { AppEnv } from './env.js';
import { Account, recordInScope, subadminScope } from './access.js';
import { currentAccount, fail, json, jsonBody, clientIp } from './auth.js';
import { logActivity } from './activity.js';
import { canSeeBank, formatBsb, readBank } from './routes-bank.js';

export const SHEETS = 'paymentSheets';
const norm = (v: unknown) => String(v ?? '').trim().toLowerCase();
const isDate = (v: unknown) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
const round = (n: number) => Math.round(n * 100) / 100;
/** A record's key within its day: its id, or its position for older records saved without one. */
const recKey = (r: any, i: number) => (r?.id != null && r.id !== '' ? String(r.id) : `#${i}`);

type Line = { id: string; kind: 'delivery' | 'labour'; date: string; name: string; detail: string; qty: number | null; amount: number; paid: boolean; paidAt?: string; paidBy?: string; status?: string;
  companyId?: string; companyName?: string; labourId?: string };

/** Who may create, see and delete sheets. Payments users only see sheets shared with them. */
async function canManageCompany(env: AppEnv, account: Account, companyId: string) {
  if (account.role === 'admin') return true;
  if (account.role === 'subadmin' && account.kind === 'subadmin') return (await subadminScope(env, account)).companyIds.has(companyId);
  return false;
}
async function canOpen(env: AppEnv, account: Account, sheet: any) {
  if (account.role === 'payments') return Array.isArray(sheet.sharedWith) && sheet.sharedWith.includes(account.id);
  return canManageCompany(env, account, String(sheet.companyId));
}

function labourLine(g: { id: string; data: any }, companyId: string, companyName: string): Line {
  const d = g.data || {};
  return { id: `labour:${g.id}`, kind: 'labour', date: d.date, name: String(d.labourName || ''), detail: [d.workType, d.category].filter(Boolean).join(', '),
    qty: Number(d.hours) || 0, amount: round(Number(d.payAmount) || 0), paid: !!d.paid, paidAt: d.paidAt, paidBy: d.paidBy, companyId, companyName, labourId: String(d.labourId || '') };
}
function deliveryLine(dayId: string, date: string, r: any, i: number, companyId: string, companyName: string): Line {
  const pay = (Number(r.baseRate) || 0) + (Number(r.bonus) || 0) + (Number(r.adjustment) || 0);
  return { id: `delivery:${dayId}:${recKey(r, i)}`, kind: 'delivery', date, name: String(r.driverName || ''), detail: [r.block, r.vehicle].filter(Boolean).join(', '),
    qty: r.parcels != null ? Number(r.parcels) || 0 : null, amount: round(pay), paid: r.status === 'Paid', paidAt: r.paidAt, paidBy: r.paidBy, status: r.status || 'Pending', companyId, companyName };
}

/** Every pay line in a date range, across all companies (or one). */
async function runLines(env: AppEnv, from: string, to: string, onlyCompany?: string): Promise<Line[]> {
  const companies = (await env.store.list('companies')).filter((c) => !onlyCompany || c.id === onlyCompany);
  const byId = new Map(companies.map((c) => [c.id, c])), byName = new Map(companies.map((c) => [norm(c.data?.name), c]));
  const lines: Line[] = [];
  for (const day of await env.store.list('days')) {
    const date = String(day.data?.date || day.id).slice(0, 10);
    if (!(date >= from && date <= to)) continue;
    for (const [i, r] of (day.data?.records || []).entries()) {
      if (r.status === 'Cancelled') continue;
      const c = (r.companyId && byId.get(String(r.companyId))) || byName.get(norm(r.companyName));
      if (!c) { if (onlyCompany) continue; lines.push(deliveryLine(day.id, date, r, i, '', String(r.companyName || 'No company'))); continue; }
      lines.push(deliveryLine(day.id, date, r, i, c.id, String(c.data?.name || '')));
    }
  }
  for (const g of await env.store.list('labourLogs')) {
    const d = g.data || {};
    if (d.status !== 'Approved' || !(d.date >= from && d.date <= to)) continue;
    const c = (d.companyId && byId.get(String(d.companyId))) || byName.get(norm(d.companyName));
    if (!c) { if (onlyCompany) continue; lines.push(labourLine(g, '', String(d.companyName || 'No company'))); continue; }
    lines.push(labourLine(g, c.id, String(c.data?.name || '')));
  }
  lines.sort((a, b) => (a.date + a.name).localeCompare(b.date + b.name));
  return lines;
}

/** Marks lines paid (or not) on the records and labour logs themselves. */
async function markLines(env: AppEnv, account: Account, chosen: Line[], paid: boolean) {
  const at = env.clock().toISOString();
  const byDay = new Map<string, Set<string>>();
  let changed = 0, amount = 0;
  const done: Line[] = [];
  for (const l of chosen) {
    if (l.paid === paid) continue;
    changed++; amount += l.amount; done.push(l);
    if (l.kind === 'labour') {
      const logId = l.id.slice('labour:'.length);
      const g = await env.store.get('labourLogs', logId);
      if (g) await env.store.put('labourLogs', logId, { ...g.data, paid, paidAt: paid ? at : null, paidBy: paid ? account.name : null, updatedAt: at });
    } else {
      const rest = l.id.slice('delivery:'.length); const cut = rest.indexOf(':');
      const day = rest.slice(0, cut), recId = rest.slice(cut + 1);
      if (!byDay.has(day)) byDay.set(day, new Set());
      byDay.get(day)!.add(recId);
    }
  }
  for (const [day, recIds] of byDay) {
    const d = await env.store.get('days', day);
    if (!d) continue;
    const records = (d.data?.records || []).map((r: any, i: number) => recIds.has(recKey(r, i))
      ? { ...r, status: paid ? 'Paid' : 'Approved', paidAt: paid ? at : null, paidBy: paid ? account.name : null }
      : r);
    await env.store.put('days', day, { ...d.data, records, updatedAt: at });
  }
  return { changed, amount: round(amount), done };
}
const aud = (n: number) => n.toLocaleString('en-AU', { style: 'currency', currency: 'AUD' });

const shortDate = (d: string) => { const [y, m, dd] = d.split('-').map(Number); return new Date(Date.UTC(y, m - 1, dd)).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }); };
const dateSpan = (ls: Line[]) => { const ds = ls.map((l) => l.date).sort(); return ds[0] === ds[ds.length - 1] ? shortDate(ds[0]) : `${shortDate(ds[0])} to ${shortDate(ds[ds.length - 1])}`; };

/** The email address for a driver or worker: their profile, else their login. */
async function personEmail(env: AppEnv, ref: { kind: 'driver' | 'labour'; id: string } | null) {
  if (!ref) return '';
  const rec = await env.store.get(ref.kind === 'driver' ? 'drivers' : 'labour', ref.id);
  const own = String(rec?.data?.email || '').trim();
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(own)) return own;
  const login = (await env.store.list('staff')).find((st) => String(st.data?.[ref.kind === 'driver' ? 'driverId' : 'labourId'] || '') === ref.id && st.data?.active !== false);
  const e = String(login?.data?.email || '').trim();
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) ? e : '';
}

/**
 * After lines are marked paid: each driver or worker gets a payment confirmation
 * (amount, dates, the account it went to). Best-effort: a failed email
 * never undoes the payment.
 */
async function sendPaidEmails(env: AppEnv, _account: Account, done: Line[]) {
  if (!done.length) return { emailed: 0, noEmail: [] as string[] };
  const base = env.config.publicUrl || '';
  const people = await groupPeople(env, done, true);
  let emailed = 0; const noEmail: string[] = [];
  for (const p of people) {
    const total = round(p.total);
    const to = await personEmail(env, p.ref);
    let sent = false;
    if (to) {
      const lines = [...p.lines].sort((a: Line, b: Line) => a.date.localeCompare(b.date));
      const rows: [string, string][] = [
        ['Amount paid', aud(total)],
        ['For work on', dateSpan(lines)],
        [p.kind === 'labour' ? 'Shifts' : 'Jobs', String(lines.length)],
        ...(p.bank ? [['Paid into', `${p.bank.accountName}, BSB ${p.bank.bsb}, account ending ${String(p.bank.accountNumber).slice(-3)}`] as [string, string]] : []),
        ['Paid on', new Date(env.clock()).toLocaleDateString('en-AU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Australia/Sydney' })],
      ];
      const detail: [string, string][] = lines.slice(0, 14).map((l: Line) => [`${shortDate(l.date)}${l.companyName ? ` \u00b7 ${l.companyName}` : ''}`, aud(l.amount)]);
      if (lines.length > 14) detail.push([`and ${lines.length - 14} more`, '']);
      sent = await sendEmail(env, to, `Payment sent: ${aud(total)}`, {
        preheader: `We\u2019ve paid you ${aud(total)} for ${dateSpan(lines)}.`,
        greeting: `Hi ${String(p.name).split(' ')[0]},`,
        heading: `You\u2019ve been paid ${aud(total)}`,
        intro: ['Your pay has been sent. Banks can take 1 to 2 business days to show it in your account.'],
        rows: [...rows, ...detail],
        button: base ? { label: 'See your pay slips', url: `${base}/#my-payslips` } : undefined,
        note: 'If the amount or the account looks wrong, reply to this email or call the office straight away.',
      }).catch(() => false);
    }
    if (sent) emailed++; else noEmail.push(p.name);
  }
  return { emailed, noEmail };
}

/** The lines on a sheet, worked out from the live data. */
async function sheetLines(env: AppEnv, sheet: any): Promise<{ lines: Line[]; company: any }> {
  const company = (await env.store.get('companies', String(sheet.companyId)))?.data || null;
  if (!company) return { lines: [], company: null };
  const scope = { companyIds: new Set([String(sheet.companyId)]), companyNames: new Set([norm(company.name)]), driverIds: new Set<string>(), driverNames: new Set<string>() };
  const lines: Line[] = [];
  if (company.type === 'labour') {
    for (const g of await env.store.list('labourLogs')) {
      const d = g.data || {};
      const sameCompany = String(d.companyId || '') === String(sheet.companyId) || (!d.companyId && norm(d.companyName) === norm(company.name));
      if (!sameCompany || d.status !== 'Approved' || !(d.date >= sheet.from && d.date <= sheet.to)) continue;
      lines.push(labourLine(g, sheet.companyId, company.name));
    }
  } else {
    for (const day of await env.store.list('days')) {
      // The app keys each day by its date; older data may only have the date inside.
      const date = String(day.data?.date || day.id).slice(0, 10);
      if (!(date >= sheet.from && date <= sheet.to)) continue;
      for (const [i, r] of (day.data?.records || []).entries()) {
        if (!recordInScope(r, scope) || r.status === 'Cancelled') continue;
        lines.push(deliveryLine(day.id, date, r, i, sheet.companyId, company.name));
      }
    }
  }
  lines.sort((a, b) => (a.date + a.name).localeCompare(b.date + b.name));
  return { lines, company };
}

async function sheetOut(env: AppEnv, id: string, sheet: any, withLines: boolean) {
  const base = { id, title: sheet.title, companyId: sheet.companyId, companyName: sheet.companyName, from: sheet.from, to: sheet.to, note: sheet.note || '',
    sharedWith: sheet.sharedWith || [], sharedNames: sheet.sharedNames || [], createdBy: sheet.createdBy, createdAt: sheet.createdAt };
  const { lines, company } = await sheetLines(env, sheet);
  const total = round(lines.reduce((t, l) => t + l.amount, 0)), paid = round(lines.filter((l) => l.paid).reduce((t, l) => t + l.amount, 0));
  return { ...base, kind: company?.type === 'labour' ? 'labour' : 'delivery', count: lines.length, total, paid, unpaid: round(total - paid), ...(withLines ? { lines } : {}) };
}

async function paymentsUsers(env: AppEnv) {
  return (await env.store.list('staff')).filter((s) => norm(s.data?.role) === 'payments' && s.data?.active !== false)
    .map((s) => ({ id: s.id, name: String(s.data?.name || ''), email: String(s.data?.email || '') }));
}

export async function paymentRoutes(request: Request, env: AppEnv, path: string, method: string) {
  if (path.startsWith('/api/pay-run')) return payRunRoutes(request, env, path, method);
  if (!path.startsWith('/api/payment-sheets')) return null;
  const account = await currentAccount(request, env);
  if (!account) return fail('Sign in required.', 401);
  const managing = account.role === 'admin' || (account.role === 'subadmin' && account.kind === 'subadmin');
  if (!managing && account.role !== 'payments') return fail('You do not have access to payment sheets.', 403);
  const ip = clientIp(request);

  if (path === '/api/payment-sheets' && method === 'GET') {
    const out: any[] = [];
    for (const r of await env.store.list(SHEETS)) if (await canOpen(env, account, r.data)) out.push(await sheetOut(env, r.id, r.data, false));
    out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    return json({ sheets: out, canShare: managing, paymentsUsers: managing ? await paymentsUsers(env) : [] });
  }

  if (path === '/api/payment-sheets' && method === 'POST') {
    if (!managing) return fail('Only a Main Admin or Admin can share payment sheets.', 403);
    const body = await jsonBody(request);
    const companyId = String(body?.companyId || ''), from = String(body?.from || ''), to = String(body?.to || '');
    const company = (await env.store.get('companies', companyId))?.data;
    if (!company) return fail('Choose a company.');
    if (!(await canManageCompany(env, account, companyId))) return fail('You can only share payments for your own companies.', 403);
    if (!isDate(from) || !isDate(to) || from > to) return fail('Choose a start date and an end date (the end can\u2019t be before the start).');
    const people = await paymentsUsers(env);
    const wanted = Array.isArray(body?.sharedWith) ? body.sharedWith.map(String) : [];
    const shared = people.filter((p) => wanted.includes(p.id));
    if (!shared.length) return fail(people.length ? 'Choose who in the payments team should see it.' : 'Add a Payments login first (Users and access), then share the sheet with them.');
    const id = randomUUID(), at = env.clock().toISOString();
    const title = String(body?.title || '').trim().slice(0, 120) || `${company.name} pay, ${from} to ${to}`;
    const sheet = { title, companyId, companyName: company.name, from, to, note: String(body?.note || '').trim().slice(0, 1000),
      sharedWith: shared.map((p) => p.id), sharedNames: shared.map((p) => p.name), createdBy: account.name, createdById: account.id, createdAt: at };
    await env.store.put(SHEETS, id, sheet, { createdAt: at });
    await logActivity(env, account, { action: 'create', entity: SHEETS, entityId: id, summary: `${account.name} shared the payment sheet "${title}" with ${shared.map((p) => p.name).join(', ')}`, companyIds: [companyId], ip });
    for (const p of shared) {
      if (!p.email) continue;
      const base = env.config.publicUrl || new URL(request.url).origin;
      await sendEmail(env, p.email, `Payment sheet shared: ${title}`, {
        preheader: `${company.name}, ${from} to ${to}`,
        greeting: `Hi ${p.name.split(' ')[0] || 'there'},`,
        heading: 'A payment sheet is ready for you',
        intro: [`${account.name} shared a payment sheet with you.`],
        rows: [['Sheet', title], ['Company', String(company.name)], ['Dates', `${from} to ${to}`], ['Shared by', account.name], ['Note', sheet.note]],
        button: { label: 'Open payment sheets', url: `${base}/#payment-sheets` },
        after: ['Sign in to see every line, download the Excel and mark lines paid as you pay them.'],
      }).catch(() => false);
    }
    return json({ id }, 201);
  }

  const m = path.match(/^\/api\/payment-sheets\/([A-Za-z0-9-]{1,80})(\/paid|\/delete)?$/);
  if (!m) return null;
  const doc = await env.store.get(SHEETS, m[1]);
  if (!doc || !(await canOpen(env, account, doc.data))) return fail('That payment sheet was not found or isn\u2019t shared with you.', 404);

  if (!m[2] && method === 'GET') {
    const out: any = await sheetOut(env, doc.id, doc.data, true);
    // The payments team (and Main Admins with finance access) get each person's bank details for the Excel.
    if (canSeeBank(account)) out.people = (await groupPeople(env, out.lines || [], true)).map((p: any) => ({ name: p.name, kind: p.kind, bank: p.bank }));
    return json(out);
  }

  if (m[2] === '/delete' && method === 'POST') {
    if (!managing) return fail('Only a Main Admin or Admin can remove a payment sheet.', 403);
    await env.store.delete(SHEETS, doc.id);
    await logActivity(env, account, { action: 'delete', entity: SHEETS, entityId: doc.id, summary: `${account.name} removed the payment sheet "${doc.data.title}"`, companyIds: [doc.data.companyId], ip });
    return json({ ok: true });
  }

  if (m[2] === '/paid' && method === 'POST') {
    const body = await jsonBody(request);
    const paid = body?.paid !== false;
    const ids = new Set<string>((Array.isArray(body?.lineIds) ? body.lineIds : []).map(String));
    if (!ids.size) return fail('Tick the lines to mark.');
    const { lines } = await sheetLines(env, doc.data);
    const chosen = lines.filter((l) => ids.has(l.id));
    if (chosen.length !== ids.size) return fail('Some of those lines are no longer on this sheet. Refresh and try again.', 409);
    const { changed, amount, done } = await markLines(env, account, chosen, paid);
    const mail = paid ? await sendPaidEmails(env, account, done) : { emailed: 0, noEmail: [] };
    if (changed) {
      await logActivity(env, account, { action: 'update', entity: SHEETS, entityId: doc.id,
        summary: `${account.name} marked ${changed} line${changed === 1 ? '' : 's'} (${amount.toLocaleString('en-AU', { style: 'currency', currency: 'AUD' })}) ${paid ? 'paid' : 'not paid'} on "${doc.data.title}"`, companyIds: [doc.data.companyId], ip });
    }
    return json({ ok: true, changed, emailed: mail.emailed, noEmail: mail.noEmail });
  }
  return null;
}

/** Pay lines grouped by person (driver matched by name, labour by id), each with their bank details. */
async function groupPeople(env: AppEnv, lines: Line[], showBank: boolean) {
    const drivers = await env.store.list('drivers');
    const driverByName = new Map(drivers.map((d) => [norm(d.data?.name), d]));
    const labour = new Map((await env.store.list('labour')).map((l) => [l.id, l]));
    const people = new Map<string, any>();
    for (const l of lines) {
      let key: string, ref: { kind: 'driver' | 'labour'; id: string } | null = null, name = l.name;
      if (l.kind === 'labour') { key = `labour:${l.labourId || norm(l.name)}`; if (l.labourId && labour.has(l.labourId)) { ref = { kind: 'labour', id: l.labourId }; name = String(labour.get(l.labourId)!.data?.name || l.name); } }
      else { const d = driverByName.get(norm(l.name)); key = d ? `driver:${d.id}` : `name:${norm(l.name)}`; if (d) { ref = { kind: 'driver', id: d.id }; name = String(d.data?.name || l.name); } }
      if (!people.has(key)) people.set(key, { key, name, kind: l.kind === 'labour' ? 'labour' : 'driver', ref, lines: [], total: 0, paid: 0, companies: new Set<string>() });
      const p = people.get(key);
      p.lines.push(l); p.total += l.amount; if (l.paid) p.paid += l.amount; p.companies.add(l.companyName);
    }
    const out: any[] = [];
    for (const p of people.values()) {
      const bank = p.ref ? await readBank(env, p.ref.kind, p.ref.id) : null;
      out.push({ key: p.key, name: p.name, kind: p.kind, ref: p.ref, companies: [...p.companies].filter(Boolean), lines: p.lines, total: round(p.total), paid: round(p.paid), unpaid: round(p.total - p.paid),
        bank: bank ? (showBank ? { accountName: bank.accountName, bsb: formatBsb(bank.bsb), accountNumber: bank.accountNumber } : { accountName: bank.accountName, bsb: formatBsb(bank.bsb), accountNumber: `\u2022\u2022\u2022\u2022${bank.accountNumber.slice(-3)}` }) : null });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

// "Send to payments team": a Main Admin or Admin sends the pay for some dates
// (and optionally one company) to the payments team. They get an email and it
// shows at the top of their Pay run until it's all marked done.
const REQUESTS = 'payRequests';
async function requestOut(env: AppEnv, id: string, r: any, scoped: (ls: Line[]) => Line[]) {
  const lines = scoped(await runLines(env, r.from, r.to, r.companyId || undefined));
  const total = round(lines.reduce((t, l) => t + l.amount, 0)), paid = round(lines.filter((l) => l.paid).reduce((t, l) => t + l.amount, 0));
  const people = new Set(lines.map((l) => (l.kind === 'labour' ? `l:${l.labourId || norm(l.name)}` : `d:${norm(l.name)}`))).size;
  return { id, from: r.from, to: r.to, companyId: r.companyId || '', companyName: r.companyName || 'All companies', note: r.note || '', sentBy: r.sentBy, sentAt: r.sentAt, sentToNames: r.sentToNames || [],
    total, paid, unpaid: round(total - paid), people, lines: lines.length, done: lines.length > 0 && round(total - paid) <= 0 };
}
async function payRequestRoutes(request: Request, env: AppEnv, path: string, method: string, account: Account,
  ctx: { canSend: boolean; companies: { id: string; name: string }[]; scoped: (ls: Line[]) => Line[]; ip: string }) {
  const allowed = new Set(ctx.companies.map((c) => c.id));
  const visible = (r: any) => (account.role === 'payments' ? (r.sentTo || []).includes(account.id) : account.role === 'admin' || (r.companyId ? allowed.has(r.companyId) : r.sentById === account.id));
  if (path === '/api/pay-run/requests' && method === 'GET') {
    const rows = (await env.store.list(REQUESTS)).filter((r) => visible(r.data)).sort((a, b) => String(b.data.sentAt).localeCompare(String(a.data.sentAt))).slice(0, 40);
    const out: any[] = [];
    for (const r of rows) out.push(await requestOut(env, r.id, r.data, ctx.scoped));
    return json({ requests: out });
  }
  if (path === '/api/pay-run/requests' && method === 'POST') {
    if (!ctx.canSend) return fail('Only a Main Admin or Admin can send pay to the payments team.', 403);
    const body = await jsonBody(request);
    const from = String(body?.from || ''), to = String(body?.to || ''), companyId = String(body?.companyId || '');
    if (!isDate(from) || !isDate(to) || from > to) return fail('Choose a start date and an end date (the end can\u2019t be before the start).');
    if (companyId && !allowed.has(companyId)) return fail('You can only send pay for your own companies.', 403);
    if (!companyId && account.role !== 'admin') return fail('Choose one of your companies to send.');
    const team = await paymentsUsers(env);
    const wanted = Array.isArray(body?.sendTo) && body.sendTo.length ? body.sendTo.map(String) : team.map((p) => p.id);
    const to_ = team.filter((p) => wanted.includes(p.id));
    if (!to_.length) return fail(team.length ? 'Choose who in the payments team to send it to.' : 'Add a Payments login first (Users and access), then send the pay to them.');
    const company = ctx.companies.find((c) => c.id === companyId);
    const at = env.clock().toISOString(), id = randomUUID();
    const r = { from, to, companyId, companyName: company ? company.name : 'All companies', note: String(body?.note || '').trim().slice(0, 1000),
      sentBy: account.name, sentById: account.id, sentAt: at, sentTo: to_.map((p) => p.id), sentToNames: to_.map((p) => p.name) };
    const out = await requestOut(env, id, r, ctx.scoped);
    if (!out.lines) return fail('There\u2019s no pay for those dates yet, so there\u2019s nothing to send.');
    await env.store.put(REQUESTS, id, r, { createdAt: at });
    const base = env.config.publicUrl || new URL(request.url).origin;
    let emailed = 0;
    for (const p of to_) {
      if (!p.email) continue;
      const ok = await sendEmail(env, p.email, `Pay to send: ${aud(out.unpaid)} for ${out.people} ${out.people === 1 ? 'person' : 'people'}`, {
        preheader: `${r.companyName}, ${shortDate(from)} to ${shortDate(to)}`,
        greeting: `Hi ${p.name.split(' ')[0] || 'there'},`,
        heading: 'Pay is ready to send',
        intro: [`${account.name} has sent you the pay for ${shortDate(from)} to ${shortDate(to)}.`],
        rows: [['Company', r.companyName], ['Dates', `${shortDate(from)} to ${shortDate(to)}`], ['People', String(out.people)], ['To pay', aud(out.unpaid)], ...(out.paid ? [['Already paid', aud(out.paid)] as [string, string]] : []), ['Sent by', account.name], ...(r.note ? [['Note', r.note] as [string, string]] : [])],
        button: { label: 'Open the pay run', url: `${base}/#pay-run/${id}` },
        after: ['Each person\u2019s bank details and weekly totals are on the pay run. Mark each person done as you pay them and they\u2019ll get an email.'],
      }).catch(() => false);
      if (ok) emailed++;
    }
    await logActivity(env, account, { action: 'create', entity: REQUESTS, entityId: id, summary: `${account.name} sent ${r.companyName} pay for ${from} to ${to} (${aud(out.unpaid)}) to ${to_.map((p) => p.name).join(', ')}`, companyIds: companyId ? [companyId] : [], ip: ctx.ip });
    return json({ ...out, emailed, sentToNames: r.sentToNames }, 201);
  }
  const m = path.match(/^\/api\/pay-run\/requests\/([A-Za-z0-9-]{1,80})$/);
  if (m && method === 'DELETE') {
    const doc = await env.store.get(REQUESTS, m[1]);
    if (!doc || !visible(doc.data)) return fail('That isn\u2019t in the list any more.', 404);
    if (account.role !== 'admin' && doc.data.sentById !== account.id) return fail('Only the person who sent it or a Main Admin can remove it.', 403);
    await env.store.delete(REQUESTS, m[1]);
    await logActivity(env, account, { action: 'delete', entity: REQUESTS, entityId: m[1], summary: `${account.name} removed the sent pay for ${doc.data.from} to ${doc.data.to}`, companyIds: doc.data.companyId ? [doc.data.companyId] : [], ip: ctx.ip });
    return json({ ok: true });
  }
  return null;
}

// Pay run: everyone's pay for a date range, grouped by person, with bank details,
// for the payments team (and Main Admins). Lines are marked paid ("done") here.
async function payRunRoutes(request: Request, env: AppEnv, path: string, method: string) {
  const account = await currentAccount(request, env);
  if (!account) return fail('Sign in required.', 401);
  const isSubAdmin = account.role === 'subadmin' && account.kind === 'subadmin';
  if (account.role !== 'payments' && account.role !== 'admin' && !isSubAdmin) return fail('Only the payments team and Main Admins can see the pay run.', 403);
  const showBank = canSeeBank(account);
  const canSend = account.role === 'admin' || isSubAdmin;
  // An Admin sees (and sends) pay only for the companies they look after; they never mark it paid.
  const allCompanies = (await env.store.list('companies')).map((c) => ({ id: c.id, name: String(c.data?.name || ''), type: c.data?.type === 'labour' ? 'labour' : 'delivery' })).sort((a, b) => a.name.localeCompare(b.name));
  const companies: typeof allCompanies = [];
  for (const c of allCompanies) if (!isSubAdmin || await canManageCompany(env, account, c.id)) companies.push(c);
  const allowed = new Set(companies.map((c) => c.id));
  const scoped = (ls: Line[]) => (isSubAdmin ? ls.filter((l) => l.companyId && allowed.has(String(l.companyId))) : ls);
  const ip = clientIp(request);

  if (path.startsWith('/api/pay-run/requests')) return payRequestRoutes(request, env, path, method, account, { canSend, companies, scoped, ip });

  if (path === '/api/pay-run' && method === 'GET') {
    const q = new URL(request.url).searchParams;
    const from = String(q.get('from') || ''), to = String(q.get('to') || ''), companyId = String(q.get('companyId') || '');
    if (!isDate(from) || !isDate(to) || from > to) return fail('Choose a start date and an end date.');
    if (companyId && !allowed.has(companyId)) return fail('You can only see pay for your own companies.', 403);
    const lines = scoped(await runLines(env, from, to, companyId || undefined));
    const out = await groupPeople(env, lines, showBank);
    const total = round(out.reduce((t, p) => t + p.total, 0)), paid = round(out.reduce((t, p) => t + p.paid, 0));
    return json({ from, to, companyId, companies, people: out, total, paid, unpaid: round(total - paid), bankVisible: showBank, canSend, canMark: !isSubAdmin, paymentsTeam: canSend ? (await paymentsUsers(env)).map((p) => ({ id: p.id, name: p.name, hasEmail: !!p.email })) : [] });
  }

  if (path === '/api/pay-run/paid' && method === 'POST') {
    if (isSubAdmin) return fail('Only the payments team or a Main Admin can mark pay as done.', 403);
    const body = await jsonBody(request);
    const paid = body?.paid !== false;
    const from = String(body?.from || ''), to = String(body?.to || '');
    if (!isDate(from) || !isDate(to)) return fail('Refresh the page and try again.');
    const ids = new Set<string>((Array.isArray(body?.lineIds) ? body.lineIds : []).map(String));
    if (!ids.size) return fail('Tick the lines to mark.');
    const chosen = (await runLines(env, from, to)).filter((l) => ids.has(l.id));
    if (chosen.length !== ids.size) return fail('Some of those lines have changed. Refresh and try again.', 409);
    const { changed, amount, done } = await markLines(env, account, chosen, paid);
    const mail = paid ? await sendPaidEmails(env, account, done) : { emailed: 0, noEmail: [] as string[] };
    if (changed) {
      const names = [...new Set(chosen.map((l) => l.name))];
      await logActivity(env, account, { action: 'update', entity: 'payRun', entityId: `${from}_${to}`,
        summary: `${account.name} marked ${changed} line${changed === 1 ? '' : 's'} (${aud(amount)}) ${paid ? 'done (paid)' : 'not paid'} for ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`,
        companyIds: [...new Set(chosen.map((l) => l.companyId).filter(Boolean) as string[])], ip });
    }
    return json({ ok: true, changed, amount, emailed: mail.emailed, noEmail: mail.noEmail });
  }
  return null;
}
