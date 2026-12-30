// Security headers sent with every response.
import type { AppEnv } from './env.js';

// Outside services the website talks to from the browser (free map/address
// lookups for the route planner). Everything else must come from this site.
const CONNECT = [
  'https://photon.komoot.io', 'https://nominatim.openstreetmap.org', 'https://router.project-osrm.org',
  'https://overpass-api.de', 'https://maps.six.nsw.gov.au', 'https://tiles.openfreemap.org',
];
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data: blob: https://tile.openstreetmap.org https://*.tile.openstreetmap.org https://tiles.openfreemap.org",
  `connect-src 'self' ${CONNECT.join(' ')}`,
  "worker-src 'self' blob:",
  "frame-src 'self' blob: https://www.google.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export function securityHeaders(env: AppEnv, isHtml: boolean): Record<string, string> {
  const h: Record<string, string> = {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'x-frame-options': 'DENY',
    'cross-origin-opener-policy': 'same-origin',
    'permissions-policy': 'geolocation=(self), camera=(self), screen-wake-lock=(self), microphone=(), payment=(), usb=()',
  };
  if (env.config.isProduction) h['strict-transport-security'] = 'max-age=31536000; includeSubDomains';
  if (isHtml) h['content-security-policy'] = CSP;
  return h;
}
