import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from './client.js';
import { startTestServer } from './server.js';

// "Access changed" alerts go out only when someone's access really changes.
describe('access changed alerts', () => {
  let t: Awaited<ReturnType<typeof startTestServer>>;
  let owner: Client, donika: { id: string; client: Client }, bob: { id: string; client: Client };
  let ownerId = '', co = '';
  const alerts = async (c: Client) => (await c.get('/api/notifications')).data.notifications.filter((n: any) => /^Access changed/.test(n.title));
  before(async () => {
    t = await startTestServer();
    owner = await t.firstAdmin();
    ownerId = (await owner.get('/api/auth/me')).data.user.id;
    co = (await owner.post('/api/data/companies', { name: 'EWE', type: 'delivery', active: true })).data.id;
    donika = await t.inviteAndJoin(owner, { name: 'Donika Admin', username: 'donika', email: 'donika@example.com', role: 'admin', active: true });
    bob = await t.inviteAndJoin(owner, { name: 'Bob Admin', username: 'bob', email: 'bob@example.com', role: 'subadmin', companyIds: [co], permissions: ['drivers.view', 'records.view'], active: true });
  });
  after(async () => { await t.close(); });

  it('saving your own details with the same access sends nothing', async () => {
    const me = (await owner.get(`/api/data/staff/${ownerId}`)).data;
    const perms = [...(me.adminPermissions || (await owner.get('/api/auth/me')).data.user.permissions)].reverse();
    const r = await owner.patch(`/api/data/staff/${ownerId}`, { name: 'Jimeet Patel', email: 'owner@example.com', role: 'admin', adminPermissions: perms });
    assert.equal(r.status, 200);
    assert.equal((await alerts(donika.client)).length, 0, 'no alert for the same access in another order');
  });

  it('editing someone without touching their access sends nothing', async () => {
    await owner.patch(`/api/data/staff/${bob.id}`, { name: 'Bob Admin', mobile: '0400999888', role: 'subadmin', companyIds: [co], permissions: ['records.view', 'drivers.view'] });
    assert.equal((await alerts(donika.client)).length, 0);
  });

  it('a real change says what changed', async () => {
    await owner.patch(`/api/data/staff/${bob.id}`, { role: 'subadmin', companyIds: [co], permissions: ['drivers.view'] });
    const a = await alerts(donika.client);
    assert.equal(a.length, 1);
    assert.match(a[0].body, /Jimeet Patel changed Bob Admin's access: permissions removed: /);
    const mail = t.env.mail.sent.filter((m) => m.to === 'donika@example.com' && /^Access changed/.test(m.subject));
    assert.ok(mail.length <= 1);
  });

  it('changing your own permissions says "their own"', async () => {
    const me = (await owner.get('/api/auth/me')).data.user;
    await owner.patch(`/api/data/staff/${ownerId}`, { role: 'admin', adminPermissions: me.permissions.filter((p: string) => p !== 'finance.view') });
    const a = await alerts(donika.client);
    assert.equal(a.length, 2);
    assert.match(a[0].body + a[1].body, /Jimeet Patel changed their own access: admin permissions removed: /);
  });
});
