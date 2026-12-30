// Live map: drivers share their spot only while a delivery is on; the office sees
// it, scoped like the Routes page; finishing deletes it.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Client, login } from './client.js';
import { startTestServer } from './server.js';

describe('live driver locations', () => {
  let t: Awaited<ReturnType<typeof startTestServer>>;
  let admin: Client, ramesh: Client, priya: Client, sub: Client, pay: Client;
  const id: Record<string, string> = {};
  before(async () => {
    t = await startTestServer();
    admin = await t.firstAdmin();
    id.A = (await admin.post('/api/data/companies', { name: 'EWE', type: 'delivery', active: true })).data.id;
    id.B = (await admin.post('/api/data/companies', { name: 'Amazon Flex', type: 'delivery', active: true })).data.id;
    id.d1 = (await admin.post('/api/data/drivers', { name: 'Ramesh Kumar', companyIds: [id.A], vehicleType: 'Van', active: true })).data.id;
    id.d2 = (await admin.post('/api/data/drivers', { name: 'Priya Shah', companyIds: [id.B], active: true })).data.id;
    await admin.post('/api/data/staff', { name: 'Ramesh Kumar', mobile: '0412345678', pin: '3333', role: 'driver', driverId: id.d1, active: true });
    await admin.post('/api/data/staff', { name: 'Priya Shah', mobile: '0412345679', pin: '4444', role: 'driver', driverId: id.d2, active: true });
    ramesh = await login(t.base, '0412345678', '3333');
    priya = await login(t.base, '0412345679', '4444');
    sub = (await t.inviteAndJoin(admin, { name: 'Sub A', username: 'suba', role: 'subadmin', companyIds: [id.A], permissions: ['drivers.view'] })).client;
    pay = (await t.inviteAndJoin(admin, { name: 'Pat Payments', username: 'pat', email: 'pat@example.com', role: 'payments' })).client;
  });
  after(() => t.close());

  it('a driver starts a delivery and the office sees them', async () => {
    assert.equal((await ramesh.get('/api/live/me')).data.sharing, false);
    assert.equal((await ramesh.post('/api/live/me', { lat: 999, lng: 151 })).status, 400);
    assert.equal((await ramesh.post('/api/live/me', { lat: -33.8628, lng: 150.9668, accuracy: 8, heading: 90, speed: 10 })).status, 200);
    assert.equal((await priya.post('/api/live/me', { lat: -33.80, lng: 151.0 })).status, 200);
    assert.equal((await ramesh.get('/api/live/me')).data.sharing, true);
    const all = (await admin.get('/api/live')).data.drivers;
    assert.deepEqual(all.map((d: any) => d.name), ['Priya Shah', 'Ramesh Kumar']);
    const r = all.find((d: any) => d.name === 'Ramesh Kumar');
    assert.equal(r.lat, -33.8628); assert.equal(r.vehicle, 'Van'); assert.ok(r.ageSec <= 2);
  });

  it('only the latest spot is kept', async () => {
    await ramesh.post('/api/live/me', { lat: -33.8700, lng: 150.9700 });
    const docs = await t.env.store.list('liveLocations');
    assert.equal(docs.filter((d) => d.id === id.d1).length, 1);
    assert.equal(docs.find((d) => d.id === id.d1)!.data.lat, -33.87);
  });

  it('Admins see only their drivers; others see nothing; nobody can post for a driver', async () => {
    assert.deepEqual((await sub.get('/api/live')).data.drivers.map((d: any) => d.name), ['Ramesh Kumar']);
    assert.equal((await pay.get('/api/live')).status, 403);
    assert.equal((await ramesh.get('/api/live')).status, 403, 'drivers can\u2019t see other drivers');
    assert.equal((await admin.post('/api/live/me', { lat: -33.8, lng: 151 })).status, 403);
    assert.equal((await admin.get('/api/data/liveLocations')).status >= 400, true);
  });

  it('finishing the delivery deletes the location', async () => {
    assert.equal((await ramesh.del('/api/live/me')).status, 200);
    assert.equal(await t.env.store.get('liveLocations', id.d1), null);
    assert.deepEqual((await admin.get('/api/live')).data.drivers.map((d: any) => d.name), ['Priya Shah']);
  });

  it('a location left on for hours is thrown away', async () => {
    const doc = await t.env.store.get('liveLocations', id.d2);
    await t.env.store.put('liveLocations', id.d2, { ...doc!.data, at: new Date(Date.now() - 4 * 3600 * 1000).toISOString() });
    assert.equal((await admin.get('/api/live')).data.drivers.length, 0);
    assert.equal(await t.env.store.get('liveLocations', id.d2), null);
  });
});
