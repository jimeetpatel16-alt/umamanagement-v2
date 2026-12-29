// The AWS server must behave exactly like the old Cloudflare Worker.
// The same checks run on the local store and on DynamoDB (dynalite).
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { MemoryStore } from '../src/store/memory.js';
import { DynamoStore } from '../src/store/dynamo.js';
import { FsBlobStore } from '../src/blobs/fs.js';
import { makeMailer } from '../src/mail.js';
import { startServer } from '../src/index.js';
import type { AppEnv } from '../src/env.js';
import { Client, login, pinLogin, finishSignIn, useMailbox } from './client.js';
import { testClock } from './clock.js';
import { startDynalite } from './helpers.js';

export function testEnv(store: AppEnv['store'], blobs: FsBlobStore, extra: Partial<AppEnv> = {}): AppEnv {
  return {
    store, blobs, mail: makeMailer(), clock: testClock,
    config: { storageName: 'test', sessionDays: 7, googleMapsKey: '', publicUrl: 'http://localhost', cronSecret: 'cron-secret', encryptionKey: 'k'.repeat(64), webDir: join(import.meta.dirname, '..', '..', 'web'), isProduction: false },
    ...extra,
  };
}

function suite(label: string, makeStore: (blobs: FsBlobStore) => Promise<AppEnv['store']>) {
  describe(label, () => {
    let server: Server, base: string, admin: Client, env: AppEnv;
    const ids: Record<string, string> = {};
    before(async () => {
      const blobs = new FsBlobStore(mkdtempSync(join(tmpdir(), 'uma-')));
      env = testEnv(await makeStore(blobs), blobs, {
        AI: { run: async (model: string) => ({ response: JSON.stringify({ rows: [{ block: '59', name: 'urvik patel', parcels: 65 }], model }) }) },
      });
      useMailbox(() => env.mail.sent);
      server = await startServer(env, 0);
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    after(() => new Promise<void>((r) => server.close(() => r())));

    it('serves the website with security headers', async () => {
      const res = await fetch(base + '/');
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
      assert.equal((await fetch(base + '/../server/package.json')).status, 404);
      assert.equal((await fetch(base + '/app.js.before-x')).status, 404);
      const health = await (await fetch(base + '/api/health')).json();
      assert.equal(health.shared, true);
    });

    it('first admin sign-up happens once', async () => {
      admin = new Client(base);
      assert.equal((await admin.get('/api/auth/status')).data.hasAccounts, false);
      assert.equal((await admin.post('/api/auth/signup', { name: 'Jimeet Patel', mobile: '0400 000 001', password: 'short' })).status, 400);
      assert.match((await admin.post('/api/auth/signup', { name: 'Jimeet Patel', mobile: '0400 000 001', password: 'Str0ng!Passphrase#2026' })).data.error, /email/, 'an email is needed for sign-in codes');
      const r = await admin.post('/api/auth/signup', { name: 'Jimeet Patel', mobile: '0400 000 001', email: 'owner@example.com', password: 'Str0ng!Passphrase#2026' });
      assert.equal(r.status, 200);
      assert.equal(r.data.via, 'email', 'a sign-in code is emailed straight away');
      assert.equal(r.data.email, 'o****@example.com');
      const done = await finishSignIn(admin, r, '0400000001');
      assert.equal(done.data.user.role, 'admin');
      assert.equal((await new Client(base).post('/api/auth/signup', { name: 'X', mobile: '0400000009', password: 'Str0ng!Passphrase#2026' })).status, 409);
      assert.equal((await admin.get('/api/auth/me')).data.user.name, 'Jimeet Patel');
    });

    it('creates records and logins like before', async () => {
      ids.ewe = (await admin.post('/api/data/companies', { name: 'EWE', type: 'delivery', rateType: 'fixed', carRate: 280, vanRate: 330, active: true })).data.id;
      ids.d1 = (await admin.post('/api/data/drivers', { name: 'Ramesh Kumar', vehicleType: 'Van', active: true })).data.id;
      ids.d2 = (await admin.post('/api/data/drivers', { name: 'Aman Singh', vehicleType: 'Car', active: true })).data.id;
      assert.equal((await admin.post('/api/data/staff', { name: 'Ramesh Kumar', mobile: '0400000003', pin: '3333', role: 'driver', driverId: ids.d1, active: true })).status, 201);
      assert.equal((await admin.post('/api/data/staff', { name: 'Sam Staff', mobile: '0400000005', pin: '5555', role: 'staff', active: true })).status, 201);
      assert.equal((await admin.post('/api/data/staff', { name: 'Bad', mobile: '0400000006', pin: '12', role: 'staff' })).status, 400);
      await admin.put('/api/data/days/2026-11-10', { date: '2026-11-10', records: [
        { id: 'r1', driverName: 'Ramesh Kumar', companyName: 'EWE', parcels: 60, baseRate: 330 },
        { id: 'r2', driverName: 'Aman Singh', companyName: 'EWE', parcels: 40, baseRate: 280 }] });
      await admin.put('/api/data/days/2026-11-11', { date: '2026-11-11', records: [{ id: 'r3', driverName: 'Aman Singh', companyName: 'EWE', parcels: 41, baseRate: 280 }] });
      const days = await admin.get('/api/data/days');
      assert.deepEqual(days.data.docs.map((d: any) => d.id).sort(), ['2026-11-10', '2026-11-11']);
      const one = await admin.get('/api/data/days/2026-11-10');
      assert.equal(one.data.exists, true);
      assert.equal(one.data.data.records.length, 2);
      await admin.patch('/api/data/drivers/' + ids.d2, { mobile: '0411' });
      assert.equal((await admin.get('/api/data/drivers/' + ids.d2)).data.data.name, 'Aman Singh');
    });

    it('keeps each role to its own data', async () => {
      const driver = await pinLogin(base, '0400000003', '3333');
      const days = (await driver.get('/api/data/days')).data.docs;
      assert.deepEqual(days.map((d: any) => d.id), ['2026-11-10']);
      assert.equal((await driver.get('/api/data/labour')).data.docs.length, 0);
      assert.deepEqual((await driver.get('/api/data/drivers')).data.docs.map((d: any) => d.id), [ids.d1]);
      assert.equal((await driver.post('/api/data/driverSubmissions', { driverId: ids.d2, date: '2026-11-12' })).status, 403);
      assert.equal((await driver.post('/api/data/driverSubmissions', { driverId: ids.d1, date: '2026-11-12' })).status, 201);
      assert.equal((await driver.put('/api/data/days/2026-11-10', { records: [] })).status, 403);
      const settings = await admin.put('/api/data/settings/main', { businessName: 'UMA', bankBsb: '062-000', bankAccount: '1234' });
      assert.equal(settings.status, 200);
      const ds = (await driver.get('/api/data/settings/main')).data.data;
      assert.equal(ds.businessName, 'UMA');
      assert.equal(ds.bankBsb, undefined);

      const staff = await pinLogin(base, '0400000005', '5555');
      assert.equal((await staff.get('/api/data/invoices')).data.docs.length, 0);
      assert.equal((await staff.post('/api/data/invoices', { ref: 'x' })).status, 403);
      assert.equal((await staff.post('/api/data/staff', { name: 'A', mobile: '0400000007', pin: '7777', role: 'admin' })).status, 403);
      assert.equal((await staff.get('/api/data/settings/main')).data.data.bankAccount, undefined);
      assert.equal((await staff.get('/api/data/auditLog')).data.docs.length, 0);
    });

    it('locks a login after 5 wrong PINs', async () => {
      const c = new Client(base);
      for (let i = 0; i < 4; i++) assert.equal((await c.post('/api/auth/login', { identifier: '0400000005', secret: '0000' })).status, 401);
      assert.equal((await c.post('/api/auth/login', { identifier: '0400000005', secret: '0000' })).status, 429);
      assert.equal((await c.post('/api/auth/login', { identifier: '0400000005', secret: 'Str0ng!Passphrase#2026' })).status, 429);
    });

    it('signs out and revokes deleted logins', async () => {
      const driver = await pinLogin(base, '0400000003', '3333');
      await admin.post('/api/data/driverAssignments', { driverId: ids.d1, date: '2999-01-01' });
      await admin.post('/api/data/driverAssignments', { driverId: ids.d1, date: '2000-01-01' });
      const del = await admin.del('/api/data/drivers/' + ids.d1);
      assert.equal(del.data.revokedLogins, 1);
      assert.equal((await driver.get('/api/auth/me')).status, 401);
      const left = (await admin.get('/api/data/driverAssignments')).data.docs;
      assert.deepEqual(left.map((a: any) => a.data.date), ['2000-01-01']);
      const out = await admin.post('/api/auth/logout');
      assert.equal(out.status, 200);
      assert.equal((await admin.get('/api/auth/me')).status, 401);
      admin = await login(base, '0400000001', 'Str0ng!Passphrase#2026');
    });

    it('route planner address cache and AI table reader', async () => {
      const r = await admin.post('/api/route/geocache', { items: [{ address: '1 Test St, Kingswood NSW', lat: -33.76, lng: 150.72 }, { address: 'Bad', lat: 10, lng: 10 }] });
      assert.equal(r.data.saved, 1);
      const g = await admin.post('/api/route/geocode', { addresses: ['1 test st, kingswood nsw', 'Unknown 9 Rd'] });
      assert.equal(g.data.results[0].lat, -33.76);
      assert.equal(g.data.results[1].lookupInBrowser, true);
      const t = await admin.post('/api/records/read-table', { image: 'data:image/png;base64,AAAA' });
      assert.equal(t.data.rows[0].name, 'urvik patel');
    });

    it('stores route photos bigger than 400 KB', async () => {
      const big = 'data:image/jpeg;base64,' + 'A'.repeat(700_000);
      const created = await admin.post('/api/data/routePhotos', { driverId: 'x', photo: big });
      assert.equal(created.status, 201);
      const back = await admin.get('/api/data/routePhotos/' + created.data.id);
      assert.equal(back.data.data.photo.length, big.length);
    });
  });
}

suite('API on local store', async () => new MemoryStore());
let dyn: Awaited<ReturnType<typeof startDynalite>>;
suite('API on DynamoDB', async (blobs) => { dyn = await startDynalite(); return new DynamoStore(dyn.table, blobs, dyn.client); });
after(async () => { await dyn?.close(); });
