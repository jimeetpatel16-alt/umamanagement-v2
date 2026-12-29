// Writes web/_headers so Cloudflare sends the same security headers with the
// website files as the API does. Run: npx tsx scripts/write-headers.ts
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { securityHeaders } from '../src/security-headers.js';
const h = securityHeaders({ config: { isProduction: true } } as any, true);
// Always check for the newest app files (cheap: unchanged files return 304),
// so phones pick up updates straight after a deploy.
const noCache = ['/', '/index.html', '/app.js', '/styles.css', '/home.css', '/excel.js', '/boot.js'].flatMap((p) => [p, '  Cache-Control: no-cache']);
const lines = ['/*', ...Object.entries(h).map(([k, v]) => `  ${k}: ${v}`), ...noCache, '/vendor/*', '  Cache-Control: public, max-age=604800', '/site/*', '  Cache-Control: public, max-age=604800', '/fonts/*', '  Cache-Control: public, max-age=604800', '/brand/*', '  Cache-Control: public, max-age=86400', ''];
writeFileSync(join(import.meta.dirname, '..', '..', 'web', '_headers'), lines.join('\n'));
console.log('web/_headers written');
