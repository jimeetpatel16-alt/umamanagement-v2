// UMA Management web server for AWS App Runner (or any Node.js 22 host).
// Serves the website from <repo>/web and the API under /api/.
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { brotliCompressSync, gzipSync, constants as zc } from 'node:zlib';
import { envFromProcess, AppEnv } from './env.js';
import { handleApi } from './api.js';
import { securityHeaders } from './security-headers.js';

const MAX_BODY = 16 * 1024 * 1024; // photos and documents are sent as JSON/base64 or raw uploads

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
  '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8', '.gz': 'application/gzip', '.webmanifest': 'application/manifest+json',
};
const COMPRESSIBLE = /^(text\/|application\/(json|javascript|manifest\+json|wasm)|image\/svg)/;

type Cached = { etag: string; type: string; raw: Buffer; br?: Buffer; gz?: Buffer };
const fileCache = new Map<string, Cached>();

function clientIp(req: IncomingMessage) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket.remoteAddress || '';
}

function pickEncoding(req: IncomingMessage) {
  const ae = String(req.headers['accept-encoding'] || '');
  return /\bbr\b/.test(ae) ? 'br' : /\bgzip\b/.test(ae) ? 'gzip' : '';
}

function compress(buf: Buffer, enc: string) {
  return enc === 'br' ? brotliCompressSync(buf, { params: { [zc.BROTLI_PARAM_QUALITY]: 5 } }) : gzipSync(buf, { level: 6 });
}

async function serveStatic(env: AppEnv, req: IncomingMessage, res: ServerResponse, pathname: string) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const root = env.config.webDir;
  const full = normalize(join(root, rel));
  // Never serve anything outside web/, dotfiles, or old local backups.
  if (!full.startsWith(root + sep) || /(^|[\\/])\.|\.before-|_headers$/.test(rel)) return notFound(res);
  let s;
  try { s = await stat(full); } catch { return notFound(res); }
  if (!s.isFile()) return notFound(res);
  const etag = `"${s.size.toString(36)}-${Math.floor(s.mtimeMs).toString(36)}"`;
  let c = fileCache.get(full);
  if (!c || c.etag !== etag) {
    c = { etag, type: TYPES[extname(full).toLowerCase()] || 'application/octet-stream', raw: await readFile(full) };
    fileCache.set(full, c);
  }
  const headers: Record<string, string> = {
    'content-type': c.type, etag,
    // Website files: always check for the newest version (cheap 304s). Libraries: cache a week.
    'cache-control': rel.startsWith('/vendor/') ? 'public, max-age=604800' : 'no-cache',
    vary: 'accept-encoding',
    ...securityHeaders(env, c.type.startsWith('text/html')),
  };
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
  let body = c.raw;
  const enc = COMPRESSIBLE.test(c.type) && c.raw.length > 1024 ? pickEncoding(req) : '';
  if (enc === 'br') body = c.br ||= compress(c.raw, 'br');
  else if (enc === 'gzip') body = c.gz ||= compress(c.raw, 'gzip');
  if (enc) headers['content-encoding'] = enc;
  headers['content-length'] = String(body.length);
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

function notFound(res: ServerResponse) {
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' });
  res.end('Not found');
}

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function serveApi(env: AppEnv, req: IncomingMessage, res: ServerResponse, url: URL) {
  const method = (req.method || 'GET').toUpperCase();
  let body: Buffer | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    const b = await readBody(req);
    if (!b) { res.writeHead(413, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'That upload is too large (16 MB max).' })); }
    body = b;
  }
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined || k === 'x-uma-client-ip') continue;
    headers.set(k, Array.isArray(v) ? v.join(', ') : v);
  }
  headers.set('x-uma-client-ip', clientIp(req));
  const request = new Request(url, { method, headers, body: body && body.length ? new Uint8Array(body) : undefined });
  const response = await handleApi(request, env);
  const out: Record<string, string | string[]> = {};
  response.headers.forEach((v, k) => { if (k !== 'set-cookie') out[k] = v; });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) out['set-cookie'] = cookies;
  Object.assign(out, securityHeaders(env, false));
  let payload = Buffer.from(await response.arrayBuffer());
  const type = response.headers.get('content-type') || '';
  const enc = COMPRESSIBLE.test(type) && payload.length > 2048 && !response.headers.get('content-encoding') ? pickEncoding(req) : '';
  if (enc) { payload = compress(payload, enc); out['content-encoding'] = enc; out.vary = 'accept-encoding'; }
  out['content-length'] = String(payload.length);
  res.writeHead(response.status, out);
  res.end(payload);
}

export function startServer(env: AppEnv, port: number) {
  const server = createServer(async (req, res) => {
    try {
      const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
      const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0];
      const url = new URL(req.url || '/', `${proto}://${host}`);
      if (url.pathname.startsWith('/api/')) return await serveApi(env, req, res, url);
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
      return await serveStatic(env, req, res, url.pathname);
    } catch (e) {
      console.error('Request failed', e);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Server error. Please try again.' }));
    }
  });
  server.keepAliveTimeout = 65_000; // longer than App Runner's load balancer idle timeout
  server.headersTimeout = 70_000;
  server.requestTimeout = 120_000;
  return new Promise<typeof server>((r) => server.listen(port, () => r(server)));
}
