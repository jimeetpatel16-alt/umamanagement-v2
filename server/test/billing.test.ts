// What a company is charged is for the office only: Sub-Admins and drivers never
// see it, and can't change it by saving records. Overdue invoices are flagged once.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Client, login } from './client.js';
import { startTestServer } from './server.js';
import { flagOverdueInvoices, localToday } from '../src/jobs.js';
import { staffPages } from '../src/access.js';

describe('billing', () => {
  let t: Awaited<ReturnType<typeof startTestServer>>;
  let admin: Client, sub: Client;
  const id: Record<string, string> = {};
  before(async () => {
    t = await startTestServer();
    admin = await t.firstAdmin();
    id.A = (await admin.post('/api/data/companies', { name: 'EWE', type: 'delivery', rateType: 'fixed', carRate: 280, vanRate: 330, chargeCarRate: 340, chargeVanRate: 410, active: true })).data.id;
    id.B = (await admin.post('/api/data/companies', { name: 'Amazon Flex', type: 'delivery', rateType: 'per_parcel', carRate: 2.1, vanRate: 2.4, chargeCarRate: 2.6, chargeVanRate: 3, active: true })).data.id;
    id.d = (await admin.post('/api/data/drivers', { name: 'Ramesh Kumar', companyIds: [id.A, id.B], active: true })).data.id;
    await admin.post('/api/data/staff', { name: 'Ramesh Kumar', mobile: '0412345678', pin: '3333', role: 'driver', driverId: id.d, active: true });
    await admin.put('/api/data/days/2026-12-01', { date: '2026-12-01', records: [
      { id: 'r1', driverName: 'Ramesh Kumar', companyName: 'EWE', vehicle: 'Van', baseRate: 330, charge: 410, invoiceId: 'inv1' },
      { id: 'r2', driverName: 'Ramesh Kumar', companyName: 'Amazon Flex', vehicle: 'Car', parcels: 100, baseRate: 210, charge: 260 }] });
    sub = (await t.inviteAndJoin(admin, { name: 'Sub A', username: 'suba', role: 'subadmin', companyIds: [id.A, id.B] })).client;
  });
  after(() => t.close());

  it('the office sees charges; Sub-Admins and drivers do not', async () => {
    const mine = (await admin.get('/api/data/days/2026-12-01')).data.data.records;
    assert.equal(mine.find((r: any) => r.id === 'r1').charge, 410);
    const theirs = (await sub.get('/api/data/days/2026-12-01')).data.data.records;
    assert.ok(theirs.every((r: any) => r.charge === undefined && r.invoiceId === undefined));
    const c = (await sub.get('/api/data/companies/' + id.A)).data.data;
    assert.equal(c.chargeCarRate, undefined);
    const driver = await login(t.base, '0412345678', '3333');
    const dv = (await driver.get('/api/data/days/2026-12-01')).data.data.records;
    assert.ok(dv.length && dv.every((r: any) => r.charge === undefined));
  });

  it('a Sub-Admin saving records keeps the charge and invoice, and new lines are charged correctly', async () => {
    const theirs = (await sub.get('/api/data/days/2026-12-01')).data.data.records;
    const edited = theirs.map((r: any) => (r.id === 'r1' ? { ...r, notes: 'late start', charge: 0 } : r));
    edited.push({ id: 'r3', driverName: 'Ramesh Kumar', companyName: 'Amazon Flex', vehicle: 'Van', parcels: 50, baseRate: 120, charge: 1 });
    const r = await sub.req('PUT', '/api/data/days/2026-12-01', { date: '2026-12-01', records: edited });
    assert.ok(r.status < 300, JSON.stringify(r.data));
    const after = (await admin.get('/api/data/days/2026-12-01')).data.data.records;
    const byId = Object.fromEntries(after.map((x: any) => [x.id, x]));
    assert.equal(byId.r1.notes, 'late start');
    assert.equal(byId.r1.charge, 410, 'unchanged work keeps its charge');
    assert.equal(byId.r1.invoiceId, 'inv1', 'and stays on its invoice');
    assert.equal(byId.r3.charge, 150, '50 parcels x $3 van rate, worked out on the server');
  });

  it('a changed parcel count is charged again from the rates', async () => {
    const theirs = (await sub.get('/api/data/days/2026-12-01')).data.data.records;
    const edited = theirs.map((r: any) => (r.id === 'r2' ? { ...r, parcels: 120 } : r));
    await sub.req('PUT', '/api/data/days/2026-12-01', { date: '2026-12-01', records: edited });
    const r2 = (await admin.get('/api/data/days/2026-12-01')).data.data.records.find((x: any) => x.id === 'r2');
    assert.equal(r2.charge, 312);
  });

  it('overdue invoices are flagged once', async () => {
    const today = localToday(t.env);
    await admin.post('/api/data/invoices', { invoiceRef: 'INV-0001', companyName: 'EWE', status: 'Sent', subtotal: 820, total: 820, issuedDate: '2026-11-01', dueDate: '2026-11-15' });
    await admin.post('/api/data/invoices', { invoiceRef: 'INV-0002', companyName: 'EWE', status: 'Sent', subtotal: 100, total: 100, issuedDate: today, dueDate: '2999-01-01' });
    await admin.post('/api/data/invoices', { invoiceRef: 'INV-0003', companyName: 'EWE', status: 'Paid', subtotal: 100, total: 100, issuedDate: '2026-01-01', dueDate: '2026-01-15' });
    assert.equal(await flagOverdueInvoices(t.env, today), 1);
    assert.equal(await flagOverdueInvoices(t.env, today), 0, 'no repeat the next day');
    const notes = (await admin.get('/api/notifications')).data.notifications.filter((n: any) => n.type === 'invoice_overdue');
    assert.equal(notes.length, 1);
    assert.match(notes[0].title, /INV-0001 is overdue/);
    assert.equal((await sub.get('/api/notifications')).data.notifications.filter((n: any) => n.type === 'invoice_overdue').length, 0, 'Sub-Admins are not told');
  });

  it('staff access saved for merged pages still works', () => {
    const pages = staffPages({ pages: ['dashboard', 'payments', 'driver-performance'] } as any);
    assert.ok(pages.includes('records') && pages.includes('summary'));
  });
});
