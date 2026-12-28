// Password hashing, tokens and encryption at rest.
import { createCipheriv, createDecipheriv, createHash, pbkdf2 as pbkdf2cb, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;
const pbkdf2 = promisify(pbkdf2cb);

// scrypt (memory-hard) for passwords. Format: scrypt$N$r$p$saltB64$hashB64
const N = 1 << 15, R = 8, P = 1, KEYLEN = 32;
// Cloudflare Workers allow only a few milliseconds of CPU per request, too
// little for scrypt, so there passwords use PBKDF2-SHA256 (100k rounds, the
// most the Workers runtime allows). Format: pbkdf2$rounds$saltB64$hashB64
let scheme: 'scrypt' | 'pbkdf2' = 'scrypt';
export function usePasswordScheme(s: 'scrypt' | 'pbkdf2') { scheme = s; }
const PBKDF2_ROUNDS = 100_000;
export async function hashPassword(password: string) {
  if (scheme === 'pbkdf2') {
    const salt = randomBytes(16);
    const hash = await pbkdf2(password.normalize('NFKC'), salt, PBKDF2_ROUNDS, KEYLEN, 'sha256');
    return `pbkdf2$${PBKDF2_ROUNDS}$${salt.toString('base64')}$${hash.toString('base64')}`;
  }
  const salt = randomBytes(16);
  const hash = await scrypt(password.normalize('NFKC'), salt, KEYLEN, { N, r: R, p: P, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${hash.toString('base64')}`;
}
export async function verifyPassword(password: string, stored: string | undefined | null) {
  if (!stored) { await dummyWork(); return false; }
  if (stored.startsWith('pbkdf2$')) {
    const [, rounds, saltB64, hashB64] = stored.split('$');
    const expected = Buffer.from(hashB64, 'base64');
    const actual = await pbkdf2(password.normalize('NFKC'), Buffer.from(saltB64, 'base64'), Math.min(Number(rounds), PBKDF2_ROUNDS), expected.length, 'sha256');
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }
  const [algo, n, r, p, saltB64, hashB64] = stored.split('$');
  if (algo !== 'scrypt') return false;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = await scrypt(password.normalize('NFKC'), Buffer.from(saltB64, 'base64'), expected.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
// Spend about the same time when there is no account, so attackers can't tell.
async function dummyWork() { if (scheme === 'pbkdf2') { await pbkdf2('x', Buffer.alloc(16), PBKDF2_ROUNDS, KEYLEN, 'sha256'); return; } await scrypt('x', Buffer.alloc(16), KEYLEN, { N, r: R, p: P, maxmem: 64 * 1024 * 1024 }); }

// The original 4-digit PINs (PBKDF2-SHA256, 100k rounds) — kept for driver/labour logins.
export async function hashPin(pin: string) {
  const salt = randomBytes(16);
  const hash = await pbkdf2(pin, salt, 100000, 32, 'sha256');
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}
export async function verifyPin(pin: string, saltHex: string, expectedHex: string) {
  if (!saltHex || !expectedHex) return false;
  const actual = await pbkdf2(pin, Buffer.from(saltHex, 'hex'), 100000, 32, 'sha256');
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
export const randomDigits = (n = 6) => { let s = ''; while (s.length < n) s += String(randomBytes(1)[0] % 10); return s; };
export function safeEqual(a: string, b: string) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

// AES-256-GCM for secrets kept in the database (authenticator keys).
// APP_ENCRYPTION_KEY: 64 hex characters (32 bytes) from AWS Secrets Manager.
function keyFrom(secret: string) {
  if (/^[0-9a-fA-F]{64}$/.test(secret)) return Buffer.from(secret, 'hex');
  return createHash('sha256').update(secret || 'uma-dev-only-key').digest();
}
export function encrypt(plain: string, secret: string) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', keyFrom(secret), iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `v1.${iv.toString('base64url')}.${c.getAuthTag().toString('base64url')}.${enc.toString('base64url')}`;
}
export function decrypt(token: string, secret: string) {
  const [v, iv, tag, data] = String(token).split('.');
  if (v !== 'v1') throw new Error('Unknown encrypted format');
  const d = createDecipheriv('aes-256-gcm', keyFrom(secret), Buffer.from(iv, 'base64url'));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(data, 'base64url')), d.final()]).toString('utf8');
}
