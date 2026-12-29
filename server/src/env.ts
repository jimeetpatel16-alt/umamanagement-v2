// Everything the API needs, built once at start-up from environment variables.
//
// Production (AWS App Runner):      STORAGE=dynamo DYNAMO_TABLE=... S3_BUCKET=...
// Local development / tests:        STORAGE=memory (default) DATA_DIR=./.data
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Store } from './store/types.js';
import { MemoryStore } from './store/memory.js';
import { DynamoStore } from './store/dynamo.js';
import { BlobStore } from './blobs/types.js';
import { FsBlobStore } from './blobs/fs.js';
import { S3BlobStore } from './blobs/s3.js';
import { cloudflareAi, AiRunner } from './ai.js';
import { Mailer, makeMailer } from './mail.js';
import { snsSms } from './sms.js';

export type Config = {
  storageName: string;
  sessionDays: number;
  googleMapsKey: string;
  publicUrl: string;
  cronSecret: string;
  encryptionKey: string;
  webDir: string;
  isProduction: boolean;
  /** S3 uploads are checked by GuardDuty Malware Protection (set by the CloudFormation template). */
  malwareScan: boolean;
};

export type AppEnv = {
  store: Store;
  blobs: BlobStore;
  AI?: AiRunner;
  mail: Mailer;
  /** Optional SMS sender (Amazon SNS); undefined when SMS is switched off. */
  sms?: (to: string, text: string) => Promise<boolean>;
  config: Config;
  /** Current time; tests move it forward to check expiry reminders. */
  clock: () => Date;
};

export function envFromProcess(e: NodeJS.ProcessEnv = process.env): AppEnv {
  const storage = (e.STORAGE || 'memory').toLowerCase();
  const dataDir = resolve(e.DATA_DIR || '.data');
  let blobs: BlobStore;
  let store: Store;
  if (storage === 'dynamo') {
    if (!e.DYNAMO_TABLE || !e.S3_BUCKET) throw new Error('STORAGE=dynamo needs DYNAMO_TABLE and S3_BUCKET.');
    blobs = new S3BlobStore(e.S3_BUCKET, e.AWS_REGION);
    store = new DynamoStore(e.DYNAMO_TABLE, blobs);
  } else {
    blobs = new FsBlobStore(join(dataDir, 'files'));
    store = new MemoryStore(e.DATA_FILE === 'none' ? undefined : join(dataDir, 'db.json'));
  }
  return {
    store, blobs,
    AI: cloudflareAi(e.CF_ACCOUNT_ID, e.CF_AI_TOKEN),
    mail: makeMailer({ resendKey: e.RESEND_API_KEY, sendgridKey: e.SENDGRID_API_KEY, from: e.MAIL_FROM, fromName: e.MAIL_FROM_NAME, dataDir }),
    sms: e.SMS_ENABLED === '1' ? snsSms(e.AWS_REGION, e.SMS_SENDER_ID || 'BigBoxGroup') : undefined,
    clock: () => new Date(),
    config: {
      storageName: storage === 'dynamo' ? 'dynamodb' : 'memory',
      sessionDays: Number(e.SESSION_DAYS) || 7,
      googleMapsKey: e.GOOGLE_MAPS_API_KEY || '',
      publicUrl: (e.PUBLIC_URL || '').replace(/\/+$/, ''),
      cronSecret: e.CRON_SECRET || '',
      encryptionKey: e.APP_ENCRYPTION_KEY || '',
      webDir: e.WEB_DIR ? resolve(e.WEB_DIR) : findWebDir(),
      isProduction: e.NODE_ENV === 'production',
      malwareScan: e.MALWARE_SCAN === '1',
    },
  };
}

// The website files live in <repo>/web. Look upwards from this file so it works
// both from source (server/src) and from the build (server/dist/src).
function findWebDir() {
  let dir = import.meta.dirname;
  for (let i = 0; i < 5; i++) {
    if (existsSync(join(dir, 'web', 'index.html'))) return join(dir, 'web');
    dir = dirname(dir);
  }
  return resolve('web');
}
