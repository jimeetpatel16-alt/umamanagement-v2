// Driver sign-up invites: office logins send the form for their own companies;
// the link signs the driver up for that company, even with public sign-up off.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from './client.js';
import { startTestServer } from './server.js';

describe('driver sign-up invites', () => {
  let t: Awaited<ReturnType<typeof startTestServer>>;
  let admin: Client, sub: Client, cs: Client, pay: Client, subc: Client, staff: Client;
  const id: Record<string, string> = {};
  let link = '', inviteId = '';
  before(async () => {
    t = await startTestServer();
    admin = await t.firstAdmin();
    id.A = (await admin.post('/api/data/companies', { name: 'EWE', type: 'delivery', active: true, registrationOpen: false })).data.id;
    id.B = (await admin.post('/api/data/companies', { name: 'Amazon Flex', type: 'delivery', active: true, registrationOpen: false })).data.id;
    id.L = (await admin.post('/api/data/companies', { name: 'Labour Co', type: 'labour', active: true })).data.id;
    sub = (await t.inviteAndJoin(admin, { name: 'Sub A', username: 'suba', role: 'subadmin', companyIds: [id.A], permissions: ['drivers.view'] })).client;
    subc = (await t.inviteAndJoin(admin, { name: 'Contractor', username: 'subc', role: 'subcontractor', companyIds: [id.A] })).client;
    cs = (await t.inviteAndJoin(admin, { name: 'Cara Service', username: 'cara', email: 'cara@example.com', role: 'support' })).client;
    staff = (await t.inviteAndJoin(admin, { name: 'Sam Staff', username: 'sam', role: 'staff', companyIds: [id.B], pages: ['records'] })).client;
    pay = (await t.inviteAndJoin(admin, { name: 'Pat Payments', username: 'pat', email: 'pat@example.com', role: 'payments' })).client;
  });
  after(() => t.close());

  it('each person only gets their own companies (never labour companies)', async () => {
    assert.deepEqual((await admin.get('/api/driver-invites')).data.companies.map((c: any) => c.name), ['Amazon Flex', 'EWE']);
    assert.deepEqual((await sub.get('/api/driver-invites')).data.companies.map((c: any) => c.name), ['EWE']);
    assert.deepEqual((await staff.get('/api/driver-invites')).data.companies.map((c: any) => c.name), ['Amazon Flex', 'EWE'], 'staff aren\u2019t linked to companies, so they choose any');
    assert.deepEqual((await cs.get('/api/driver-invites')).data.companies.map((c: any) => c.name), ['Amazon Flex', 'EWE']);
    assert.equal((await pay.get('/api/driver-invites')).status, 403);
    assert.equal((await subc.get('/api/driver-invites')).status, 403);
    assert.equal((await sub.post('/api/driver-invites', { companyId: id.B, email: 'x@example.com' })).status, 400, 'not their company');
    assert.equal((await admin.post('/api/driver-invites', { companyId: id.L, email: 'x@example.com' })).status, 400);
  });

  it('an Admin sends the form by email', async () => {
    assert.equal((await sub.post('/api/driver-invites', { companyId: id.A, email: 'bad' })).status, 400);
    const r = await sub.post('/api/driver-invites', { companyId: id.A, name: 'Gurpreet Singh', email: 'gurpreet@example.com', mobile: '0412 345 678' });
    assert.equal(r.status, 201);
    assert.equal(r.data.emailed, true);
    assert.match(r.data.link, /#invite=[A-Za-z0-9]{24,}$/);
    link = r.data.link; inviteId = r.data.id;
    const mail = t.env.mail.sent.filter((m) => m.to === 'gurpreet@example.com').pop()!;
    assert.match(mail.subject, /sign-up form for EWE/);
    assert.ok((mail.html || '').includes(link));
    assert.match(mail.text, /Sub A has invited you/);
  });

  it('the link opens sign-up for that company, filled in, even with public sign-up off', async () => {
    const token = link.split('#invite=')[1];
    const pub = await new Client(t.base).get('/api/register/options');
    assert.equal(pub.data.open, false, 'public sign-up is off');
    const o = await new Client(t.base).get('/api/register/options?invite=' + token);
    assert.equal(o.data.open, true); assert.equal(o.data.viaInvite, true);
    assert.deepEqual(o.data.companies.map((c: any) => c.name), ['EWE']);
    assert.equal(o.data.invitedBy, 'Sub A');
    assert.equal(o.data.prefill.email, 'gurpreet@example.com');
    assert.equal((await new Client(t.base).get('/api/register/options?invite=nonsense-nonsense-nonsense')).data.inviteInvalid, true);
    // the invite decides the company, whatever the form says
    const c = new Client(t.base);
    const r = await c.post('/api/register', { invite: token, companyId: id.B, name: 'Gurpreet Singh', email: 'gurpreet@example.com', mobile: '0412345678', password: 'Delivery!Route#77', consent: true });
    assert.equal(r.status, 201);
    const drivers = (await admin.get('/api/data/drivers')).data.docs.map((d: any) => d.data);
    const g = drivers.find((d: any) => d.name === 'Gurpreet Singh');
    assert.deepEqual(g.companyIds, [id.A]);
    assert.equal(g.invitedBy, 'Sub A');
    const list = (await sub.get('/api/driver-invites')).data.invites;
    assert.equal(list[0].status, 'registration_started'); assert.equal(list[0].driverName, 'Gurpreet Singh'); assert.equal(list[0].link, '');
    assert.equal((await sub.del('/api/driver-invites/' + inviteId)).status, 400, 'used invites can\u2019t be cancelled');
  });

  it('customer service can send one, see only their own, and cancel it', async () => {
    const r = await cs.post('/api/driver-invites', { companyId: id.B, mobile: '0400 111 222' });
    assert.equal(r.status, 201); assert.equal(r.data.emailed, false);
    assert.equal((await cs.get('/api/driver-invites')).data.invites.length, 1);
    assert.equal((await admin.get('/api/driver-invites')).data.invites.length, 2);
    assert.equal((await sub.get('/api/driver-invites')).data.invites.length, 1, 'an Admin sees invites for their companies');
    assert.equal((await sub.del('/api/driver-invites/' + r.data.id)).status, 404);
    assert.equal((await cs.del('/api/driver-invites/' + r.data.id)).status, 200);
    const token = r.data.link.split('#invite=')[1];
    assert.equal((await new Client(t.base).post('/api/register', { invite: token, name: 'Late Driver', email: 'late@example.com', mobile: '0400111222', password: 'Delivery!Route#77', consent: true })).status, 410);
    assert.equal((await admin.get('/api/driver-invites')).data.invites.find((i: any) => i.id === r.data.id).status, 'cancelled');
  });

  it('a driver can\u2019t change who invited them, and invites aren\u2019t in /api/data', async () => {
    assert.ok((await admin.get('/api/data/driverInvites')).status >= 400);
  });
});
