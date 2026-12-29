import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from './client.js';
import { startTestServer } from './server.js';

describe('hiring calls (customer service)', () => {
  let t: Awaited<ReturnType<typeof startTestServer>>;
  let admin: Client, cs: { id: string; client: Client }, cs2: { id: string; client: Client }, pay: { id: string; client: Client }, sub: { id: string; client: Client };
  before(async () => {
    t = await startTestServer();
    admin = await t.firstAdmin();
    cs = await t.inviteAndJoin(admin, { name: 'Cara Service', username: 'cara', email: 'cara@example.com', role: 'support', active: true });
    cs2 = await t.inviteAndJoin(admin, { name: 'Dev Service', username: 'dev', email: 'dev@example.com', role: 'support', active: true });
    pay = await t.inviteAndJoin(admin, { name: 'Pat Payments', username: 'pat', email: 'pat@example.com', role: 'payments', active: true });
    sub = await t.inviteAndJoin(admin, { name: 'Bob Admin', username: 'bob', email: 'bob@example.com', role: 'subadmin', companyIds: [], active: true });
  });
  after(async () => { await t.close(); });

  it('customer service logs a call; bad numbers, states and cities are explained', async () => {
    assert.equal((await cs.client.get('/api/auth/me')).data.user.role, 'support');
    let r = await cs.client.post('/api/hiring-calls', { phone: '0412 34', state: 'NSW', city: 'Sydney' });
    assert.equal(r.status, 400); assert.match(r.data.error, /10 digits/);
    r = await cs.client.post('/api/hiring-calls', { phone: '0412345678', state: 'XX', city: 'Sydney' });
    assert.equal(r.status, 400); assert.match(r.data.error, /state/);
    r = await cs.client.post('/api/hiring-calls', { phone: '0412345678', state: 'NSW', city: '' });
    assert.equal(r.status, 400); assert.match(r.data.error, /city/);
    r = await cs.client.post('/api/hiring-calls', { phone: '+61 412 345 678', name: 'Gurpreet', role: 'driver', state: 'nsw', city: 'Blacktown', told: ['pay', 'hours', 'bogus'], toldDetails: '$280 a day, 7am start', notes: 'Has a van', outcome: 'callback', callbackOn: '2027-01-05' });
    assert.equal(r.status, 201);
    assert.equal(r.data.phone, '0412345678');
    assert.equal(r.data.state, 'NSW');
    assert.deepEqual(r.data.told, ['pay', 'hours']);
    assert.equal(r.data.byName, 'Cara Service');
  });

  it('finds the same number again, whoever logged it', async () => {
    const c = await cs2.client.get('/api/hiring-calls/check?phone=0412%20345%20678');
    assert.equal(c.data.calls.length, 1);
    assert.equal(c.data.calls[0].byName, 'Cara Service');
  });

  it('only the person who logged a call or a Main Admin can change it; only a Main Admin deletes', async () => {
    const list = (await cs.client.get('/api/hiring-calls')).data;
    assert.equal(list.calls.length, 1); assert.equal(list.canDelete, false);
    const id = list.calls[0].id;
    const body = { ...list.calls[0], outcome: 'hired' };
    assert.equal((await cs2.client.put(`/api/hiring-calls/${id}`, body)).status, 403);
    assert.equal((await cs.client.put(`/api/hiring-calls/${id}`, body)).data.outcome, 'hired');
    assert.equal((await cs.client.del(`/api/hiring-calls/${id}`)).status, 403);
    const all = (await admin.get('/api/hiring-calls')).data;
    assert.equal(all.calls.length, 1); assert.equal(all.canDelete, true);
    assert.deepEqual(all.team.map((x: any) => x.name).sort(), ['Cara Service', 'Dev Service']);
    assert.equal((await admin.put(`/api/hiring-calls/${id}`, { ...body, notes: 'Starts Monday' })).data.notes, 'Starts Monday');
    assert.equal((await admin.del(`/api/hiring-calls/${id}`)).status, 200);
    assert.equal((await admin.get('/api/hiring-calls')).data.calls.length, 0);
  });

  it('nobody else can see hiring calls, and customer service sees nothing else', async () => {
    await cs.client.post('/api/hiring-calls', { phone: '0400111222', state: 'VIC', city: 'Dandenong' });
    for (const who of [pay, sub]) assert.equal((await who.client.get('/api/hiring-calls')).status, 403);
    assert.equal((await admin.get('/api/data/hiringCalls')).status >= 400, true);
    const drivers = await cs.client.get('/api/data/drivers');
    const docs = drivers.data?.docs || [];
    assert.equal(docs.length, 0);
    assert.equal((await cs.client.post('/api/data/drivers', { name: 'Sneaky' })).status, 403);
    assert.equal((await cs.client.get('/api/pay-run?from=2026-12-01&to=2026-12-31')).status, 403);
  });
});
