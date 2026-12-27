// Sub-Admins must never see or change another subcontractor's companies,
// drivers, records or documents — checked directly against the API, the way an
// attacker would try it (not through the website). Runs on DynamoDB too.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from './client.js';
import { startTestServer } from './server.js';

for (const dynamo of [false, true]) {
  describe(`Sub-Admin company isolation (${dynamo ? 'DynamoDB' : 'local store'})`, () => {
    let t: Awaited<ReturnType<typeof startTestServer>>;
    let admin: Client, s1: Client, s2: Client;
    const id: Record<string, string> = {};
    before(async () => {
      t = await startTestServer({ dynamo });
      admin = await t.firstAdmin();
      id.A = (await admin.post('/api/data/companies', { name: 'EWE', carRate: 280, vanRate: 330, abn: '11 111', active: true })).data.id;
      id.B = (await admin.post('/api/data/companies', { name: 'Amazon Flex', carRate: 2.1, active: true })).data.id;
      id.d1 = (await admin.post('/api/data/drivers', { name: 'Ramesh Kumar', companyIds: [id.A], active: true })).data.id;
      id.d2 = (await admin.post('/api/data/drivers', { name: 'Priya Shah', companyIds: [id.B], active: true })).data.id;
      id.d3 = (await admin.post('/api/data/drivers', { name: 'Aman Singh', companyIds: [id.A, id.B], active: true })).data.id;
      await admin.put('/api/data/days/2026-12-01', { date: '2026-12-01', records: [
        { id: 'r1', driverName: 'Ramesh Kumar', companyName: 'EWE', parcels: 60, baseRate: 330 },
        { id: 'r2', driverName: 'Priya Shah', companyName: 'Amazon Flex', parcels: 63, baseRate: 151 },
        { id: 'r3', driverName: 'Aman Singh', companyName: 'Amazon Flex', parcels: 40, baseRate: 84 }] });
      await admin.put('/api/data/days/2026-12-02', { date: '2026-12-02', records: [{ id: 'r4', driverName: 'Priya Shah', companyName: 'Amazon Flex', parcels: 50, baseRate: 120 }] });
      await admin.post('/api/data/invoices', { invoiceRef: 'INV-1', total: 500 });
      await admin.post('/api/data/labour', { name: 'Ravi', payRate: 32 });
      await admin.put('/api/data/settings/config', { businessName: 'UMA', bankBsb: '062-000', bankAccount: '1234' });
      s1 = (await t.inviteAndJoin(admin, { name: 'Sub One', username: 'sub1', role: 'subadmin', companyIds: [id.A], subcontractorName: 'BrownBox' })).client;
      s2 = (await t.inviteAndJoin(admin, { name: 'Sub Two', username: 'sub2', role: 'subadmin', companyIds: [id.B] })).client;
    });
    after(() => t.close());

    const ids = (r: any) => r.data.docs.map((d: any) => d.id).sort();

    it('sees only assigned companies, without rates or ABN', async () => {
      const c = await s1.get('/api/data/companies');
      assert.deepEqual(ids(c), [id.A]);
      assert.equal(c.data.docs[0].data.carRate, undefined);
      assert.equal(c.data.docs[0].data.abn, undefined);
      assert.equal((await s1.get('/api/data/companies/' + id.B)).data.exists, false);
    });

    it('sees only drivers of its companies, and only its own company on shared drivers', async () => {
      const d = await s1.get('/api/data/drivers');
      assert.deepEqual(ids(d), [id.d1, id.d3].sort());
      assert.deepEqual(d.data.docs.find((x: any) => x.id === id.d3).data.companyIds, [id.A]);
      assert.equal((await s1.get('/api/data/drivers/' + id.d2)).data.exists, false);
      assert.deepEqual(ids(await s2.get('/api/data/drivers')), [id.d2, id.d3].sort());
    });

    it('sees only its own companies\u2019 lines on daily sheets', async () => {
      const days = await s1.get('/api/data/days');
      assert.deepEqual(ids(days), ['2026-12-01']);
      assert.deepEqual(days.data.docs[0].data.records.map((r: any) => r.id), ['r1']);
      const one = await s1.get('/api/data/days/2026-12-02');
      assert.equal(one.data.exists, false);
    });

    it('cannot read anything outside its area', async () => {
      for (const c of ['invoices', 'labour', 'labourLogs', 'labourShifts', 'rateCards', 'auditLog']) {
        assert.equal((await s1.get('/api/data/' + c)).data.docs.length, 0, c);
      }
      const settings = (await s1.get('/api/data/settings/config')).data.data;
      assert.equal(settings.businessName, 'UMA');
      assert.equal(settings.bankBsb, undefined);
      assert.equal((await s1.get('/api/users')).status, 403);
      const staff = await s1.get('/api/data/staff');
      assert.ok(staff.data.docs.every((d: any) => d.data.role === 'driver' || d.data.username === 'sub1'), 'no other admins visible');
    });

    it('cannot enter or change other companies\u2019 records, and never wipes them', async () => {
      const bad = await s1.put('/api/data/days/2026-12-01', { date: '2026-12-01', records: [{ id: 'x', driverName: 'Priya Shah', companyName: 'Amazon Flex', parcels: 1 }] });
      assert.equal(bad.status, 403);
      const ok = await s1.put('/api/data/days/2026-12-01', { date: '2026-12-01', records: [{ id: 'r1', driverName: 'Ramesh Kumar', companyName: 'EWE', parcels: 61, baseRate: 330 }] });
      assert.equal(ok.status, 200);
      const full = (await admin.get('/api/data/days/2026-12-01')).data.data.records;
      assert.deepEqual(full.map((r: any) => `${r.id}:${r.parcels}`).sort(), ['r1:61', 'r2:63', 'r3:40']);
      // A brand-new day: only its own company's lines can go in.
      assert.equal((await s1.put('/api/data/days/2026-12-03', { records: [{ id: 'n', driverName: 'Ramesh Kumar', companyName: 'EWE', parcels: 9 }] })).status, 200);
      assert.equal((await s2.get('/api/data/days/2026-12-03')).data.exists, false);
    });

    it('cannot change or take over other companies\u2019 drivers', async () => {
      assert.equal((await s1.patch('/api/data/drivers/' + id.d2, { name: 'Hacked' })).status, 403);
      assert.equal((await s1.put('/api/data/drivers/' + id.d2, { name: 'Hacked', companyIds: [id.A] })).status, 403);
      // Editing a shared driver keeps the other subcontractor's company on it.
      assert.equal((await s1.put('/api/data/drivers/' + id.d3, { name: 'Aman Singh', companyIds: [id.A], mobile: '0411' })).status, 200);
      const d3 = (await admin.get('/api/data/drivers/' + id.d3)).data.data;
      assert.deepEqual(d3.companyIds.sort(), [id.A, id.B].sort());
      assert.equal(d3.mobile, '0411');
      assert.equal((await s1.post('/api/data/drivers', { name: 'New', companyIds: [id.B] })).status, 403);
      assert.equal((await s1.post('/api/data/drivers', { name: 'New' })).status, 403);
      assert.equal((await s1.post('/api/data/drivers', { name: 'New Driver', companyIds: [id.A] })).status, 201);
      assert.equal((await s1.post('/api/data/drivers', { id: id.d2, name: 'Overwrite', companyIds: [id.A] })).status, 409, 'cannot overwrite by id');
      assert.equal((await s1.del('/api/data/drivers/' + id.d1)).status, 403);
      assert.equal((await admin.get('/api/data/drivers/' + id.d2)).data.data.name, 'Priya Shah');
    });

    it('can only create driver logins for its own drivers, never admin logins', async () => {
      assert.equal((await s1.post('/api/data/staff', { name: 'X', username: 'evil', role: 'admin' })).status, 403);
      assert.equal((await s1.post('/api/data/staff', { name: 'X', username: 'evil2', role: 'subadmin', companyIds: [id.B] })).status, 403);
      assert.equal((await s1.post('/api/data/staff', { name: 'Priya', mobile: '0400000032', pin: '3232', role: 'driver', driverId: id.d2 })).status, 403);
      assert.equal((await s1.post('/api/data/staff', { name: 'Ramesh', mobile: '0400000031', pin: '3131', role: 'driver', driverId: id.d1 })).status, 201);
      const meId = (await s1.get('/api/auth/me')).data.user.id;
      assert.equal((await s1.patch('/api/data/staff/' + meId, { companyIds: [id.A, id.B], role: 'admin' })).status, 200);
      const me = (await s1.get('/api/auth/me')).data.user;
      assert.deepEqual(me.companyIds, [id.A], 'cannot widen own access');
      assert.equal(me.role, 'subadmin');
    });

    it('company details: only with permission, only allowed fields, only own companies', async () => {
      assert.equal((await s1.patch('/api/data/companies/' + id.A, { phone: '02 9999' })).status, 403, 'needs companies.edit');
      const meId = (await s1.get('/api/auth/me')).data.user.id;
      await admin.patch('/api/data/staff/' + meId, { permissions: ['drivers.view', 'drivers.manage', 'records.manage', 'companies.edit'] });
      assert.equal((await s1.patch('/api/data/companies/' + id.A, { phone: '02 9999', carRate: 999, name: 'Renamed' })).status, 200);
      const a = (await admin.get('/api/data/companies/' + id.A)).data.data;
      assert.equal(a.phone, '02 9999');
      assert.equal(a.carRate, 280);
      assert.equal(a.name, 'EWE');
      assert.equal((await s1.patch('/api/data/companies/' + id.B, { phone: '1' })).status, 403);
      assert.equal((await s1.post('/api/data/companies', { name: 'Mine' })).status, 403);
    });

    it('activity log shows only its companies', async () => {
      const log = await s1.get('/api/activity');
      assert.ok(log.data.entries.length > 0);
      assert.ok(log.data.entries.every((e: any) => e.actorId === log.data.entries.find((x: any) => x.actorName === 'Sub One')?.actorId || e.companyIds.includes(id.A)), 'only company A or own actions');
      assert.ok(!log.data.entries.some((e: any) => e.summary.includes('Priya Shah') && !e.companyIds.includes(id.A)));
    });

    it('losing a company assignment removes access straight away', async () => {
      const meId = (await s2.get('/api/auth/me')).data.user.id;
      await admin.patch('/api/data/staff/' + meId, { companyIds: [] });
      assert.equal((await s2.get('/api/data/drivers')).data.docs.length, 0);
      assert.equal((await s2.get('/api/data/days')).data.docs.length, 0);
    });
  });
}
