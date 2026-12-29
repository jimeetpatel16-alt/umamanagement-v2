// The full driver journey: register → verify email → profile → documents →
// submit → review → approve, plus every rule and isolation check on the way.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Client, lastCode } from './client.js';
import { startTestServer } from './server.js';

const PDF = new TextEncoder().encode('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');
const BAD_PDF = new TextEncoder().encode('%PDF-1.4\n1 0 obj << /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >> endobj\n%%EOF');
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(200).fill(7)]);
const EXE = new TextEncoder().encode('MZ\x90\x00 this is not a document');
const future = (days: number) => new Date(Date.now() + days * 86400_000).toISOString().slice(0, 10);

async function upload(c: Client, type: string, body: Uint8Array, q: Record<string, string> = {}) {
  const params = new URLSearchParams({ type, ...q });
  return c.req('POST', `/api/documents/upload?${params}`, body, { 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(`${type}.bin`) });
}

describe('driver onboarding', () => {
  let t: Awaited<ReturnType<typeof startTestServer>>;
  let admin: Client, subA: Client, subB: Client, subLimited: Client, driver: Client;
  const id: Record<string, string> = {};
  before(async () => {
    t = await startTestServer();
    admin = await t.firstAdmin();
    id.A = (await admin.post('/api/data/companies', { name: 'EWE', active: true, registrationOpen: true })).data.id;
    id.B = (await admin.post('/api/data/companies', { name: 'Amazon Flex', active: true })).data.id;
    subA = (await t.inviteAndJoin(admin, { name: 'Sub A', username: 'suba', email: 'suba@example.com', role: 'subadmin', companyIds: [id.A] })).client;
    subB = (await t.inviteAndJoin(admin, { name: 'Sub B', username: 'subb', role: 'subadmin', companyIds: [id.B] })).client;
    subLimited = (await t.inviteAndJoin(admin, { name: 'Sub L', username: 'subl', role: 'subadmin', companyIds: [id.A], permissions: ['drivers.view', 'onboarding.review'] })).client;
  });
  after(() => t.close());

  it('shows which companies are open for registration', async () => {
    const r = await new Client(t.base).get('/api/register/options');
    assert.equal(r.data.open, true);
    assert.deepEqual(r.data.companies.map((c: any) => c.name), ['EWE']);
    const comp = (await admin.get('/api/data/companies/' + id.B)).data.data;
    assert.ok(comp.joinCode, 'every company gets a join code');
    const viaCode = await new Client(t.base).get('/api/register/options?code=' + comp.joinCode);
    assert.deepEqual(viaCode.data.companies.map((c: any) => c.name), ['Amazon Flex']);
    assert.equal((await new Client(t.base).get('/api/auth/status')).data.registrationOpen, true);
  });

  it('registration checks details and refuses duplicates', async () => {
    const c = new Client(t.base);
    const ok = { name: 'Harpreet Kaur', email: 'harpreet@example.com', mobile: '0411 222 333', password: 'Delivery!Route#77', companyId: id.A, consent: true };
    assert.equal((await c.post('/api/register', { ...ok, password: 'short' })).status, 400);
    assert.equal((await c.post('/api/register', { ...ok, consent: false })).status, 400);
    assert.equal((await c.post('/api/register', { ...ok, companyId: id.B })).status, 400, 'closed company needs the join link');
    assert.equal((await c.post('/api/register', { ...ok, name: 'Harpreet' })).status, 400, 'full name');
    const r = await c.post('/api/register', ok);
    assert.equal(r.status, 201);
    assert.equal(r.data.verify, true);
    assert.equal((await new Client(t.base).post('/api/register', ok)).status, 409);
    // Not signed in until the email code is entered.
    assert.equal((await c.get('/api/auth/me')).status, 401);
    const mail = t.env.mail.sent.filter((m) => m.to === 'harpreet@example.com').pop()!;
    const code = mail.text.match(/code is (\d{6})/)![1];
    assert.equal((await c.post('/api/register/verify', { ticket: r.data.ticket, code: '000000' })).status, 401);
    const v = await c.post('/api/register/verify', { ticket: r.data.ticket, code });
    assert.equal(v.status, 200);
    assert.equal(v.data.user.role, 'driver');
    driver = c;
    id.d = v.data.user.driverId;
  });

  it('tells the right people about a new driver', async () => {
    const a = await subA.get('/api/notifications');
    assert.ok(a.data.notifications.some((n: any) => n.type === 'driver_registered' && n.driverId === id.d));
    assert.ok((await admin.get('/api/notifications')).data.notifications.some((n: any) => n.type === 'driver_registered'));
    assert.equal((await subB.get('/api/notifications')).data.notifications.length, 0, 'other subcontractor hears nothing');
  });

  it('an unverified driver must enter the email code when signing in', async () => {
    const c = new Client(t.base);
    const r = await c.post('/api/register', { name: 'Late Verifier', email: 'late@example.com', mobile: '0411999000', password: 'Delivery!Route#78', companyId: id.A, consent: true });
    assert.equal(r.status, 201);
    const c2 = new Client(t.base);
    const s = await c2.post('/api/auth/login', { identifier: 'late@example.com', secret: 'Delivery!Route#78' });
    assert.equal(s.data.via, 'email');
    assert.equal(s.data.user, undefined);
    // The emailed sign-in code also confirms the address.
    const ok = await c2.post('/api/auth/mfa', { ticket: s.data.ticket, code: lastCode('late@example.com') });
    assert.equal(ok.status, 200);
    const all = (await admin.get('/api/data/staff')).data.docs.map((d: any) => d.data);
    assert.equal(all.find((p: any) => p.email === 'late@example.com').emailVerified, true);
  });

  it('profile sections are checked, and progress moves the status on', async () => {
    let me = await driver.get('/api/onboarding/me');
    assert.equal(me.data.status, 'registration_started');
    assert.equal(me.data.readiness.canSubmit, false);
    assert.equal((await driver.put('/api/onboarding/me', { contact: { mobile: '0411222333', email: 'harpreet@example.com', address: { line1: '1 Test St', suburb: 'Kingswood', state: 'NSW', postcode: '27' } } })).status, 400);
    assert.equal((await driver.put('/api/onboarding/me', { personal: { firstName: 'Harpreet', lastName: 'Kaur', dateOfBirth: '2015-01-01' } })).status, 400, 'too young');
    const r = await driver.put('/api/onboarding/me', {
      personal: { firstName: 'Harpreet', lastName: 'Kaur', dateOfBirth: '1995-04-12', licenceNumber: '12345678', licenceState: 'nsw' },
      contact: { mobile: '0411222333', email: 'harpreet@example.com', address: { line1: '1 Test St', suburb: 'Kingswood', state: 'nsw', postcode: '2747' } },
      vehicle: { vehicle: { type: 'Van', rego: 'abc-123', regoState: 'NSW', make: 'Toyota', model: 'HiAce', year: '2019' } },
      emergency: { emergencyContact: { name: 'Gurpreet Kaur', relationship: 'Sister', phone: '0400 555 666' } },
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.status, 'registration_started', 'bank details still needed');
    me = await driver.get('/api/onboarding/me');
    assert.deepEqual(me.data.readiness.profileMissing, { bank: ['bankDetailsSet'] });
    assert.match((await driver.put('/api/bank/me', { accountName: 'Harpreet Kaur', bsb: '06200', accountNumber: '12345678' })).data.error, /BSB/);
    assert.match((await driver.put('/api/bank/me', { accountName: 'Harpreet Kaur', bsb: '062-000', accountNumber: '12' })).data.error, /account number/);
    const bank = await driver.put('/api/bank/me', { accountName: 'Harpreet Kaur', bsb: '062-000', accountNumber: '9876 5432' });
    assert.equal(bank.status, 200);
    assert.equal(bank.data.account, '\u2022\u2022\u2022\u2022432', 'the driver sees only the last 3 digits');
    me = await driver.get('/api/onboarding/me');
    assert.equal(me.data.status, 'documents_pending');
    assert.equal(me.data.driver.vehicle.rego, 'ABC123');
    assert.equal(me.data.driver.vehicleType, 'Van');
    assert.deepEqual(me.data.readiness.profileMissing, {});
    assert.equal(JSON.stringify(me.data).includes('98765432'), false, 'the account number is never in the application');
  });

  it('uploads: only real PDFs/photos, safe PDFs, with expiry dates', async () => {
    assert.equal((await upload(driver, 'drivers_licence', EXE, { expiry: future(400) })).status, 400);
    assert.equal((await upload(driver, 'drivers_licence', BAD_PDF, { expiry: future(400) })).status, 400);
    assert.equal((await upload(driver, 'drivers_licence', PDF)).status, 400, 'expiry needed');
    assert.equal((await upload(driver, 'drivers_licence', PDF, { expiry: '2020-01-01' })).status, 400, 'already expired');
    assert.equal((await upload(driver, 'made_up', PDF)).status, 400);
    const ok = await upload(driver, 'drivers_licence', PDF, { expiry: future(400) });
    assert.equal(ok.status, 201);
    assert.equal(ok.data.document.status, 'pending');
    assert.equal(ok.data.document.fileKey, undefined, 'storage location is never sent to the browser');
    id.lic = ok.data.id;
    const early = await driver.post('/api/onboarding/me/submit');
    assert.equal(early.status, 400);
    assert.deepEqual(early.data.readiness.docsMissing.sort(), ['identification', 'vehicle_insurance', 'vehicle_registration']);
    id.rego = (await upload(driver, 'vehicle_registration', JPEG, { expiry: future(200) })).data.id;
    id.ins = (await upload(driver, 'vehicle_insurance', PDF, { expiry: future(20) })).data.id;
    id.idDoc = (await upload(driver, 'identification', JPEG)).data.id;
  });

  it('an unapproved driver cannot record delivery work', async () => {
    const r = await driver.post('/api/data/driverSubmissions', { driverId: id.d, date: '2026-12-01' });
    assert.equal(r.status, 403);
  });

  it('submitting tells the company\u2019s reviewers', async () => {
    const r = await driver.post('/api/onboarding/me/submit');
    assert.equal(r.status, 200);
    assert.equal((await driver.get('/api/onboarding/me')).data.status, 'registration_submitted');
    assert.equal((await driver.put('/api/onboarding/me', { vehicle: { vehicle: { type: 'Car', rego: 'X1', make: 'A', model: 'B' } } })).status, 409, 'locked while under review');
    assert.ok((await subA.get('/api/notifications')).data.notifications.some((n: any) => n.type === 'application_submitted'));
  });

  it('other subcontractors can\u2019t see the driver or open their documents', async () => {
    assert.equal((await subB.get('/api/onboarding/driver/' + id.d)).status, 404);
    assert.equal((await subB.get(`/api/documents/${id.lic}/file`)).status, 404);
    assert.equal((await subB.post(`/api/documents/${id.lic}/review`, { decision: 'approve' })).status, 404);
    assert.ok(!(await subB.get('/api/onboarding/applications')).data.drivers.some((d: any) => d.id === id.d));
    assert.ok(!(await subB.get('/api/documents')).data.documents.some((d: any) => d.driverId === id.d));
    assert.equal((await new Client(t.base).get(`/api/documents/${id.lic}/file`)).status, 401);
  });

  it('the company\u2019s Sub-Admin sees the application and can open files', async () => {
    const apps = await subA.get('/api/onboarding/applications');
    const row = apps.data.drivers.find((d: any) => d.id === id.d);
    assert.equal(row.status, 'registration_submitted');
    assert.equal(row.docsPending, 4);
    const f = await subA.get(`/api/documents/${id.lic}/file`);
    assert.equal(f.status, 200);
    assert.equal(f.headers.get('content-type'), 'application/pdf');
    assert.equal(f.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(Buffer.from(f.data), Buffer.from(PDF));
    const log = await admin.get('/api/activity?action=view');
    assert.ok(log.data.entries.some((e: any) => e.actorName === 'Sub A'), 'opening a document is logged');
  });

  it('reviewing documents: reasons required, permissions checked', async () => {
    assert.equal((await subLimited.post(`/api/documents/${id.lic}/review`, { decision: 'approve' })).status, 403);
    assert.equal((await subA.post(`/api/documents/${id.ins}/review`, { decision: 'reject' })).status, 400);
    assert.equal((await subA.post(`/api/documents/${id.lic}/review`, { decision: 'approve' })).status, 200);
    assert.equal((await driver.get('/api/onboarding/me')).data.status, 'under_review', 'first review starts the review');
    const rej = await subA.post(`/api/documents/${id.ins}/review`, { decision: 'reject', reason: 'Policy dates are cut off' });
    assert.equal(rej.data.driverStatus, 'info_required');
    const me = await driver.get('/api/onboarding/me');
    assert.match(me.data.driver.infoRequest.message, /insurance/);
    const n = await driver.get('/api/notifications');
    assert.ok(n.data.notifications.some((x: any) => x.type === 'document_rejected' && /cut off/.test(x.body)));
    assert.ok(t.env.mail.sent.some((m) => m.to === 'harpreet@example.com' && /needs replacing/.test(m.subject)), 'driver emailed');
  });

  it('the driver fixes it and re-submits; approval needs every document approved', async () => {
    id.ins2 = (await upload(driver, 'vehicle_insurance', PDF, { expiry: future(300) })).data.id;
    assert.equal((await driver.post('/api/onboarding/me/submit')).status, 200);
    assert.equal((await subA.post(`/api/onboarding/driver/${id.d}/action`, { action: 'approve' })).status, 409, 'documents first');
    for (const d of [id.rego, id.ins2, id.idDoc]) assert.equal((await subA.post(`/api/documents/${d}/review`, { decision: 'approve' })).status, 200);
    assert.equal((await subLimited.post(`/api/onboarding/driver/${id.d}/action`, { action: 'approve' })).status, 403);
    const ok = await subA.post(`/api/onboarding/driver/${id.d}/action`, { action: 'approve' });
    assert.equal(ok.status, 200);
    assert.equal((await driver.get('/api/onboarding/me')).data.status, 'approved');
    assert.ok((await driver.get('/api/notifications')).data.notifications.some((x: any) => x.type === 'driver_approved'));
    assert.equal((await driver.post('/api/data/driverSubmissions', { driverId: id.d, date: '2026-12-01', companyId: id.A })).status, 201, 'approved drivers can work');
  });

  it('keeps a full history', async () => {
    const h = (await admin.get('/api/onboarding/driver/' + id.d)).data.history.map((x: any) => x.summary).reverse();
    for (const step of ['Registered for EWE', 'Registration Started → Documents Pending', 'Documents Pending → Registration Submitted', 'Registration Submitted → Under Review', 'Under Review → Additional Information Required', 'Approved']) {
      assert.ok(h.some((s: string) => s.includes(step)), `history has "${step}"`);
    }
  });

  it('a replacement doesn\u2019t make an approved driver non-compliant until it\u2019s reviewed', async () => {
    const newRego = (await upload(driver, 'vehicle_registration', PDF, { expiry: future(500) })).data.id;
    assert.equal((await driver.get('/api/onboarding/me')).data.status, 'approved');
    await subA.post(`/api/documents/${newRego}/review`, { decision: 'approve' });
    const docs = (await driver.get('/api/onboarding/me')).data.documents;
    assert.equal(docs.find((d: any) => d.id === id.rego).status, 'replaced');
  });

  it('approved drivers can update details (reviewers are told); suspension blocks work', async () => {
    assert.equal((await driver.put('/api/onboarding/me', { vehicle: { vehicle: { type: 'Van', rego: 'NEW123', make: 'Toyota', model: 'HiAce' } } })).status, 200);
    assert.ok((await subA.get('/api/notifications')).data.notifications.some((n: any) => n.type === 'driver_updated'));
    assert.equal((await subA.post(`/api/onboarding/driver/${id.d}/action`, { action: 'suspend' })).status, 400, 'reason needed');
    assert.equal((await subA.post(`/api/onboarding/driver/${id.d}/action`, { action: 'suspend', note: 'Customer complaint under investigation' })).status, 200);
    assert.equal((await driver.post('/api/data/driverSubmissions', { driverId: id.d, date: '2026-12-02', companyId: id.A })).status, 403);
    assert.equal((await subA.post(`/api/onboarding/driver/${id.d}/action`, { action: 'reinstate' })).data.status, 'approved');
  });

  it('documents can be removed only before review; admin edits can\u2019t skip the workflow', async () => {
    const extra = (await upload(driver, 'police_check', PDF)).data.id;
    assert.equal((await driver.post(`/api/documents/${extra}/delete`)).status, 200);
    assert.equal((await driver.post(`/api/documents/${id.lic}/delete`)).status, 409);
    const late = (await admin.get('/api/onboarding/applications')).data.drivers.find((d: any) => d.name === 'Late Verifier');
    assert.equal(late.status, 'registration_started');
    await admin.put('/api/data/drivers/' + late.id, { name: 'Late Verifier', onboardingStatus: 'approved' });
    assert.equal((await admin.get('/api/onboarding/driver/' + late.id)).data.status, 'registration_started');
    const added = await admin.post('/api/data/drivers', { name: 'Walk-in Driver', companyIds: [id.A], onboardingStatus: 'rejected' });
    assert.equal((await admin.get('/api/onboarding/driver/' + added.data.id)).data.status, 'approved', 'admin-added drivers start approved');
  });

  it('notifications: unread count, mark as read, email preferences', async () => {
    const before = await driver.get('/api/notifications');
    assert.ok(before.data.unread > 0);
    await driver.post('/api/notifications/read', { all: true });
    assert.equal((await driver.get('/api/notifications')).data.unread, 0);
    const p = await driver.req('PUT', '/api/notifications/preferences', { email: { document_rejected: false } });
    assert.equal(p.status, 200);
    const prefs = await driver.get('/api/notifications/preferences');
    assert.equal(prefs.data.prefs.email.document_rejected, false);
  });
});
