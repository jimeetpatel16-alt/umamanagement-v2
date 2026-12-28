// Writes web/_headers so Cloudflare sends the same security headers with the
// website files as the API does. Run: npx tsx scripts/write-headers.ts
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { securityHeaders } from '../src/security-headers.js';
const h = securityHeaders({ config: { isProduction: true } } as any, true);
const lines = ['/*', ...Object.entries(h).map(([k, v]) => `  ${k}: ${v}`), '', '/vendor/*', '  cache-control: public, max-age=86400', ''];
writeFileSync(join(import.meta.dirname, '..', '..', 'web', '_headers'), lines.join('\n'));
console.log('web/_headers written');
