import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from './client.js';
import { startTestServer } from './server.js';

describe('platform settings', () => {
  let t: Awaited<ReturnType<typeof startTestServer>>;
  let admin: Client, sub: Client;
  before(async () => {
    t = await startTestServer();
    admin = await t.firstAdmin();
    const A = (await admin.post('/api/data/companies', { name: 'EWE' })).data.id;
    sub = (await t.inviteAndJoin(admin, { name: 'Sub A', username: 'suba', role: 'subadmin', companyIds: [A] })).client;
  });
  after(() => t.close());

  it('shows the defaults', async () => {
    const r = await admin.get('/api/settings/platform');
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.compliance.reminderDays, [60, 30, 14, 7, 0]);
    assert.equal(r.data.security.idleMinutes, 30);
    assert.ok(r.data.notifications.types.document_expiring);
  });

  it('only Main Admins can see or change it', async () => {
    assert.equal((await sub.get('/api/settings/platform')).status, 403);
    assert.equal((await sub.req('PUT', '/api/settings/platform', { security: { idleMinutes: 200 } })).status, 403);
  });

  it('checks values and saves them', async () => {
    assert.equal((await admin.req('PUT', '/api/settings/platform', { security: { idleMinutes: 2 } })).status, 400);
    assert.equal((await admin.req('PUT', '/api/settings/platform', { compliance: { reminderDays: '90, 30, x' } })).status, 400);
    const ok = await admin.req('PUT', '/api/settings/platform', {
      compliance: { reminderDays: '90, 30, 30, 0', overdueEveryDays: 3, documentTypes: [{ label: 'Police check', required: true, expiry: 'required' }, { label: 'Police check', expiry: 'none' }] },
      security: { idleMinutes: 45, maxFailedAttempts: 4 },
      notifications: { email: { document_uploaded: true, bogus: true }, sms: {} },
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.deepEqual(ok.data.compliance.reminderDays, [90, 30, 0]);
    assert.deepEqual(ok.data.compliance.documentTypes.map((d: any) => d.key), ['police_check', 'police_check_2']);
    assert.equal(ok.data.security.idleMinutes, 45);
    assert.deepEqual(ok.data.notifications.defaults.email, { document_uploaded: true });
  });

  it('an ordinary Settings save keeps these values', async () => {
    const cur = (await admin.get('/api/data/settings/config')).data;
    const r = await admin.req('PUT', '/api/data/settings/config', { ...(cur.data || cur), businessName: 'UMA', compliance: { reminderDays: [1] }, security: undefined });
    assert.ok(r.status < 300, JSON.stringify(r.data));
    const after = (await admin.get('/api/settings/platform')).data;
    assert.deepEqual(after.compliance.reminderDays, [90, 30, 0]);
    assert.equal(after.security.idleMinutes, 45);
  });
});
