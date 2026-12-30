import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from './client.js';
import { startTestServer } from './server.js';

describe('login levels and payment sheets', () => {
  let t: Awaited<ReturnType<typeof startTestServer>>;
  let admin: Client, pay: { id: string; client: Client }, pay2: { id: string; client: Client };
  let sub: { id: string; client: Client }, subc: { id: string; client: Client };
  let ewe: string, amz: string, wh: string;
  before(async () => {
    t = await startTestServer();
    admin = await t.firstAdmin();
    ewe = (await admin.post('/api/data/companies', { name: 'EWE', type: 'delivery', rateType: 'fixed', carRate: 280, vanRate: 330, chargeCarRate: 340, chargeVanRate: 410, active: true })).data.id;
    amz = (await admin.post('/api/data/companies', { name: 'Amazon Flex', type: 'delivery', rateType: 'fixed', carRate: 200, chargeCarRate: 250, active: true })).data.id;
    wh = (await admin.post('/api/data/companies', { name: 'Northgate', type: 'labour', rate: 42, active: true })).data.id;
    await admin.post('/api/data/drivers', { id: 'd1', name: 'Ramesh Kumar', companyIds: [ewe], active: true });
    await admin.post('/api/data/drivers', { id: 'd2', name: 'Priya Shah', companyIds: [amz], active: true });
    await admin.put('/api/data/days/2026-12-01', { date: '2026-12-01', records: [
      { id: 'r1', driverName: 'Ramesh Kumar', companyName: 'EWE', companyId: ewe, vehicle: 'Van', baseRate: 330, bonus: 20, adjustment: 0, status: 'Approved', block: 'B1' },
      { id: 'r2', driverName: 'Priya Shah', companyName: 'Amazon Flex', companyId: amz, vehicle: 'Car', baseRate: 200, status: 'Pending' },
    ] });
    await admin.put('/api/data/days/2026-12-03', { date: '2026-12-03', records: [
      { id: 'r3', driverName: 'Ramesh Kumar', companyName: 'EWE', companyId: ewe, vehicle: 'Van', baseRate: 330, status: 'Pending' },
      { id: 'r4', driverName: 'Ramesh Kumar', companyName: 'EWE', companyId: ewe, vehicle: 'Van', baseRate: 330, status: 'Cancelled' },
    ] });
    await admin.put('/api/data/days/2026-12-20', { date: '2026-12-20', records: [{ id: 'r5', driverName: 'Ramesh Kumar', companyName: 'EWE', companyId: ewe, baseRate: 330 }] });
    await admin.post('/api/data/labourLogs', { id: 'g1', labourName: 'Ravi Patel', companyId: wh, date: '2026-12-02', hours: 8, payAmount: 256, amount: 336, status: 'Approved' });
    await admin.post('/api/data/labourLogs', { id: 'g2', labourName: 'Ravi Patel', companyId: wh, date: '2026-12-02', hours: 4, payAmount: 128, status: 'Pending' });
    pay = await t.inviteAndJoin(admin, { name: 'Pat Payments', username: 'pat', email: 'pat@example.com', role: 'payments', active: true });
    pay2 = await t.inviteAndJoin(admin, { name: 'Other Payer', username: 'other', email: 'other@example.com', role: 'payments', active: true });
    sub = await t.inviteAndJoin(admin, { name: 'Bob Admin', username: 'bob', email: 'bob@example.com', role: 'subadmin', companyIds: [ewe], active: true });
    subc = await t.inviteAndJoin(admin, { name: 'Sam Subbie', username: 'sam', email: 'sam@example.com', role: 'subcontractor', companyIds: [ewe], subcontractorName: 'Sam Couriers', active: true });
  });
  after(async () => { await t.close(); });

  it('names the logins in the new order', async () => {
    const me = await subc.client.get('/api/auth/me');
    assert.equal(me.data.user.kind, 'subcontractor');
    assert.deepEqual(me.data.user.permissions, ['drivers.view', 'records.view', 'reports.view']);
    assert.equal((await pay.client.get('/api/auth/me')).data.user.role, 'payments');
  });

  it('a Sub-contractor sees their company\u2019s drivers, records and pay, but never charges or other companies', async () => {
    const drivers = (await subc.client.get('/api/data/drivers')).data;
    const names = (Array.isArray(drivers) ? drivers : drivers.docs || drivers.items || []).map((d: any) => d.data?.name ?? d.name);
    assert.deepEqual(names, ['Ramesh Kumar']);
    const day = await subc.client.get('/api/data/days/2026-12-01');
    assert.equal(day.data.exists, true);
    assert.deepEqual(day.data.data.records.map((r: any) => r.id), ['r1']);
    assert.equal(day.data.data.records[0].baseRate, 330);
    assert.equal('charge' in day.data.data.records[0], false);
    const co = await subc.client.get(`/api/data/companies/${ewe}`);
    assert.equal(co.data.data.chargeVanRate, undefined);
    assert.equal((await subc.client.get(`/api/data/companies/${amz}`)).data.exists, false);
  });

  it('a Sub-contractor can\u2019t change anything', async () => {
    assert.equal((await subc.client.put('/api/data/days/2026-12-01', { date: '2026-12-01', records: [{ id: 'r1', driverName: 'Ramesh Kumar', companyName: 'EWE', companyId: ewe, baseRate: 999 }] })).status, 403);
    assert.equal((await subc.client.post('/api/data/drivers', { name: 'New Person', companyIds: [ewe] })).status, 403);
    assert.equal((await subc.client.patch('/api/data/drivers/d1', { name: 'Renamed' })).status, 403);
    assert.equal((await subc.client.post('/api/data/staff', { name: 'X', mobile: '0400999999', pin: '1234', role: 'driver', driverId: 'd1' })).status, 403);
    assert.equal((await subc.client.get('/api/payment-sheets')).status, 403);
    assert.equal((await admin.get('/api/data/days/2026-12-01')).data.data.records[0].baseRate, 330);
  });

  it('only Main Admins and Admins share sheets, and Admins only for their companies', async () => {
    assert.equal((await pay.client.post('/api/payment-sheets', { companyId: ewe, from: '2026-12-01', to: '2026-12-07', sharedWith: [pay.id] })).status, 403);
    assert.equal((await sub.client.post('/api/payment-sheets', { companyId: amz, from: '2026-12-01', to: '2026-12-07', sharedWith: [pay.id] })).status, 403);
    assert.match((await admin.post('/api/payment-sheets', { companyId: ewe, from: '2026-12-07', to: '2026-12-01', sharedWith: [pay.id] })).data.error, /end date/);
    assert.match((await admin.post('/api/payment-sheets', { companyId: ewe, from: '2026-12-01', to: '2026-12-07', sharedWith: [] })).data.error, /payments team/);
    const r = await sub.client.post('/api/payment-sheets', { companyId: ewe, from: '2026-12-01', to: '2026-12-07', sharedWith: [pay.id] });
    assert.equal(r.status, 201);
    assert.ok(t.env.mail.sent.some((m) => m.to === 'pat@example.com' && /Payment sheet shared/.test(m.subject)));
  });

  it('the payments team sees only sheets shared with them, with the right lines and totals', async () => {
    const list = (await pay.client.get('/api/payment-sheets')).data;
    assert.equal(list.sheets.length, 1);
    assert.equal(list.canShare, false);
    const s = list.sheets[0];
    assert.equal(s.count, 2); // r1 + r3; r4 cancelled, r5 outside the dates, r2 other company
    assert.equal(s.total, 680);
    assert.equal(s.paid, 0);
    assert.equal((await pay2.client.get('/api/payment-sheets')).data.sheets.length, 0);
    assert.equal((await pay2.client.get(`/api/payment-sheets/${s.id}`)).status, 404);
    const full = (await pay.client.get(`/api/payment-sheets/${s.id}`)).data;
    assert.deepEqual(full.lines.map((l: any) => [l.date, l.name, l.amount]), [['2026-12-01', 'Ramesh Kumar', 350], ['2026-12-03', 'Ramesh Kumar', 330]]);
    // the payments team can't read the app's data directly
    const days = (await pay.client.get('/api/data/days')).data;
    assert.equal((Array.isArray(days) ? days : days.docs || days.items || []).length, 0);
    assert.equal((await pay.client.get(`/api/data/companies/${ewe}`)).data.exists, false);
  });

  it('marking lines paid marks the records paid, and can be undone', async () => {
    const s = (await pay.client.get('/api/payment-sheets')).data.sheets[0];
    const r = await pay.client.post(`/api/payment-sheets/${s.id}/paid`, { lineIds: [`delivery:2026-12-01:r1`], paid: true });
    assert.equal(r.data.changed, 1);
    const rec = (await admin.get('/api/data/days/2026-12-01')).data.data.records.find((x: any) => x.id === 'r1');
    assert.equal(rec.status, 'Paid');
    assert.equal(rec.paidBy, 'Pat Payments');
    assert.equal((await admin.get('/api/data/days/2026-12-01')).data.data.records.find((x: any) => x.id === 'r2').status, 'Pending');
    assert.equal((await pay.client.get(`/api/payment-sheets/${s.id}`)).data.paid, 350);
    assert.equal((await pay.client.post(`/api/payment-sheets/${s.id}/paid`, { lineIds: ['delivery:2026-12-01:r2'] })).status, 409);
    await pay.client.post(`/api/payment-sheets/${s.id}/paid`, { lineIds: [`delivery:2026-12-01:r1`], paid: false });
    assert.equal((await admin.get('/api/data/days/2026-12-01')).data.data.records.find((x: any) => x.id === 'r1').status, 'Approved');
  });

  it('labour company sheets use approved labour logs and mark them paid', async () => {
    const r = await admin.post('/api/payment-sheets', { companyId: wh, from: '2026-12-01', to: '2026-12-31', sharedWith: [pay.id, pay2.id] });
    const s = (await pay2.client.get(`/api/payment-sheets/${r.data.id}`)).data;
    assert.equal(s.kind, 'labour');
    assert.deepEqual(s.lines.map((l: any) => [l.id, l.qty, l.amount]), [['labour:g1', 8, 256]]);
    await pay2.client.post(`/api/payment-sheets/${r.data.id}/paid`, { lineIds: ['labour:g1'] });
    const g = (await admin.get('/api/data/labourLogs/g1')).data.data;
    assert.equal(g.paid, true);
    assert.equal(g.status, 'Approved');
  });

  it('works with older records: date inside the day, no record ids, company name in other capitals', async () => {
    await t.env.store.put('days', 'legacy-day-1', { date: '2026-11-20', records: [
      { driverName: 'Ramesh Kumar', companyName: ' ewe ', vehicle: 'Van', baseRate: 300, status: 'Pending' },
      { driverName: 'Ramesh Kumar', companyName: 'EWE', vehicle: 'Car', baseRate: 250, status: 'Pending' },
    ] });
    const r = await admin.post('/api/payment-sheets', { companyId: ewe, from: '2026-11-20', to: '2026-11-20', sharedWith: [pay.id] });
    const s = (await pay.client.get(`/api/payment-sheets/${r.data.id}`)).data;
    assert.deepEqual(s.lines.map((l: any) => [l.date, l.amount]), [['2026-11-20', 300], ['2026-11-20', 250]]);
    await pay.client.post(`/api/payment-sheets/${r.data.id}/paid`, { lineIds: [s.lines[0].id] });
    const recs = (await t.env.store.get('days', 'legacy-day-1'))!.data.records;
    assert.deepEqual(recs.map((x: any) => x.status), ['Paid', 'Pending'], 'only the chosen record is marked');
  });

  it('pay run: the payments team sees everyone\u2019s pay with bank details and marks it done', async () => {
    // Ramesh has a driver login so he can add his own bank details
    const login = await admin.post('/api/data/staff', { name: 'Ramesh Kumar', mobile: '0400000003', pin: '3333', email: 'ramesh@example.com', role: 'driver', driverId: 'd1', active: true });
    assert.equal(login.status, 201);
    const ramesh = await t.login('0400000003', '3333');
    assert.equal((await ramesh.put('/api/bank/me', { accountName: 'R Kumar', bsb: '062000', accountNumber: '11223344' })).status, 200);
    assert.equal((await ramesh.get('/api/bank/me')).data.account, '\u2022\u2022\u2022\u2022344');
    const run = (await pay.client.get('/api/pay-run?from=2026-12-01&to=2026-12-07')).data;
    const r = run.people.find((x: any) => x.name === 'Ramesh Kumar');
    assert.equal(r.total, 680);
    assert.deepEqual(r.bank, { accountName: 'R Kumar', bsb: '062-000', accountNumber: '11223344' });
    assert.ok(run.people.some((x: any) => x.name === 'Priya Shah'), 'every company is included');
    assert.ok(run.people.some((x: any) => x.name === 'Ravi Patel' && x.kind === 'labour'), 'labour is included');
    assert.equal((await pay.client.get(`/api/pay-run?from=2026-12-01&to=2026-12-07&companyId=${amz}`)).data.people.map((x: any) => x.name).join(), 'Priya Shah');
    // marking a whole person done
    const ids = r.lines.filter((l: any) => !l.paid).map((l: any) => l.id);
    const sentBefore = t.env.mail.sent.length;
    const done = await pay.client.post('/api/pay-run/paid', { from: '2026-12-01', to: '2026-12-07', lineIds: ids });
    assert.equal(done.data.changed, ids.length);
    assert.equal(done.data.emailed, 1);
    const mails = t.env.mail.sent.slice(sentBefore);
    const toDriver = mails.find((m) => m.to === 'ramesh@example.com');
    assert.ok(toDriver && /Payment sent: \$/.test(toDriver.subject), 'the driver gets a payment confirmation');
    assert.match(toDriver!.text, /account ending 344/);
    assert.doesNotMatch(toDriver!.text, /11223344/, 'the full account number is never emailed');
    assert.equal(mails.some((m) => m.to === 'pat@example.com'), false, 'the payments person isn\u2019t emailed');
    assert.equal(mails.length, 1, 'only the driver is emailed');
    // undoing sends nothing
    const n0 = t.env.mail.sent.length;
    await pay.client.post('/api/pay-run/paid', { from: '2026-12-01', to: '2026-12-07', lineIds: ids, paid: false });
    assert.equal(t.env.mail.sent.length, n0);
    await pay.client.post('/api/pay-run/paid', { from: '2026-12-01', to: '2026-12-07', lineIds: ids });
    assert.equal((await pay.client.get('/api/pay-run?from=2026-12-01&to=2026-12-07')).data.people.find((x: any) => x.name === 'Ramesh Kumar').unpaid, 0);
    // who can't see it
    const subRun = await sub.client.get('/api/pay-run?from=2026-12-01&to=2026-12-07');
    assert.equal(subRun.status, 200, 'an Admin sees the pay run for their companies');
    assert.ok(subRun.data.people.every((x: any) => x.companies.every((c: string) => c === 'EWE')), 'only their own companies');
    assert.ok(!subRun.data.people.some((x: any) => x.name === 'Ravi Patel' || x.name === 'Priya Shah'));
    assert.equal(subRun.data.canMark, false);
    assert.ok(!JSON.stringify(subRun.data).includes('11223344'), 'an Admin never sees full account numbers');
    assert.equal((await sub.client.get(`/api/pay-run?from=2026-12-01&to=2026-12-07&companyId=${amz}`)).status, 403);
    assert.equal((await sub.client.post('/api/pay-run/paid', { from: '2026-12-01', to: '2026-12-07', lineIds: ids })).status, 403);
    assert.equal((await subc.client.get('/api/pay-run?from=2026-12-01&to=2026-12-07')).status, 403);
    assert.equal((await ramesh.get('/api/pay-run?from=2026-12-01&to=2026-12-07')).status, 403);
    assert.equal((await sub.client.get('/api/bank/driver/d1')).status, 403, 'an Admin can\u2019t see bank details');
    assert.equal((await subc.client.get('/api/bank/driver/d1')).status, 403);
    assert.equal((await admin.get('/api/bank/driver/d1')).data.accountNumber, '11223344');
    assert.equal((await pay.client.put('/api/bank/driver/d1', { accountName: 'X', bsb: '062000', accountNumber: '99999999' })).status, 403, 'payments can\u2019t change bank details');
    // bank details never leak through the ordinary data endpoints
    assert.equal((await sub.client.get('/api/data/bankDetails')).status >= 400 || !JSON.stringify((await sub.client.get('/api/data/bankDetails')).data).includes('11223344'), true);
    assert.equal(JSON.stringify((await admin.get('/api/data/drivers/d1')).data).includes('11223344'), false);
    // changing bank details tells the driver
    const before = t.env.mail.sent.length;
    await ramesh.put('/api/bank/me', { accountName: 'R Kumar', bsb: '062000', accountNumber: '55667788' });
    assert.ok(t.env.mail.sent.slice(before).some((m) => m.to === 'ramesh@example.com' && /bank details were changed/i.test(m.subject)));
  });

  it('send pay to the payments team: email, shows on their pay run, Admins only for their companies', async () => {
    const n0 = t.env.mail.sent.length;
    const r = await admin.post('/api/pay-run/requests', { from: '2026-12-01', to: '2026-12-07', note: 'Pay Ravi first' });
    assert.equal(r.status, 201);
    assert.ok(r.data.sentToNames.includes('Pat Payments'), 'goes to the whole payments team by default');
    assert.equal(r.data.emailed, r.data.sentToNames.length);
    const mail = t.env.mail.sent.slice(n0).find((m) => m.to === 'pat@example.com');
    assert.ok(mail && /^Pay to send: \$/.test(mail.subject));
    assert.match(mail!.text, /Pay Ravi first/);
    assert.match(mail!.html || '', new RegExp(`#pay-run/${r.data.id}`));
    const seen = (await pay.client.get('/api/pay-run/requests')).data.requests;
    assert.equal(seen.length, 1); assert.equal(seen[0].note, 'Pay Ravi first'); assert.equal(seen[0].companyName, 'All companies');
    // an Admin must pick one of their companies, and can't send another company's pay
    assert.equal((await sub.client.post('/api/pay-run/requests', { from: '2026-12-01', to: '2026-12-07' })).status, 400);
    assert.equal((await sub.client.post('/api/pay-run/requests', { from: '2026-12-01', to: '2026-12-07', companyId: amz })).status, 403);
    const own = await sub.client.post('/api/pay-run/requests', { from: '2026-12-01', to: '2026-12-07', companyId: ewe });
    assert.equal(own.status, 201); assert.equal(own.data.companyName, 'EWE');
    assert.equal((await sub.client.get('/api/pay-run/requests')).data.requests.length, 1, 'an Admin only sees sends for their companies');
    assert.equal((await pay.client.get('/api/pay-run/requests')).data.requests.length, 2);
    // nothing to send
    assert.equal((await admin.post('/api/pay-run/requests', { from: '2030-01-01', to: '2030-01-07' })).status, 400);
    // who can't
    assert.equal((await pay.client.post('/api/pay-run/requests', { from: '2026-12-01', to: '2026-12-07' })).status, 403);
    assert.equal((await subc.client.get('/api/pay-run/requests')).status, 403);
    assert.equal((await pay.client.del(`/api/pay-run/requests/${r.data.id}`)).status, 403);
    assert.equal((await admin.del(`/api/pay-run/requests/${r.data.id}`)).status, 200);
    assert.equal((await pay.client.get('/api/pay-run/requests')).data.requests.length, 1);
  });

  it('only a Main Admin or Admin can remove a sheet', async () => {
    const s = (await pay.client.get('/api/payment-sheets')).data.sheets[0];
    assert.equal((await pay.client.post(`/api/payment-sheets/${s.id}/delete`)).status, 403);
    assert.equal((await admin.post(`/api/payment-sheets/${s.id}/delete`)).status, 200);
  });
});
