// Starts a throw-away server for a test file (local store; DynamoDB when asked).
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { MemoryStore } from '../src/store/memory.js';
import { DynamoStore } from '../src/store/dynamo.js';
import { FsBlobStore } from '../src/blobs/fs.js';
import { makeMailer } from '../src/mail.js';
import { startServer } from '../src/index.js';
import type { AppEnv } from '../src/env.js';
import { testClock } from './clock.js';
import { startDynalite } from './helpers.js';
import { Client, completeSetup, finishSignIn, login, useMailbox } from './client.js';

export const ADMIN_PW = 'Str0ng!Passphrase#2026';

export async function startTestServer(opts: { dynamo?: boolean; extra?: Partial<AppEnv> } = {}) {
  const blobs = new FsBlobStore(mkdtempSync(join(tmpdir(), 'uma-')));
  let dyn: Awaited<ReturnType<typeof startDynalite>> | null = null;
  let store: AppEnv['store'];
  if (opts.dynamo) { dyn = await startDynalite(); store = new DynamoStore(dyn.table, blobs, dyn.client); } else store = new MemoryStore();
  const env: AppEnv = {
    store, blobs, mail: makeMailer(), clock: testClock,
    config: { storageName: 'test', sessionDays: 7, googleMapsKey: '', publicUrl: 'http://localhost', cronSecret: 'cron-secret', encryptionKey: 'ab'.repeat(32), webDir: join(import.meta.dirname, '..', '..', 'web'), isProduction: false },
    ...opts.extra,
  };
  useMailbox(() => env.mail.sent);
  const server: Server = await startServer(env, 0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    env, base, blobs,
    async close() { await new Promise<void>((r) => server.close(() => r())); await dyn?.close(); },
    /** Creates the first Main Admin (with the emailed code) and returns a signed-in client. */
    async firstAdmin() {
      const c = new Client(base);
      const r = await c.post('/api/auth/signup', { name: 'Jimeet Patel', mobile: '0400000001', email: 'owner@example.com', password: ADMIN_PW });
      const done = await finishSignIn(c, r, '0400000001', { newPassword: ADMIN_PW });
      if (!done.data.user) throw new Error('first admin failed ' + JSON.stringify(done.data));
      return c;
    },
    /** Admin creates an elevated login, the person opens the invite link, sets a password and enters the emailed code. */
    async inviteAndJoin(admin: Client, profile: Record<string, unknown>, password = 'An0ther!Secure#Pass') {
      const created = await admin.post('/api/data/staff', profile);
      if (created.status !== 201) throw new Error('create login failed ' + JSON.stringify(created.data));
      const inv = await admin.post(`/api/users/${created.data.id}/invite`);
      const token = decodeURIComponent(String(inv.data.link).split('#setup=')[1]);
      const c = new Client(base);
      const info = await c.post('/api/auth/setup', { ticket: token });
      const r = await completeSetup(c, token, info.data.needs, String(profile.username || profile.mobile), password);
      if (!r.data.user) throw new Error('invite join failed ' + JSON.stringify(r.data));
      return { id: created.data.id as string, client: c };
    },
    login: (identifier: string, secret: string) => login(base, identifier, secret),
  };
}
