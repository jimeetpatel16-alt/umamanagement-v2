import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { totpCode, verifyTotp, currentStep, base32Encode } from '../src/security/totp.js';
import { passwordProblem } from '../src/security/policy.js';
import { encrypt, decrypt, hashPassword, verifyPassword } from '../src/security/crypto.js';
import { Client, authenticator, lastCode, login, nextCode, useAuthenticatorApp } from './client.js';
import { advance, testNow } from './clock.js';
import { ADMIN_PW, startTestServer } from './server.js';

describe('security building blocks', () => {
  it('TOTP matches the RFC 6238 test vector', () => {
    const secret = base32Encode(Buffer.from('12345678901234567890'));
    assert.equal(totpCode(secret, 1), '287082');          // T = 59 s
    assert.equal(totpCode(secret, 37037036), '081804');   // T = 1111111109 s
    const s = currentStep();
    assert.equal(verifyTotp(secret, totpCode(secret, s)), s);
    assert.equal(verifyTotp(secret, totpCode(secret, s), s), null, 'a used code is refused');
    assert.equal(verifyTotp(secret, totpCode(secret, s - 5)), null, 'old codes are refused');
  });
  it('password rules', () => {
    assert.ok(passwordProblem('short1A!'));
    assert.ok(passwordProblem('alllowercaseletters'));
    assert.ok(passwordProblem('Password123'));
    assert.ok(passwordProblem('Jimeet!Patel2026', ['Jimeet Patel', 'Jimeet', 'Patel']));
    assert.equal(passwordProblem('Correct-Horse-7-Battery'), '');
  });
  it('hashing and encryption', async () => {
    const h = await hashPassword('Correct-Horse-7-Battery');
    assert.ok(h.startsWith('scrypt$'));
    assert.equal(await verifyPassword('Correct-Horse-7-Battery', h), true);
    assert.equal(await verifyPassword('wrong', h), false);
    const enc = encrypt('JBSWY3DPEHPK3PXP', 'ab'.repeat(32));
    assert.notEqual(enc, 'JBSWY3DPEHPK3PXP');
    assert.equal(decrypt(enc, 'ab'.repeat(32)), 'JBSWY3DPEHPK3PXP');
    assert.throws(() => decrypt(enc, 'cd'.repeat(32)));
  });
});

describe('sign-in and sessions', () => {
  let t: Awaited<ReturnType<typeof startTestServer>>;
  let admin: Client;
  before(async () => { t = await startTestServer(); admin = await t.firstAdmin(); });
  after(() => t.close());

  it('sign-in needs the code emailed to the account; wrong, old and expired codes fail', async () => {
    const c = new Client(t.base);
    const r = await c.post('/api/auth/login', { identifier: 'owner@example.com', secret: ADMIN_PW });
    assert.equal(r.data.mfa, true);
    assert.equal(r.data.via, 'email');
    assert.equal(r.data.email, 'o****@example.com', 'the address is only partly shown');
    assert.equal(r.data.user, undefined, 'no session before the code');
    assert.equal((await c.get('/api/auth/me')).status, 401);
    const mail = t.env.mail.sent.at(-1)!;
    assert.equal(mail.to, 'owner@example.com');
    assert.match(mail.subject, /^\d{6} is your sign-in code for The Big Box Group$/);
    assert.equal((await c.post('/api/auth/mfa', { ticket: r.data.ticket, code: '000000' })).status, 401);
    const code = lastCode('owner@example.com');
    const ok = await c.post('/api/auth/mfa', { ticket: r.data.ticket, code });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.user.mfaMethod, 'email');
    // An old code doesn't work on a new sign-in.
    const c2 = new Client(t.base);
    const r2 = await c2.post('/api/auth/login', { identifier: '0400000001', secret: ADMIN_PW });
    assert.equal((await c2.post('/api/auth/mfa', { ticket: r2.data.ticket, code })).status, 401);
    // Codes expire after 10 minutes, and a new one can be asked for.
    advance(11 * 60_000);
    const late = await c2.post('/api/auth/mfa', { ticket: r2.data.ticket, code: lastCode() });
    assert.match(late.data.error, /expired/);
    assert.equal((await c2.post('/api/auth/mfa/resend', { ticket: r2.data.ticket })).status, 200);
    assert.equal((await c2.post('/api/auth/mfa/resend', { ticket: r2.data.ticket })).status, 429, 'not again straight away');
    assert.equal((await c2.post('/api/auth/mfa', { ticket: r2.data.ticket, code: lastCode() })).status, 200);
  });

  it('five wrong codes end the sign-in', async () => {
    const c = new Client(t.base);
    const r = await c.post('/api/auth/login', { identifier: '0400000001', secret: ADMIN_PW });
    let last: any;
    for (let i = 0; i < 5; i++) last = await c.post('/api/auth/mfa', { ticket: r.data.ticket, code: '111111' });
    assert.equal(last.data.restart, true);
    assert.equal((await c.post('/api/auth/mfa', { ticket: r.data.ticket, code: lastCode() })).status, 401);
  });

  it('a one-time recovery code works once', async () => {
    const c = new Client(t.base);
    const regen = await admin.post('/api/auth/recovery-codes', { password: ADMIN_PW });
    const code = regen.data.recoveryCodes[0];
    const r = await c.post('/api/auth/login', { identifier: '0400000001', secret: ADMIN_PW });
    assert.equal((await c.post('/api/auth/mfa', { ticket: r.data.ticket, code })).status, 200);
    const c2 = new Client(t.base);
    const r2 = await c2.post('/api/auth/login', { identifier: '0400000001', secret: ADMIN_PW });
    assert.equal((await c2.post('/api/auth/mfa', { ticket: r2.data.ticket, code })).status, 401);
  });

  it('anyone can switch to an authenticator app and back', async () => {
    const codes = await useAuthenticatorApp(admin, '0400000001', ADMIN_PW);
    assert.equal(codes.length, 10);
    const c = new Client(t.base);
    const r = await c.post('/api/auth/login', { identifier: '0400000001', secret: ADMIN_PW });
    assert.equal(r.data.via, 'totp');
    const sentBefore = t.env.mail.sent.length;
    assert.equal((await c.post('/api/auth/mfa', { ticket: r.data.ticket, code: nextCode(authenticator.get('0400000001')!) })).status, 200);
    assert.equal(t.env.mail.sent.length, sentBefore, 'no email when using the app');
    assert.equal((await admin.post('/api/auth/totp/off', { password: 'wrong' })).status, 401);
    assert.equal((await admin.post('/api/auth/totp/off', { password: ADMIN_PW })).status, 200);
    const back = await new Client(t.base).post('/api/auth/login', { identifier: '0400000001', secret: ADMIN_PW });
    assert.equal(back.data.via, 'email');
  });

  it('admin sessions end after 30 minutes of inactivity; driver sessions stay', async () => {
    const a = await t.login('0400000001', ADMIN_PW);
    const d1 = (await a.post('/api/data/drivers', { name: 'Ramesh', active: true })).data.id;
    await a.post('/api/data/staff', { name: 'Ramesh', mobile: '0400000003', pin: '3333', role: 'driver', driverId: d1, active: true });
    const driver = await t.login('0400000003', '3333');
    advance(20 * 60_000);
    assert.equal((await a.get('/api/auth/me')).status, 200, 'still active after 20 min');
    advance(31 * 60_000);
    assert.equal((await a.get('/api/auth/me')).status, 401, 'signed out after 31 idle minutes');
    assert.equal((await driver.get('/api/auth/me')).status, 200, 'driver stays signed in');
    // Background checks don't keep an admin signed in.
    const b = await t.login('0400000001', ADMIN_PW);
    advance(20 * 60_000);
    await b.req('GET', '/api/auth/me', undefined, { 'x-uma-background': '1' });
    advance(15 * 60_000);
    assert.equal((await b.get('/api/auth/me')).status, 401);
    admin = await t.login('0400000001', ADMIN_PW);
  });

  it('blocks requests from other websites', async () => {
    const res = await fetch(t.base + '/api/data/drivers', { method: 'POST', headers: { 'content-type': 'application/json', cookie: admin.cookie }, body: '{"name":"x"}' });
    assert.equal(res.status, 403);
    const res2 = await admin.req('POST', '/api/data/drivers', { name: 'x' }, { origin: 'https://evil.example' });
    assert.equal(res2.status, 403);
  });

  it('forgotten password: emailed code resets it and signs out other devices', async () => {
    const other = await t.login('0400000001', ADMIN_PW);
    const before = t.env.mail.sent.length;
    const r = await new Client(t.base).post('/api/auth/reset/request', { identifier: 'owner@example.com' });
    assert.equal(r.status, 200);
    const mail = t.env.mail.sent[before];
    assert.equal(mail.to, 'owner@example.com');
    const code = mail.text.match(/code is (\d{6})/)![1];
    assert.equal((await new Client(t.base).post('/api/auth/reset/confirm', { identifier: 'owner@example.com', code: '000000', password: 'N3w!Passphrase#99' })).status, 401);
    assert.equal((await new Client(t.base).post('/api/auth/reset/confirm', { identifier: 'owner@example.com', code, password: 'weak' })).status, 400);
    assert.equal((await new Client(t.base).post('/api/auth/reset/confirm', { identifier: 'owner@example.com', code, password: 'N3w!Passphrase#99' })).status, 200);
    assert.equal((await other.get('/api/auth/me')).status, 401);
    assert.equal((await new Client(t.base).post('/api/auth/login', { identifier: 'owner@example.com', secret: ADMIN_PW })).status, 401);
    admin = await t.login('0400000001', 'N3w!Passphrase#99');
    // Unknown accounts get the same reply (no way to discover who has an account).
    const unknown = await new Client(t.base).post('/api/auth/reset/request', { identifier: 'nobody@example.com' });
    assert.equal(unknown.status, 200);
    const others = t.env.mail.sent.slice(before).filter((m) => !/sign-in code/.test(m.subject));
    assert.equal(others.length, 2, 'the reset code, then a "your password was reset" alert, nothing for the unknown account');
    assert.match(others[1].subject, /password was reset/i);
  });

  it('invited logins choose a password then enter the emailed code; existing PIN admins are moved over', async () => {
    const sub = await t.inviteAndJoin(admin, { name: 'Bob Sub', username: 'bob.brownbox', email: 'bob@example.com', mobile: '0400000021', role: 'subadmin', companyIds: [] });
    const me = await sub.client.get('/api/auth/me');
    assert.equal(me.data.user.role, 'subadmin');
    assert.equal(me.data.user.mfaMethod, 'email');
    // A manager created with an old-style PIN must set a password after the PIN, then give an email.
    await admin.post('/api/data/staff', { name: 'Meera', mobile: '0400000004', pin: '4444', role: 'manager', active: true });
    const c = new Client(t.base);
    const r = await c.post('/api/auth/login', { identifier: '0400000004', secret: '4444' });
    assert.equal(r.data.setup, true);
    assert.deepEqual(r.data.needs, ['password']);
    const p = await c.post('/api/auth/setup/password', { ticket: r.data.ticket, password: 'Tulip!Strong#Pass77' });
    assert.equal(p.data.needEmail, true, 'no email on the login yet');
    assert.equal((await c.get('/api/auth/me')).status, 401);
    assert.match((await c.post('/api/auth/mfa/email', { ticket: p.data.ticket, email: 'bob@example.com' })).data.error, /already used/);
    const e = await c.post('/api/auth/mfa/email', { ticket: p.data.ticket, email: 'Meera@Example.com' });
    assert.equal(e.data.via, 'email');
    const done = await c.post('/api/auth/mfa', { ticket: p.data.ticket, code: lastCode('meera@example.com') });
    assert.equal(done.status, 200);
    assert.equal(done.data.user.email, 'meera@example.com', 'the confirmed email is saved');
    // The old PIN stops working, and the email now signs her in.
    assert.equal((await new Client(t.base).post('/api/auth/login', { identifier: '0400000004', secret: '4444' })).status, 401);
    assert.equal((await new Client(t.base).post('/api/auth/login', { identifier: 'meera@example.com', secret: 'Tulip!Strong#Pass77' })).data.via, 'email');
  });

  it('drivers get an emailed code after their PIN too', async () => {
    const d = (await admin.post('/api/data/drivers', { name: 'Kiran', active: true })).data.id;
    await admin.post('/api/data/staff', { name: 'Kiran', mobile: '0400000031', email: 'kiran@example.com', pin: '5151', role: 'driver', driverId: d, active: true });
    const c = new Client(t.base);
    const r = await c.post('/api/auth/login', { identifier: '0400000031', secret: '5151' });
    assert.equal(r.data.via, 'email');
    assert.equal((await c.get('/api/auth/me')).status, 401, 'the PIN alone is not enough');
    assert.equal((await c.post('/api/auth/mfa', { ticket: r.data.ticket, code: lastCode('kiran@example.com') })).status, 200);
  });

  it('usernames are unique and only Main Admins with user access manage logins', async () => {
    const dup = await admin.post('/api/data/staff', { name: 'X', username: 'bob.brownbox', role: 'staff' });
    assert.equal(dup.status, 400);
    const limited = await t.inviteAndJoin(admin, { name: 'Ann Admin', username: 'ann', role: 'admin', adminPermissions: ['settings.manage'] });
    assert.equal((await limited.client.post('/api/data/staff', { name: 'Y', username: 'yy', role: 'subadmin' })).status, 403);
    assert.equal((await limited.client.post('/api/users/' + limited.id + '/reset-2fa')).status, 403);
    // The last Main Admin who manages users can't remove that from themselves.
    const meId = (await admin.get('/api/auth/me')).data.user.id;
    assert.equal((await admin.patch('/api/data/staff/' + meId, { adminPermissions: ['settings.manage'] })).status, 409);
  });

  it('records sign-ins, failures and changes in the activity log', async () => {
    await new Client(t.base).post('/api/auth/login', { identifier: '0400000001', secret: 'Wrong!Password1' });
    const log = await admin.get('/api/activity');
    const actions = log.data.entries.map((e: any) => e.action);
    for (const a of ['login', 'login_failed', 'mfa_failed', 'create', 'mfa_enabled', 'email_added', 'password_reset', 'invite_sent']) assert.ok(actions.includes(a), `has ${a}`);
    assert.ok(log.data.entries.every((e: any) => !JSON.stringify(e).match(/scrypt\$|pinHash|totpEnc/)), 'no secrets in the log');
  });
});
