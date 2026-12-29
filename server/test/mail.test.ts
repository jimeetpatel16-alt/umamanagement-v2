import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { makeMailer } from '../src/mail.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
function capture(status = 200) {
  const calls: { url: string; init: any }[] = [];
  globalThis.fetch = (async (url: any, init: any) => { calls.push({ url: String(url), init }); return new Response('{"id":"x"}', { status }); }) as any;
  return calls;
}

describe('email', () => {
  it('sends through Resend with the business name and sender', async () => {
    const calls = capture();
    const m = makeMailer({ resendKey: 're_test', from: 'office@uma.example', fromName: 'UMA Management' });
    assert.equal(m.provider, 'resend');
    assert.equal(await m.send({ to: 'driver@example.com', subject: 'Code', text: 'Your code is 123456' }), true);
    assert.equal(calls[0].url, 'https://api.resend.com/emails');
    assert.equal(calls[0].init.headers.authorization, 'Bearer re_test');
    assert.deepEqual(JSON.parse(calls[0].init.body), { from: 'UMA Management <office@uma.example>', to: ['driver@example.com'], subject: 'Code', text: 'Your code is 123456' });
  });

  it("uses Resend's test sender until a domain is set up", async () => {
    capture();
    const m = makeMailer({ resendKey: 're_test' });
    assert.equal(m.from, 'onboarding@resend.dev');
  });

  it('reports a refused email and skips bad addresses', async () => {
    const calls = capture(403);
    const m = makeMailer({ resendKey: 're_test', from: 'office@uma.example' });
    assert.equal(await m.send({ to: 'driver@example.com', subject: 's', text: 't' }), false);
    assert.equal(await m.send({ to: 'not-an-email', subject: 's', text: 't' }), false);
    assert.equal(calls.length, 1);
  });

  it('prefers Resend over SendGrid, and keeps mail locally with no key', async () => {
    assert.equal(makeMailer({ resendKey: 'r', sendgridKey: 's', from: 'a@b.co' }).provider, 'resend');
    const local = makeMailer({});
    assert.equal(local.enabled, false);
    await local.send({ to: 'a@b.co', subject: 's', text: 't' });
    assert.equal(local.sent.length, 1);
  });
});
