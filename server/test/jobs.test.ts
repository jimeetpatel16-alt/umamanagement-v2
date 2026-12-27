import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Client, login } from './client.js';
import { advance } from './clock.js';
import { ADMIN_PW, startTestServer } from './server.js';
import { dueReminder, localToday } from '../src/jobs.js';
import { toE164 } from '../src/sms.js';

const PDF = new TextEncoder().encode('%PDF-1.4\n%%EOF\n');
const addDays = (date: string, n: number) => new Date(Date.parse(date + 'T00:00:00Z') + n * 86400_000).toISOString().slice(0, 10);

describe('reminder rules', () => {
  const R = [60, 30, 14, 7, 0];
  it('picks the closest reminder point, once', () => {
    assert.equal(dueReminder('2027-03-01', '2026-12-01', R, 7, []), null, '90 days: nothing yet');
    assert.equal(dueReminder('2027-01-25', '2026-12-01', R, 7, [])!.key, 'before-60');
    assert.equal(dueReminder('2026-12-21', '2026-12-01', R, 7, ['before-60'])!.key, 'before-30');
    assert.equal(dueReminder('2026-12-21', '2026-12-01', R, 7, ['before-60', 'before-30']), null);
    assert.equal(dueReminder('2026-12-04', '2026-12-01', R, 7, [])!.key, 'before-7', 'late upload: only the nearest');
    assert.equal(dueReminder('2026-12-04', '2026-12-01', R, 7, ['before-7']), null);
    assert.equal(dueReminder('2026-12-01', '2026-12-01', R, 7, ['before-7'])!.key, 'day-0');
    assert.equal(dueReminder('2026-11-30', '2026-12-01', R, 7, ['day-0'])!.key, 'overdue-0');
    assert.equal(dueReminder('2026-11-24', '2026-12-01', R, 7, ['overdue-0']), null, 'day 7 overdue: same period');
    assert.equal(dueReminder('2026-11-23', '2026-12-01', R, 7, ['overdue-0'])!.key, 'overdue-1');
  });
  it('formats Australian mobiles for SMS', () => {
    assert.equal(toE164('0412 345 678'), '+61412345678');
    assert.equal(toE164('+61 412 345 678'), '+61412345678');
    assert.equal(toE164('02 9000 1234'), '');
  });
});

describe('daily compliance check', () => {
  let t: Awaited<ReturnType<typeof startTestServer>>;
  let admin: Client, sub: Client, driver: Client;
  const sms: Array<{ to: string; text: string }> = [];
  const id: Record<string, string> = {};
  let today = '';
  const upload = (c: Client, type: string, expiry: string) => c.req('POST', `/api/documents/upload?driverId=${id.d}&type=${type}${expiry ? `&expiry=${expiry}` : ''}`, PDF, { 'content-type': 'application/pdf' });

  before(async () => {
    t = await startTestServer({ extra: { sms: async (to, text) => { sms.push({ to, text }); return true; } } });
    admin = await t.firstAdmin();
    today = localToday(t.env);
    id.A = (await admin.post('/api/data/companies', { name: 'EWE', active: true })).data.id;
    id.d = (await admin.post('/api/data/drivers', { name: 'Ramesh Kumar', companyIds: [id.A], active: true })).data.id;
    await admin.post('/api/data/staff', { name: 'Ramesh Kumar', mobile: '0412345678', email: 'ramesh@example.com', pin: '3333', role: 'driver', driverId: id.d, active: true });
    sub = (await t.inviteAndJoin(admin, { name: 'Sub A', username: 'suba', email: 'suba@example.com', role: 'subadmin', companyIds: [id.A] })).client;
    for (const [type, days] of [['vehicle_insurance', 65], ['vehicle_registration', 20], ['drivers_licence', 3], ['identification', 0]] as const) {
      const r = await upload(admin, type, days ? addDays(today, days) : '');
      assert.equal(r.status, 201, JSON.stringify(r.data));
      id[type] = r.data.id;
      assert.equal((await admin.post(`/api/documents/${r.data.id}/review`, { decision: 'approve' })).status, 200);
    }
    driver = await login(t.base, '0412345678', '3333');
  });
  after(() => t.close());
  // Jumping the clock forward ends every session, so sign back in.
  const relogin = async () => {
    admin = await t.login('0400000001', ADMIN_PW);
    sub = await t.login('suba', 'An0ther!Secure#Pass');
    driver = await login(t.base, '0412345678', '3333');
  };

  it('sends the due reminders to the driver and one summary to each reviewer', async () => {
    const r = await admin.post('/api/jobs/compliance');
    assert.equal(r.status, 200);
    assert.equal(r.data.summary.reminders, 2, 'registration (30-day) and licence (7-day); insurance is 65 days away');
    const mine = (await driver.get('/api/notifications')).data.notifications;
    assert.ok(mine.some((n: any) => n.type === 'document_expiring' && /registration/i.test(n.title)));
    assert.ok(mine.some((n: any) => n.type === 'document_expiring' && /licence/i.test(n.title) && /3 days/.test(n.title)));
    const subN = (await sub.get('/api/notifications')).data.notifications.filter((n: any) => n.title.startsWith('Document expiry'));
    assert.equal(subN.length, 1, 'one summary, not one per document');
    assert.match(subN[0].body, /Ramesh Kumar: Vehicle registration expires in 20 days/);
    assert.ok(t.env.mail.sent.some((m) => m.to === 'ramesh@example.com' && /expires in 3 days/.test(m.subject)), 'driver emailed');
    assert.ok(sms.some((s) => s.to === '0412345678' && /licence/i.test(s.text)), 'driver texted');
  });

  it('never repeats a reminder, and only runs once a day from the schedule', async () => {
    const before = (await driver.get('/api/notifications')).data.notifications.length;
    assert.equal((await admin.post('/api/jobs/compliance')).data.summary.reminders, 0);
    const bad = await fetch(t.base + '/api/cron/daily', { method: 'POST', headers: { 'x-cron-secret': 'wrong' } });
    assert.equal(bad.status, 403);
    const cron1 = await (await fetch(t.base + '/api/cron/daily', { method: 'POST', headers: { 'x-cron-secret': 'cron-secret' } })).json();
    assert.equal(cron1.ran, true);
    const cron2 = await (await fetch(t.base + '/api/cron/daily', { method: 'POST', headers: { 'x-cron-secret': 'cron-secret' } })).json();
    assert.equal(cron2.ran, false, 'second scheduled run the same day does nothing');
    assert.equal((await driver.get('/api/notifications')).data.notifications.length, before);
  });

  it('an expired licence makes the driver overdue and stops work until a new one is approved', async () => {
    advance(5 * 86400_000);
    await relogin();
    const r = await admin.post('/api/jobs/compliance');
    assert.equal(r.data.summary.expiredMarked, 1);
    assert.equal(r.data.summary.driversOverdue, 1);
    const p = await admin.get('/api/onboarding/driver/' + id.d);
    assert.equal(p.data.status, 'compliance_overdue');
    assert.ok((await driver.get('/api/notifications')).data.notifications.some((n: any) => n.type === 'document_expired'));
    assert.equal((await driver.post('/api/data/driverSubmissions', { driverId: id.d, date: localToday(t.env), companyId: id.A })).status, 403);
    // A week later, another overdue reminder.
    advance(7 * 86400_000);
    await relogin();
    const r2 = await admin.post('/api/jobs/compliance');
    assert.ok(r2.data.summary.reminders >= 1);
    // New licence uploaded and approved → working again.
    const up = await driver.req('POST', `/api/documents/upload?type=drivers_licence&expiry=${addDays(localToday(t.env), 700)}`, PDF, { 'content-type': 'application/pdf' });
    assert.equal(up.status, 201);
    assert.equal((await sub.post(`/api/documents/${up.data.id}/review`, { decision: 'approve' })).status, 200);
    assert.equal((await admin.get('/api/onboarding/driver/' + id.d)).data.status, 'approved');
    assert.equal((await driver.post('/api/data/driverSubmissions', { driverId: id.d, date: localToday(t.env), companyId: id.A })).status, 201);
  });

  it('security alerts reach Main Admins and the person', async () => {
    const before = (await admin.get('/api/notifications')).data.notifications.filter((n: any) => n.type === 'security').length;
    await admin.post('/api/data/staff', { name: 'New Boss', username: 'newboss', role: 'admin' });
    for (let i = 0; i < 5; i++) await new Client(t.base).post('/api/auth/login', { identifier: 'suba', secret: 'Wrong!Password12' });
    const sec = (await admin.get('/api/notifications')).data.notifications.filter((n: any) => n.type === 'security');
    assert.ok(sec.length >= before + 2);
    assert.ok(sec.some((n: any) => /New Main Admin login/.test(n.title)));
    assert.ok(sec.some((n: any) => /login was locked/.test(n.title)));
    assert.ok(t.env.mail.sent.some((m) => m.to === 'suba@example.com' && /locked/.test(m.subject)), 'the person is emailed too');
  });
});
