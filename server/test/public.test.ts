import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from './client.js';
import { startTestServer } from './server.js';

describe('website forms', () => {
  let t: Awaited<ReturnType<typeof startTestServer>>;
  let admin: Client;
  before(async () => { t = await startTestServer(); admin = await t.firstAdmin(); });
  after(async () => { await t.close(); });

  const hire = { name: 'Sarah Lim', phone: '0400 111 222', email: 'Sarah@Northgate.example', location: 'Botany NSW', service: 'Forklift Drivers', time: '07:30', date: '2027-01-04', note: 'Two drivers' };

  it('saves a hire request and emails the office', async () => {
    const before = t.env.mail.sent.length;
    const r = await new Client(t.base).post('/api/public/enquiry', { kind: 'hire', fields: hire });
    assert.equal(r.status, 201);
    const mail = t.env.mail.sent.slice(before).find((m) => m.to === 'info@umamanagement.com.au');
    assert.ok(mail, 'emailed to the office');
    assert.match(mail!.subject, /Hire a labourer: Sarah Lim \(Forklift Drivers\)/);
    assert.match(mail!.text, /Location: Botany NSW/);
    const list = await admin.get('/api/public/enquiries');
    assert.equal(list.status, 200);
    const row = list.data.enquiries.find((e: any) => e.kind === 'hire');
    assert.equal(row.fields.email, 'sarah@northgate.example');
    assert.equal(row.read, false);
  });

  it('checks the fields', async () => {
    const c = new Client(t.base);
    assert.match((await c.post('/api/public/enquiry', { kind: 'hire', fields: { ...hire, name: '' } })).data.error, /name/);
    assert.match((await c.post('/api/public/enquiry', { kind: 'hire', fields: { ...hire, service: 'Astronaut' } })).data.error, /service/);
    assert.match((await c.post('/api/public/enquiry', { kind: 'hire', fields: { ...hire, email: 'nope' } })).data.error, /valid email/);
    assert.match((await c.post('/api/public/enquiry', { kind: 'job', fields: { firstName: 'A' } })).data.error, /last name/);
    assert.equal((await c.post('/api/public/enquiry', { kind: 'other', fields: {} })).status, 400);
  });

  it('takes a job application and a newsletter sign-up', async () => {
    const c = new Client(t.base);
    const job = { firstName: 'Harpreet', lastName: 'Kaur', email: 'h@example.com', street: '1 George St', suburb: 'Parramatta', state: 'NSW', postcode: '2150', country: 'Australia', mobile: '0400222333', emergency: '0400333444', hours: '38', workRights: 'PR' };
    assert.equal((await c.post('/api/public/enquiry', { kind: 'job', fields: job })).status, 201);
    assert.equal((await c.post('/api/public/enquiry', { kind: 'newsletter', fields: { email: 'news@example.com' } })).status, 201);
    const kinds = (await admin.get('/api/public/enquiries')).data.enquiries.map((e: any) => e.kind);
    assert.ok(kinds.includes('job') && kinds.includes('newsletter'));
  });

  it('quietly drops bots that fill the hidden box', async () => {
    const n = (await admin.get('/api/public/enquiries')).data.enquiries.length;
    const r = await new Client(t.base).post('/api/public/enquiry', { kind: 'newsletter', fields: { email: 'bot@example.com' }, website: 'http://spam' });
    assert.equal(r.status, 200);
    assert.equal((await admin.get('/api/public/enquiries')).data.enquiries.length, n);
  });

  it('only Main Admins can read, mark and delete enquiries', async () => {
    assert.equal((await new Client(t.base).get('/api/public/enquiries')).status, 401);
    const mgr = await t.inviteAndJoin(admin, { name: 'Meera Manager', username: 'meera', email: 'meera@example.com', role: 'manager', active: true });
    assert.equal((await mgr.client.get('/api/public/enquiries')).status, 403);
    assert.equal((await mgr.client.get('/api/data/enquiries')).status >= 400, true);
    const row = (await admin.get('/api/public/enquiries')).data.enquiries[0];
    assert.equal((await admin.post('/api/public/enquiries', { id: row.id, read: true })).status, 200);
    assert.equal((await admin.get('/api/public/enquiries')).data.enquiries.find((e: any) => e.id === row.id).read, true);
    assert.equal((await admin.post('/api/public/enquiries', { id: row.id, delete: true })).status, 200);
    assert.equal((await admin.get('/api/public/enquiries')).data.enquiries.some((e: any) => e.id === row.id), false);
  });

  it('blocks posts from other websites', async () => {
    const r = await new Client(t.base).req('POST', '/api/public/enquiry', { kind: 'newsletter', fields: { email: 'x@example.com' } }, { origin: 'https://evil.example' });
    assert.equal(r.status, 403);
  });
});
