// Cloudflare Workers entry point. The same API as the Node server, with
// data in D1 (the live site's existing table), files in R2, the free Workers AI
// binding, and the daily compliance check on a Cron Trigger.
import type { AppEnv } from '../env.js';
import { handleApi } from '../api.js';
import { runMigrations } from '../migrations.js';
import { runDailyCompliance, localHour, localToday } from '../jobs.js';
import { makeMailer } from '../mail.js';
import { securityHeaders } from '../security-headers.js';
import { randomToken } from '../security/crypto.js';
import { usePasswordScheme } from '../security/crypto.js';
import { D1Store, type D1Database } from './d1-store.js';
import { R2BlobStore, type R2Bucket } from './r2-blobs.js';
import type { AiRunner } from '../ai.js';

type Bindings = {
  DB: D1Database;
  EVIDENCE: R2Bucket;
  ASSETS: { fetch(req: Request): Promise<Response> };
  AI?: AiRunner;
  RESEND_API_KEY?: string; SENDGRID_API_KEY?: string; MAIL_FROM?: string; MAIL_FROM_NAME?: string;
  APP_ENCRYPTION_KEY?: string; PUBLIC_URL?: string; GOOGLE_MAPS_API_KEY?: string; SESSION_DAYS?: string;
};
type Ctx = { waitUntil(p: Promise<unknown>): void };

usePasswordScheme('pbkdf2');

let cached: { env: AppEnv; store: D1Store } | null = null;
let setup: Promise<void> | null = null;

async function build(b: Bindings, origin?: string) {
  if (!cached) {
    const store = new D1Store(b.DB);
    const env: AppEnv = {
      store,
      blobs: new R2BlobStore(b.EVIDENCE),
      AI: b.AI,
      mail: mailer(b),
      clock: () => new Date(),
      config: {
        storageName: 'd1', sessionDays: Number(b.SESSION_DAYS) || 7,
        googleMapsKey: b.GOOGLE_MAPS_API_KEY || '',
        publicUrl: (b.PUBLIC_URL || '').replace(/\/+$/, ''),
        cronSecret: '', encryptionKey: b.APP_ENCRYPTION_KEY || '',
        webDir: '', isProduction: true, malwareScan: false,
      },
    };
    cached = { env, store };
  }
  const { env, store } = cached;
  if (!env.config.publicUrl && origin) env.config.publicUrl = origin;
  if (!setup) {
    setup = (async () => {
      // Authenticator keys are encrypted. Without an APP_ENCRYPTION_KEY secret,
      // use a random key kept in the database (set the secret for better protection).
      if (!env.config.encryptionKey) {
        await store.put('_meta', 'encryption-key', { key: randomToken(32) }, { ifNotExists: true });
        env.config.encryptionKey = (await store.get('_meta', 'encryption-key'))!.data.key;
      }
      const n = await store.importLegacyLogins();
      if (n) console.log(`Brought across ${n} existing logins`);
      await runMigrations(env);
    })().catch((e) => { setup = null; throw e; });
  }
  await setup;
  return env;
}

// Without a Resend key, emails can't be sent: note them in the Worker log
// (visible only to the Cloudflare account owner) so nothing is lost silently.
function mailer(b: Bindings) {
  const m = makeMailer({ resendKey: b.RESEND_API_KEY, sendgridKey: b.SENDGRID_API_KEY, from: b.MAIL_FROM, fromName: b.MAIL_FROM_NAME });
  if (m.enabled) return m;
  return { ...m, async send(x: Parameters<typeof m.send>[0]) { m.sent.length = 0; console.log('EMAIL NOT SENT (no RESEND_API_KEY):', JSON.stringify({ to: x.to, subject: x.subject, text: x.text })); return true; } };
}

function withHeaders(res: Response, env: AppEnv | null, isHtml: boolean) {
  const out = new Response(res.body, res);
  const h = env ? securityHeaders(env, isHtml) : {};
  for (const [k, v] of Object.entries(h)) out.headers.set(k, v);
  return out;
}

// The free plan has few Cron Triggers, so the daily work also starts from the
// first request after 7am Sydney time. runDailyCompliance locks itself per day.
let lastDaily = '';
function dailyIfDue(env: AppEnv, ctx: Ctx) {
  const today = localToday(env);
  if (lastDaily === today || localHour(env) < 7) return;
  lastDaily = today;
  ctx.waitUntil((async () => {
    await cached!.store.purgeExpired();
    await runDailyCompliance(env, 'cron');
  })().catch((e) => { lastDaily = ''; console.error('Daily job failed', e); }));
}

export default {
  async fetch(request: Request, b: Bindings, ctx?: Ctx): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return b.ASSETS.fetch(request);
    let env: AppEnv | null = null;
    try {
      env = await build(b, url.origin);
      if (ctx) dailyIfDue(env, ctx);
      const headers = new Headers(request.headers);
      headers.set('x-uma-client-ip', request.headers.get('cf-connecting-ip') || '');
      const req = new Request(request, { headers });
      return withHeaders(await handleApi(req, env), env, false);
    } catch (e) {
      console.error('Request failed', e);
      return withHeaders(new Response(JSON.stringify({ error: 'Server error. Please try again.' }), { status: 500, headers: { 'content-type': 'application/json' } }), env, false);
    }
  },

  // Runs every hour; the compliance check itself only runs once a day, from 7am Sydney time.
  async scheduled(_event: unknown, b: Bindings, ctx: Ctx) {
    ctx.waitUntil((async () => {
      const env = await build(b);
      await cached!.store.purgeExpired();
      if (localHour(env) >= 7) await runDailyCompliance(env, 'cron');
    })().catch((e) => console.error('Scheduled job failed', e)));
  },
};
