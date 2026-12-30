// UMA Management API - runs on AWS (Node.js on Amazon ECS, DynamoDB, S3).
// Ported from the original Cloudflare Worker. Sign-in lives in auth.ts and the
// permission rules in access.ts; every rule is enforced here on the server.
import type { AppEnv } from './env.js';
import { webcrypto as crypto } from 'node:crypto';
import {
  Account, BANK_SETTINGS, STAFF_SETTINGS_KEYS, SUBADMIN_COMPANY_FIELDS, Scope, can, companyRefInScope, driverCompanyIds, isElevated,
  recordInScope, safeAccount, staffCanRead, staffCanWrite, staffPages, subadminScope, subadminView, subadminVisible, ELEVATED_ROLES, ALL_ROLES, ADMIN_PERMISSIONS, SUBADMIN_PERMISSIONS,
} from './access.js';
import {
  authRoutes, currentAccount, deleteLogin, fail, json, jsonBody, clientIp, loginSecuritySummary, normalizeMobile, syncAuthFromProfile, userAdminRoutes,
  usernameTaken, normEmail, normUsername, roleLabel,
} from './auth.js';
import { ACTIVITY, diff, logActivity } from './activity.js';
import { securityAlert } from './auth.js';
import { notify, recipientsFor } from './notify.js';
import { passwordProblem } from './security/policy.js';
import { extraRoutes } from './routes.js';
import { joinCodeFor } from './routes-onboarding.js';
import { complianceSettings, WORKING_STATUSES } from './compliance.js';

// Onboarding fields only change through the onboarding workflow (routes-onboarding.ts).
const PROTECTED_DRIVER_FIELDS = ['onboardingStatus', 'statusChangedAt', 'submittedAt', 'approvedAt', 'approvedBy', 'statusReason', 'infoRequest', 'selfRegistered', 'emailVerified', 'onboardingLegacy', 'bankDetailsSet', 'invitedBy', 'invitedById', 'inviteId'];

type Env = AppEnv;
export { json, fail };

const COLLECTIONS = new Set([
  'settings', 'staff', 'drivers', 'companies', 'days', 'driverSubmissions',
  'labour', 'labourShifts', 'labourLogs', 'invoices', 'rateCards', 'auditLog',
  'deliveryBlocks', 'driverAssignments', 'routes', 'routePhotos', 'driverDocuments',
]);
const now = () => new Date().toISOString();
const uid = () => crypto.randomUUID();
const MAX_DOC_BYTES = 2_500_000;

async function digest(value: string) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function readDoc(env: Env, collection: string, id: string) {
  const row = await env.store.get(collection, id);
  return row ? row.data : null;
}
export async function listDocs(env: Env, collection: string): Promise<Array<{ id: string; data: any }>> {
  return (await env.store.list(collection)).map((row) => ({ id: row.id, data: row.data }));
}

/** Save a document. For logins, the PIN/password goes to the private _auth record - never into the profile. */
export async function saveDocument(env: Env, collection: string, id: string, data: any, mode: 'set' | 'update', _account?: Account) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Document data must be an object.');
  const existing = mode === 'update' ? await readDoc(env, collection, id) : null;
  const incoming = { ...data };
  let pin: string | null = null, password: string | null = null;
  if (collection === 'staff') {
    if (Object.prototype.hasOwnProperty.call(incoming, 'pin')) pin = incoming.pin === '' || incoming.pin == null ? null : String(incoming.pin);
    if (Object.prototype.hasOwnProperty.call(incoming, 'password')) password = incoming.password ? String(incoming.password) : null;
    delete incoming.pin; delete incoming.password;
    for (const k of ['pinHash', 'pinSalt', 'pwHash', 'totpEnc', 'recovery']) delete incoming[k];
    if (pin !== null && !/^\d{4}$/.test(pin)) throw new Error('PIN must contain exactly 4 digits.');
  }
  const merged = mode === 'update' ? { ...(existing || {}), ...incoming } : incoming;
  if (collection === 'staff') {
    merged.role = String(merged.role || 'staff').trim().toLowerCase();
    if (!ALL_ROLES.includes(merged.role)) throw new Error('Unknown role.');
    if (merged.email) merged.email = normEmail(merged.email);
    if (merged.username) {
      merged.username = normUsername(merged.username);
      if (!/^[a-z0-9._-]{3,40}$/.test(merged.username)) throw new Error('Usernames use 3–40 letters, numbers, dots, dashes or underscores.');
      if (await usernameTaken(env, merged.username, id)) throw new Error('That username is already taken.');
    }
    const isNew = !(await env.store.get('_auth', id));
    // Driver/Labour logins need a PIN or password; Admin-type logins get an invite link instead (password + 2FA set by the person).
    if (isNew && !pin && !password && !ELEVATED_ROLES.includes(merged.role)) throw new Error('A new driver or labour login needs a 4-digit PIN or a password.');
    if (password) {
      const problem = passwordProblem(password, [merged.name, merged.mobile, merged.email]);
      if (problem) throw new Error(problem);
    }
  }
  if (collection === 'companies' && !merged.joinCode) merged.joinCode = joinCodeFor();
  if (Buffer.byteLength(JSON.stringify(merged)) > MAX_DOC_BYTES) throw new Error('This record is too large to save.');
  const timestamp = now();
  const createdAt = merged.createdAt || merged.created_at || existing?.createdAt || timestamp;
  await env.store.put(collection, id, merged, { createdAt, updatedAt: timestamp });
  if (collection === 'staff') await syncAuthFromProfile(env, id, merged, { pin, password }, createdAt);
  return merged;
}

// Route planner: reading parcel labels with AI
const LABEL_MODELS = ['@cf/meta/llama-4-scout-17b-16e-instruct', '@cf/google/gemma-3-12b-it'];
// Second look for labels whose address couldn't be confirmed: a different
// vision model (strong at reading text), then the others.
const LABEL_MODELS_SECOND = ['@cf/mistralai/mistral-small-3.1-24b-instruct', '@cf/google/gemma-3-12b-it', '@cf/meta/llama-4-scout-17b-16e-instruct'];
const LABEL_PROMPT = `You read Australian parcel deliveries from photos. The photo is EITHER a parcel label OR a screenshot of a courier app's delivery task list (often several tasks per screenshot, each with a stop number like "8-1", a tracking number like "AMZ0001682231", a name, a masked phone and an address).
Return ONLY JSON, no other text, exactly in this shape:
{"labels":[{"stop":"stop/sequence number as shown e.g. 8-1","tracking":"tracking / consignment / barcode number","name":"recipient name","phone":"phone number exactly as shown","place":"business or building name if any, e.g. Caddens Medical Centre","address":"street address only, with unit/shop, e.g. Shop 14, 68 O'Connell Street","suburb":"","state":"NSW|VIC|QLD|WA|SA|TAS|ACT|NT or empty","postcode":"4 digits or empty","notes":"delivery instructions if any","confidence":"high|medium|low"}]}
Rules:
- One object for EVERY delivery task or label visible, in the order shown (top to bottom). Include tasks that are only partly visible if the address can be read.
- Use the DELIVER TO / recipient address, never a sender, return or depot address.
- Words can be broken across lines (e.g. "sh opping", "stre et."): join them back ("shopping", "street").
- Put a business/building/centre name in "place", NOT in "address". "address" must start with the unit/shop or street number.
- Copy text as printed; never invent missing parts (leave them empty).
- Read numbers digit by digit (house, unit, postcode, stop). Watch for look-alikes: 1/7, 3/8, 5/6/8, 0/8/9, l/1, O/0, rn/m. Postcodes are exactly 4 digits.
- "address" = unit/shop (if any) + house number + street name + street type, e.g. "2/14 Smith Street". Suburb, state and postcode go in their own fields, never in "address".
- The suburb is the place name on the line with the state/postcode (e.g. "BLAXLAND NSW 2774" -> suburb Blaxland, state NSW, postcode 2774).
- Australian suburbs are real places: spell them correctly when the print is clear; if unsure, copy exactly and set confidence "low".
- Never merge two deliveries into one, and never split one delivery into two.
- If nothing readable, return {"labels":[]}.`;
const TABLE_MODELS = ['@cf/mistralai/mistral-small-3.1-24b-instruct', '@cf/meta/llama-4-scout-17b-16e-instruct'];
const TABLE_PROMPT = `You copy rows out of a screenshot of a delivery table. Each row has, from left to right: a row number, a status (often Chinese, e.g. 配送完成), a 4-digit code, a driver's name, and a parcel count.
Return ONLY JSON, exactly: {"rows":[{"block":"the row number on the far left","name":"driver name exactly as written, same spelling and letter case","parcels":number from the far right column}]}
Copy every row from top to bottom. Never skip, merge, guess or correct a name. Do not include the header row or the 4-digit code.`;
function parseTableRows(text: string) {
  const j = looseJson(text);
  const rows: any[] = Array.isArray(j?.rows) ? j.rows : [];
  return rows.slice(0, 300).map((r: any) => ({
    block: String(r?.block ?? '').replace(/[^0-9]/g, '').slice(0, 8),
    name: String(r?.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
    parcels: Number(String(r?.parcels ?? '').replace(/[^0-9]/g, '')),
  })).filter((r) => r.block && r.name);
}
function aiText(out: any): string {
  if (out == null) return '';
  if (typeof out === 'string') return out;
  const r = out.response ?? out.result?.response ?? out.choices?.[0]?.message?.content ?? out.output_text;
  if (r == null) return JSON.stringify(out);
  return typeof r === 'string' ? r : JSON.stringify(r);
}
function parseLabels(text: string) {
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  let data: any = null;
  if (start >= 0 && end > start) { try { data = JSON.parse(text.slice(start, end + 1)); } catch { data = null; } }
  if (!data) {
    // Some models wrap a bare array: [ {...}, {...} ]
    const a = text.indexOf('['), z = text.lastIndexOf(']');
    if (a >= 0 && z > a) { try { data = JSON.parse(text.slice(a, z + 1)); } catch { return []; } } else return [];
  }
  const list = Array.isArray(data) ? data : Array.isArray(data?.labels) ? data.labels : Array.isArray(data?.tasks) ? data.tasks : [data];
  const clean = (v: unknown, max = 200) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  return list.filter((l: any) => l && clean(l.address)).slice(0, 25).map((l: any) => {
    const phone = clean(l.phone, 40);
    return {
      stop: clean(l.stop ?? l.stopNumber ?? l.sequence, 20), tracking: clean(l.tracking, 80), name: clean(l.name, 120),
      phone: /\*/.test(phone) ? '' : phone, place: clean(l.place, 120),
      address: clean(l.address), suburb: clean(l.suburb, 80), state: clean(l.state, 10).toUpperCase(),
      postcode: (clean(l.postcode, 10).match(/\d{4}/) || [''])[0], notes: clean(l.notes, 300),
      confidence: ['high', 'medium', 'low'].includes(clean(l.confidence).toLowerCase()) ? clean(l.confidence).toLowerCase() : 'medium',
    };
  });
}

// Route planner: AI address helper
const ADDRESS_MODELS = ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/google/gemma-3-12b-it'];
const ADDRESS_PROMPT = `You help an Australian delivery driver fix addresses so a map search can find them.
The driver pastes an address (often messy: typos, words split across lines like "stre et", business names, unit numbers, missing state/postcode, ALL CAPS) or asks a question about it.
Reply ONLY with JSON in this exact shape:
{"reply":"one or two short friendly sentences for the driver","candidates":[{"address":"unit/shop and street number + street name, e.g. Shop 14, 68 O'Connell Street","suburb":"Kingswood","state":"NSW","postcode":"2747","place":"business or building name if any"}]}
Rules:
- Give 1 to 3 candidates, most likely first. Use proper spelling and full street types (St -> Street, Rd -> Road, Cres -> Crescent, Dr -> Drive, Ave -> Avenue, Pde -> Parade, Cct -> Circuit).
- Keep the house/unit numbers exactly; never invent a number that is not in the text.
- If the suburb exists in several states, prefer the one near the driver's area; you may give the other as a later candidate.
- Fill postcode/state only when you are confident; otherwise leave them empty.
- Put business/centre names in "place", not in "address".
- If the message is not about an address, reply briefly and return "candidates":[].`;
// General in-app AI helper
const HELP_MODELS = ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-4-scout-17b-16e-instruct', '@cf/meta/llama-3.1-8b-instruct-fast'];
// Things the assistant can do for the user. The app only offers the ones the
// user's role can use, and every one is shown as a button the user must tap.
const HELP_ACTIONS = ['open_page', 'add_stop', 'mark_stop', 'reoptimise', 'fix_location', 'add_driver', 'clock_in', 'clock_out', 'start_work', 'finish_work'];
const HELP_PROMPT = `You are the built-in assistant of the web app "The Big Box Group", which an Australian delivery/labour business uses every day.
Pages: Dashboard (today's totals), Daily Entry (enter each driver's deliveries per company), Records (past entries), Drivers, Companies (delivery companies and rates; labour sites and their clock-in locations), Labour (workers), Rate Cards, Labour Shifts, Driver Summary (pay per driver), Payments, Driver Submissions (drivers' daily reports to approve), Delivery Blocks, Driver Assignments, Driver Performance, Routes (drivers' planned routes), Labour Logs (clock-in/out), Invoices (create and download PDF), Excel Export, Settings (business details, failure reasons, depot address, logins and staff access).
Drivers: Route (upload the run sheet Excel or label photos -> "Plan my route"; each stop has Delivered / Failed / Edit / Do next; "Fix with AI" or "Place pin" fixes a wrong location; Re-optimise), Today's Deliveries (Start work, then Finish work with delivered/failed counts), My Submissions.
Labour: Today (Clock in / Clock out — must be at the company's site), My Shifts, My Logs.
You help with anything: how to do something in the app, reading or summarising what is on the user's screen, totals and quick calculations, writing messages to customers or staff, and general questions.
You are given the text of the page the user is looking at. Use only that and what the user says; never invent records, numbers, names or stop numbers. If something isn't on the screen, say where in the app to find it.
Be short and practical: plain English, at most about 6 short lines or a short list. Australian spelling.

You can also DO things for the user. Add them to "actions" (only ones in the allowed list you are given) and say in "reply" what will happen; the user taps a button to confirm each one.
- {"do":"open_page","page":"<page id>"}
- {"do":"add_stop","address":"full address","name":"","phone":"","notes":""}
- {"do":"mark_stop","stop":<stop number as shown on screen>,"result":"delivered"|"failed","reason":"why it failed, if failed"}
- {"do":"reoptimise"}  (re-order the route for the shortest drive)
- {"do":"fix_location","stop":<stop number or 0 if unknown>}  (when a stop's pin/address is wrong or not found)
- {"do":"add_driver","name":"","vehicle":"Car|Van|Truck|Bike"}
- {"do":"clock_in"} / {"do":"clock_out"}  (labour)
- {"do":"start_work"} / {"do":"finish_work","delivered":<number>,"failed":<number>}  (drivers)
Only add an action when the user asks for it to be done (e.g. "mark 12 delivered", "add a stop", "clock me in"). For questions, just answer.

Reply ONLY with JSON: {"reply":"your answer","actions":[]}`;
const HELP_SCHEMA = {
  type: 'object',
  properties: {
    reply: { type: 'string' },
    actions: { type: 'array', items: { type: 'object', properties: {
      do: { type: 'string' }, page: { type: 'string' }, address: { type: 'string' }, name: { type: 'string' }, phone: { type: 'string' }, notes: { type: 'string' },
      stop: { type: 'number' }, result: { type: 'string' }, reason: { type: 'string' }, vehicle: { type: 'string' }, delivered: { type: 'number' }, failed: { type: 'number' },
    }, required: ['do'] } },
  },
  required: ['reply'],
};
function looseJson(text: string): any {
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  const raw = text.slice(start, end + 1);
  try { return JSON.parse(raw); } catch { /* try to repair */ }
  try { return JSON.parse(raw.replace(/[\u0000-\u001f]+/g, (m) => m.replace(/\n/g, '\\n').replace(/\r/g, '').replace(/\t/g, ' '))); } catch { /* fall through */ }
  const m = raw.match(/"reply"\s*:\s*"((?:[^"\\]|\\.)*)"/s);
  return m ? { reply: m[1].replace(/\\n/g, '\n').replace(/\\"/g, '"') } : null;
}
function cleanAction(a: any, allowedPages: string[], allowedActions: string[]) {
  if (!a || typeof a !== 'object') return null;
  const kind = String(a.do || a.action || a.type || '').trim().toLowerCase();
  if (!HELP_ACTIONS.includes(kind) || !allowedActions.includes(kind)) return null;
  const str = (v: unknown, n = 200) => String(v ?? '').trim().slice(0, n);
  const num = (v: unknown) => (Number.isFinite(Number(v)) ? Math.max(0, Math.round(Number(v))) : 0);
  switch (kind) {
    case 'open_page': return allowedPages.includes(str(a.page, 40)) ? { do: kind, page: str(a.page, 40) } : null;
    case 'add_stop': return str(a.address) ? { do: kind, address: str(a.address), name: str(a.name, 80), phone: str(a.phone, 30), notes: str(a.notes) } : null;
    case 'mark_stop': return num(a.stop) ? { do: kind, stop: num(a.stop), result: /fail/i.test(str(a.result, 20)) ? 'failed' : 'delivered', reason: str(a.reason, 120) } : null;
    case 'fix_location': return { do: kind, stop: num(a.stop) };
    case 'add_driver': return str(a.name, 80) ? { do: kind, name: str(a.name, 80), vehicle: str(a.vehicle, 20) } : null;
    case 'finish_work': return { do: kind, delivered: num(a.delivered), failed: num(a.failed) };
    default: return { do: kind };
  }
}
function parseHelpReply(text: string, allowedPages: string[], allowedActions: string[]) {
  const data = looseJson(text);
  if (!data) {
    const t = text.trim();
    if (!t || t.startsWith('{')) return null;
    return { reply: t.slice(0, 2500), actions: [] };
  }
  const reply = String(data.reply ?? data.answer ?? '').trim().slice(0, 2500);
  if (!reply) return null;
  const list: any[] = Array.isArray(data.actions) ? data.actions.slice(0, 4) : [];
  // Older reply shape.
  if (data.go) list.push({ do: 'open_page', page: data.go });
  if (data.fixAddress === true) list.push({ do: 'fix_location', stop: 0 });
  const actions = list.map((a) => cleanAction(a, allowedPages, allowedActions)).filter(Boolean);
  return { reply, actions };
}
function parseAddressReply(text: string) {
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let data: any;
  try { data = JSON.parse(text.slice(start, end + 1)); } catch { return null; }
  const clean = (v: unknown, max = 160) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  const candidates = (Array.isArray(data?.candidates) ? data.candidates : []).filter((c: any) => c && clean(c.address)).slice(0, 3).map((c: any) => ({
    address: clean(c.address), suburb: clean(c.suburb, 80), state: clean(c.state, 10).toUpperCase(),
    postcode: (clean(c.postcode, 10).match(/\d{4}/) || [''])[0], place: clean(c.place, 120),
  }));
  return { reply: clean(data?.reply, 600) || (candidates.length ? 'Here is my best guess:' : 'I could not work out an address from that.'), candidates };
}

// Route planner: address lookup
// Addresses are turned into map points with the Google Geocoding API (key kept
// as the GOOGLE_MAPS_API_KEY secret). Every successful lookup is cached in the
// internal 'geocache' collection (not exposed through /api/data), so the same
// address is only ever paid for once.
type GeoResult = { lat: number; lng: number; formatted: string; precision: string; partial: boolean } | { error: string; lookupInBrowser?: boolean };
const geoKey = async (address: string) => 'g_' + (await digest(normaliseAddress(address))).slice(0, 40);
// Rough Australia bounding box: anything outside is rejected from the cache.
const inAustralia = (lat: number, lng: number) => lat > -44.5 && lat < -9 && lng > 112 && lng < 154.5;
function normaliseAddress(address: string) {
  return address.toLowerCase().replace(/[^\p{L}\p{N}/,\- ]+/gu, ' ').replace(/\s*,\s*/g, ', ').replace(/\s+/g, ' ').trim();
}
async function geocodeOne(env: Env, address: string): Promise<GeoResult> {
  if (!address) return { error: 'Empty address' };
  const key = await geoKey(address);
  const cached = await readDoc(env, 'geocache', key);
  if (cached && Number.isFinite(cached.lat) && Number.isFinite(cached.lng)) {
    return { lat: cached.lat, lng: cached.lng, formatted: cached.formatted || address, precision: cached.precision || '', partial: !!cached.partial, source: cached.source || '', retried: !!cached.retried } as GeoResult;
  }
  // Free mode (default): the phone looks the address up on OpenStreetMap and
  // sends the answer back to /api/route/geocache. Google is used only if a
  // GOOGLE_MAPS_API_KEY secret is ever added.
  if (!env.config.googleMapsKey) return { error: 'Not in saved addresses', lookupInBrowser: true };
  const url = 'https://maps.googleapis.com/maps/api/geocode/json?region=au&components=country:AU&address=' + encodeURIComponent(address) + '&key=' + env.config.googleMapsKey;
  let data: any;
  try {
    const res = await fetch(url);
    data = await res.json();
  } catch {
    return { error: 'Could not reach Google Maps. Try again.' };
  }
  if (data?.status === 'ZERO_RESULTS') return { error: 'Address not found' };
  if (data?.status !== 'OK' || !data.results?.length) {
    console.warn('Geocode failed', data?.status, data?.error_message);
    return { error: data?.status === 'REQUEST_DENIED' ? 'Google Maps key was refused. Check the key and that Geocoding API is enabled.'
      : data?.status === 'OVER_QUERY_LIMIT' ? 'Google Maps limit reached. Try again shortly.' : 'Address lookup failed' };
  }
  const top = data.results[0];
  const result = {
    lat: Number(top.geometry?.location?.lat), lng: Number(top.geometry?.location?.lng),
    formatted: String(top.formatted_address || address), precision: String(top.geometry?.location_type || ''), partial: !!top.partial_match,
  };
  if (!Number.isFinite(result.lat) || !Number.isFinite(result.lng)) return { error: 'Address lookup failed' };
  await saveDocument(env, 'geocache', key, { ...result, query: address }, 'set');
  return result;
}
async function geocodeAddresses(env: Env, addresses: string[]): Promise<GeoResult[]> {
  const out: GeoResult[] = new Array(addresses.length);
  const unique = new Map<string, number[]>();
  addresses.forEach((a, i) => { const k = normaliseAddress(a); unique.set(k, [...(unique.get(k) || []), i]); });
  const jobs = [...unique.values()];
  for (let i = 0; i < jobs.length; i += 8) {
    const batch = jobs.slice(i, i + 8);
    const res = await Promise.all(batch.map((idx) => geocodeOne(env, addresses[idx[0]])));
    batch.forEach((idx, j) => idx.forEach((k) => { out[k] = res[j]; }));
  }
  return out;
}

// Labour clock-in/out site check. Mirrors checkLabourSite() in web/app.js:
// allowed when (distance - min(accuracy, 50 m)) <= the company's radius.
function distanceMetres(lat1: number, lng1: number, lat2: number, lng2: number) {
  const R = 6371000; const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1); const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(a)));
}
async function labourSiteError(env: Env, companyId: string, location: any, action: string): Promise<string | null> {
  if (!companyId) return null;
  const company = await readDoc(env, 'companies', companyId);
  if (!company) return null;
  const siteLat = Number(company.siteLat); const siteLng = Number(company.siteLng);
  if (company.siteLat == null || company.siteLat === '' || company.siteLng == null || company.siteLng === '' || !Number.isFinite(siteLat) || !Number.isFinite(siteLng)) return null;
  const lat = Number(location?.lat); const lng = Number(location?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return `Your location is needed to ${action}. Allow location access and try again.`;
  const radius = Number(company.siteRadius) || 200;
  const accuracy = Math.max(0, Number(location?.accuracy) || 0);
  const distance = distanceMetres(lat, lng, siteLat, siteLng);
  if (distance - Math.min(accuracy, 50) > radius) return `You are ${distance} m from the site. You can only ${action} within ${radius} m of it.`;
  return null;
}

// Read rules
type Ctx = { ownDriver: any; ownLabour: any; scope: Scope | null };

function canManagePortalLogin(account: Account, role: unknown) {
  const r = String(role || '').trim().toLowerCase();
  if (account.role === 'admin') return account.adminPermissions.includes('users.manage') || r === 'driver' || r === 'labour';
  if (r !== 'labour' && r !== 'driver') return false;
  if (account.role === 'manager') return true;
  if (account.role === 'staff') return staffPages(account).includes(r === 'labour' ? 'labour' : 'drivers');
  if (account.role === 'subadmin') return r === 'driver' && can(account, 'logins.manage');
  return false;
}

function visibleToAccount(collection: string, row: { id: string; data: any }, account: Account, ctx: Ctx) {
  if (account.role === 'subadmin') return !!ctx.scope && subadminVisible(collection, row, account, ctx.scope);
  if (['admin', 'manager', 'staff'].includes(account.role)) {
    if (collection === 'staff' && account.role !== 'admin' && row.id !== account.id) return canManagePortalLogin(account, row.data?.role);
    if (collection === 'auditLog' && account.role !== 'admin') return false;
    if (account.role === 'staff') return staffCanRead(account, collection);
    return true;
  }
  if (collection === 'staff') return row.id === account.id;
  if (collection === 'settings') return true; // trimmed by publicView()
  if (account.role === 'driver') {
    const driverId = account.driverId;
    if (collection === 'drivers') return row.id === driverId;
    if (collection === 'companies') return true;
    if (collection === 'driverSubmissions') return row.data.driverId === driverId;
    if (collection === 'driverAssignments') return row.data.driverId === driverId;
    if (collection === 'driverDocuments') return row.data.driverId === driverId;
    if (collection === 'days') {
      const driverName = String(ctx.ownDriver?.name || account.name).trim().toLowerCase();
      const records = Array.isArray(row.data.records) ? row.data.records : [];
      return records.some((item: any) => String(item.driverName || item.driver_name || '').trim().toLowerCase() === driverName);
    }
    if (collection === 'deliveryBlocks') return true;
    if (collection === 'routes' || collection === 'routePhotos') return row.data.driverId === driverId;
    return false;
  }
  if (account.role === 'labour') {
    const labourId = account.labourId;
    if (collection === 'labour') return row.id === labourId;
    if (collection === 'companies') return !!ctx.ownLabour?.companyId && row.id === ctx.ownLabour.companyId;
    if (collection === 'labourShifts') return row.data.labourId === labourId;
    if (collection === 'labourLogs') return row.data.labourId === labourId || String(row.data.mobile || '') === account.mobile;
    return false;
  }
  return false;
}

// Drivers, Labour and Sub-Admins see only harmless Settings fields (never bank, ABN or rate details).
const PUBLIC_SETTINGS = ['businessName', 'failureReasons', 'routeDepotAddress', 'compliance'];
export const PLATFORM_SETTINGS_KEYS = ['compliance', 'security', 'notifications'];
const COMPANY_FINANCE_FIELDS = ['carRate', 'vanRate', 'otherRate', 'chargeCarRate', 'chargeVanRate', 'chargeOtherRate', 'labourPayRate', 'termsDays',
  'rate', 'rateType', 'deliveryRate', 'warehouseRate', 'abn', 'bankName', 'bsb', 'accountNumber'];
// What a company is billed is for Main Admins, Managers and invoice staff only.
const RECORD_BILLING_FIELDS = ['charge', 'invoiceId'];
const withoutBilling = (records: any[]) => records.map((r) => { const out = { ...r }; for (const k of RECORD_BILLING_FIELDS) delete out[k]; return out; });

// Works out the charge for a record from the company's rates (same rule as the app).
async function chargeFor(env: AppEnv, rec: any, companies?: any[]) {
  const list = companies || (await env.store.list('companies')).map((d) => d.data);
  const c = list.find((x: any) => String(x?.name || '') === String(rec?.companyName || ''));
  if (!c) return 0;
  const field = ({ Car: 'chargeCarRate', Van: 'chargeVanRate' } as Record<string, string>)[String(rec.vehicle || 'Car')] || 'chargeOtherRate';
  const rate = Number(c[field]) || 0;
  return Math.round((c.rateType === 'per_parcel' ? rate * (Number(rec.parcels) || 0) : rate) * 100) / 100;
}

function publicView(collection: string, data: any, account: Account, ctx: Ctx) {
  if (account.role === 'subadmin' && ctx.scope) {
    const view = subadminView(collection, data, ctx.scope);
    if (collection === 'companies') { const out = { ...view }; for (const k of COMPANY_FINANCE_FIELDS) delete out[k]; return out; }
    if (collection === 'days') return { ...view, records: withoutBilling(view.records || []) };
    if (collection !== 'settings') return view;
  }
  if (collection === 'days' && account.role === 'driver') {
    // A driver sees only their own lines of a shared daily sheet.
    const driverName = String(ctx.ownDriver?.name || account.name).trim().toLowerCase();
    return { ...data, records: withoutBilling((data?.records || []).filter((r: any) => String(r.driverName || r.driver_name || '').trim().toLowerCase() === driverName)) };
  }
  if (collection === 'driverDocuments') { const { fileKey, sha256, ...rest } = data || {}; return rest; }
  if (collection !== 'settings') return data;
  if (account.role === 'admin') {
    if (account.adminPermissions.includes('finance.view')) return data;
    return Object.fromEntries(Object.entries(data || {}).filter(([k]) => !BANK_SETTINGS.test(k)));
  }
  if (account.role === 'manager') return data;
  if (account.role === 'staff') {
    // Staff never see bank/ABN details unless they look after invoices.
    if (staffPages(account).includes('invoices')) return data;
    return Object.fromEntries(Object.entries(data || {}).filter(([k]) => !BANK_SETTINGS.test(k)));
  }
  const out: Record<string, unknown> = {};
  for (const k of PUBLIC_SETTINGS) if (data && k in data) out[k] = data[k];
  return out;
}

// Write rules (role level; record-level checks are in the routes below)
function canWrite(account: Account, collection: string, method: string) {
  const role = account.role;
  const verb = method.toUpperCase();
  // Driver documents change only through the document review endpoints.
  if (collection === 'driverDocuments') return false;
  if (role === 'admin') {
    if (collection === 'staff') return true; // checked per target role below
    if (collection === 'settings') return can(account, 'settings.manage');
    return true;
  }
  // Change history is append-only: everyone who makes a change records it.
  if (collection === 'auditLog') return verb === 'POST';
  if (collection === 'staff' && ['manager', 'staff', 'subadmin'].includes(role)) return verb !== 'DELETE';
  if (role === 'manager') return true;
  if (role === 'staff') {
    if (collection === 'settings') return ['PUT', 'PATCH'].includes(verb); // numbering counters only
    return staffCanWrite(account, collection);
  }
  if (role === 'subadmin') {
    switch (collection) {
      case 'drivers': return verb !== 'DELETE' && can(account, 'drivers.manage');
      case 'days': return ['PUT', 'PATCH'].includes(verb) && can(account, 'records.manage');
      case 'driverSubmissions': return verb !== 'DELETE' && can(account, 'records.manage');
      case 'deliveryBlocks': case 'driverAssignments': return can(account, 'records.manage');
      case 'companies': return ['PUT', 'PATCH'].includes(verb) && can(account, 'companies.edit');
      default: return false;
    }
  }
  // Driver/Labour updates are permitted only for their own records (checked below).
  if (role === 'driver') return ['driverSubmissions', 'routes', 'routePhotos'].includes(collection) && ['POST', 'PATCH', 'PUT'].includes(verb);
  if (role === 'labour') return ['labourLogs', 'labourShifts'].includes(collection) && ['POST', 'PATCH', 'PUT'].includes(verb);
  return false;
}

/** Companies a change touches (so Admins can see it in the activity log). */
function companiesOf(collection: string, id: string, data: any): string[] {
  if (!data) return [];
  if (collection === 'companies') return [id];
  if (collection === 'drivers') return driverCompanyIds(data);
  if (collection === 'staff') return Array.isArray(data.companyIds) ? data.companyIds.map(String) : [];
  if (data.companyId) return [String(data.companyId)];
  return [];
}

function describe(collection: string, data: any, id: string) {
  const label: Record<string, string> = {
    drivers: 'driver', companies: 'company', days: 'daily sheet', staff: 'login', labour: 'labour worker', invoices: 'invoice', rateCards: 'rate card',
    driverSubmissions: 'driver submission', labourShifts: 'labour shift', labourLogs: 'labour log', deliveryBlocks: 'delivery block',
    driverAssignments: 'driver assignment', routes: 'route', routePhotos: 'route photo', settings: 'settings', auditLog: 'audit note',
  };
  const name = data?.name || data?.invoiceRef || data?.date || data?.labourName || data?.driverName || id;
  return `${label[collection] || collection} ${collection === 'staff' && data?.role ? `(${roleLabel(String(data.role))}) ` : ''}"${String(name).slice(0, 80)}"`;
}

/** Drivers who aren't approved (or whose documents have expired) can't record delivery work. */
async function driverWorkBlocked(env: Env, account: Account, ctx: Ctx, collection: string) {
  if (account.role !== 'driver' || !['driverSubmissions', 'routes', 'routePhotos'].includes(collection)) return '';
  const status = String(ctx.ownDriver?.onboardingStatus || 'approved');
  if (!WORKING_STATUSES.includes(status as any)) return 'Your driver account is not approved for work yet. Check your onboarding page.';
  if (status === 'compliance_overdue' && (await complianceSettings(env)).blockOverdueDrivers) return 'One of your documents has expired. Upload the current one on your onboarding page before starting work.';
  return '';
}

// The API
async function api(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (path === '/api/health' && method === 'GET') return json({ ok: await env.store.ping(), shared: true, service: 'The Big Box Group', storage: env.config.storageName });

  // Cross-site request protection: changes must come from this website's own pages.
  if (method !== 'GET' && method !== 'HEAD' && !path.startsWith('/api/cron/')) {
    const origin = request.headers.get('origin');
    if (origin && origin !== 'null') {
      try { if (new URL(origin).host !== url.host) return fail('Request blocked: it did not come from this website.', 403); }
      catch { return fail('Request blocked.', 403); }
    }
    if (request.headers.get('x-requested-with') !== 'uma') return fail('Request blocked. Refresh the page and try again.', 403);
  }

  const authResponse = await authRoutes(request, env, path, method);
  if (authResponse) return authResponse;
  const userAdmin = await userAdminRoutes(request, env, path, method);
  if (userAdmin) return userAdmin;
  const extra = await extraRoutes(request, env, path, method);
  if (extra) return extra;

  if (path === '/api/users' && method === 'GET') {
    const account = await currentAccount(request, env);
    if (!account) return fail('Sign in required.', 401);
    if (account.role !== 'admin') return fail('Only Main Admins can see the full user list.', 403);
    const security = await loginSecuritySummary(env);
    const users = (await listDocs(env, 'staff')).map((r) => ({ id: r.id, ...r.data, security: security[r.id] || null }));
    return json({ users });
  }

  if (path === '/api/route/geocache' && method === 'POST') {
    const account = await currentAccount(request, env);
    if (!account) return fail('Sign in required.', 401);
    if (!['admin', 'manager', 'staff', 'driver'].includes(account.role)) return fail('Forbidden.', 403);
    const body = await jsonBody(request);
    const items: any[] = Array.isArray(body?.items) ? body.items.slice(0, 300) : [];
    let saved = 0;
    for (const item of items) {
      const address = String(item?.address || '').trim().slice(0, 300);
      const lat = Number(item?.lat), lng = Number(item?.lng);
      if (!address || !Number.isFinite(lat) || !Number.isFinite(lng) || !inAustralia(lat, lng)) continue;
      const key = await geoKey(address);
      // Existing answers are kept, unless a person confirmed a better one
      // (picked from the AI helper or placed the pin on the map).
      if (!item?.replace && await readDoc(env, 'geocache', key)) continue;
      await saveDocument(env, 'geocache', key, {
        lat, lng, formatted: String(item?.formatted || address).slice(0, 300), precision: String(item?.precision || '').slice(0, 40),
        partial: !!item?.partial, query: address, savedBy: account.id, retried: !!item?.retried,
        // 'confirmed' = a person picked or pinned it; 'nsw' = official NSW address list.
        source: item?.confirmed || (item?.replace && !item?.auto) ? 'confirmed' : item?.source === 'nsw' ? 'nsw' : 'osm',
      }, 'set');
      saved++;
    }
    return json({ saved });
  }
  if (path === '/api/route/read-label' && method === 'POST') {
    const account = await currentAccount(request, env);
    if (!account) return fail('Sign in required.', 401);
    if (!['admin', 'manager', 'staff', 'driver'].includes(account.role)) return fail('Forbidden.', 403);
    if (!env.AI) return fail('Photo reading is not switched on yet (the AI key is not set up on the server).', 503);
    const body = await jsonBody(request);
    const image = String(body?.image || '');
    const models = Number(body?.pass) === 2 ? LABEL_MODELS_SECOND : LABEL_MODELS;
    if (!/^data:image\/(jpeg|png|webp);base64,/.test(image)) return fail('Send a JPEG, PNG or WebP photo.');
    if (image.length > 2_000_000) return fail('Photo is too large. Try again with a smaller photo.');
    const input = {
      messages: [
        { role: 'system', content: LABEL_PROMPT },
        { role: 'user', content: [
          { type: 'text', text: 'Read every delivery in this image and return the JSON.' },
          { type: 'image_url', image_url: { url: image } },
        ] },
      ],
      max_tokens: 1500, temperature: 0,
    };
    let lastError = '';
    for (const model of models) {
      try {
        const labels = parseLabels(aiText(await env.AI.run(model, input)));
        if (labels.length) return json({ labels, model });
        lastError = 'no-labels';
      } catch (e: any) {
        lastError = String(e?.message || e);
        console.warn('read-label failed', model, lastError);
        if (/limit|quota|neuron|4006/i.test(lastError)) return fail('Today\'s free photo-reading allowance is used up. Try again tomorrow or type the address.', 429);
      }
    }
    if (lastError === 'no-labels') return json({ labels: [] });
    return fail('Could not read this photo. Try a clearer photo or screenshot.', 502);
  }
  if (path === '/api/records/read-table' && method === 'POST') {
    const account = await currentAccount(request, env);
    if (!account) return fail('Sign in required.', 401);
    if (!(['admin', 'manager'].includes(account.role) || (account.role === 'staff' && staffCanWrite(account, 'days')))) return fail('Forbidden.', 403);
    if (!env.AI) return fail('Picture reading is not switched on yet (the AI key is not set up on the server).', 503);
    const body = await jsonBody(request);
    const image = String(body?.image || '');
    if (!/^data:image\/(jpeg|png|webp);base64,/.test(image)) return fail('Send a JPEG, PNG or WebP picture.');
    if (image.length > 2_000_000) return fail('Picture is too large.');
    const input = { messages: [
      { role: 'system', content: TABLE_PROMPT },
      { role: 'user', content: [{ type: 'text', text: 'Copy every row of this table into the JSON.' }, { type: 'image_url', image_url: { url: image } }] },
    ], max_tokens: 4000, temperature: 0 };
    let last = '';
    for (const model of TABLE_MODELS) {
      try {
        const rows = parseTableRows(aiText(await env.AI.run(model as any, input as any)));
        if (rows.length) return json({ rows, model });
        last = 'no-rows';
      } catch (e: any) {
        last = String(e?.message || e);
        console.warn('read-table failed', model, last);
        if (/limit|quota|neuron|4006/i.test(last)) return fail('Today\'s free AI allowance is used up.', 429);
      }
    }
    return last === 'no-rows' ? json({ rows: [] }) : fail('Could not read this picture.', 502);
  }
  if (path === '/api/ai/chat' && method === 'POST') {
    const account = await currentAccount(request, env);
    if (!account) return fail('Sign in required.', 401);
    if (!env.AI) return fail('AI is not switched on yet (the AI key is not set up on the server).', 503);
    const body = await jsonBody(request);
    const msgs: any[] = Array.isArray(body?.messages) ? body.messages.slice(-12) : [];
    const chat = msgs.map((m: any) => ({ role: m?.role === 'assistant' ? 'assistant' : 'user', content: String(m?.content || '').slice(0, 2000) })).filter((m) => m.content);
    if (!chat.length || chat[chat.length - 1].role !== 'user') return fail('Type a question.');
    const pages: string[] = (Array.isArray(body?.pages) ? body.pages : []).map((x: unknown) => String(x || '').slice(0, 40)).slice(0, 40);
    const can: string[] = (Array.isArray(body?.can) ? body.can : []).map((x: unknown) => String(x || '')).filter((x: string) => HELP_ACTIONS.includes(x));
    const pageName = String(body?.page?.name || '').slice(0, 60);
    const pageText = String(body?.page?.text || '').replace(/\n{3,}/g, '\n\n').slice(0, 6000);
    const today = new Date().toLocaleDateString('en-AU', { timeZone: 'Australia/Sydney', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    const context = `User: ${account.name} (role: ${account.role}). Today: ${today}.\nAllowed page ids: ${pages.join(', ') || 'none'}.\nAllowed actions right now: ${can.join(', ') || 'none (just answer)'}.\nThe user is on the page "${pageName}". Text on their screen:\n"""\n${pageText}\n"""`;
    const base = { messages: [{ role: 'system', content: HELP_PROMPT }, { role: 'system', content: context }, ...chat], max_tokens: 900, temperature: 0.2 };
    let last = '';
    for (const model of HELP_MODELS) {
      for (const structured of [true, false]) {
        try {
          const input = structured ? { ...base, response_format: { type: 'json_schema', json_schema: HELP_SCHEMA } } : base;
          const parsed = parseHelpReply(aiText(await env.AI.run(model as any, input as any)), pages, can);
          if (parsed) return json({ ...parsed, model });
          last = 'unparsed';
        } catch (e: any) {
          last = String(e?.message || e);
          console.warn('ai chat failed', model, structured, last);
          if (/limit|quota|neuron|4006|daily/i.test(last)) return fail('Today\'s free AI allowance is used up (it resets at 11am Sydney time). The rest of the app still works.', 429);
          if (!structured) break; // try the next model
        }
      }
    }
    return fail('The AI helper could not answer just now. Please try again in a moment.', 502);
  }
  if (path === '/api/route/ai-address' && method === 'POST') {
    const account = await currentAccount(request, env);
    if (!account) return fail('Sign in required.', 401);
    if (!['admin', 'manager', 'staff', 'driver'].includes(account.role)) return fail('Forbidden.', 403);
    if (!env.AI) return fail('AI is not switched on yet (the AI key is not set up on the server).', 503);
    const body = await jsonBody(request);
    const msgs: any[] = Array.isArray(body?.messages) ? body.messages.slice(-10) : [];
    const area = String(body?.area || '').slice(0, 120);
    const original = String(body?.original || '').slice(0, 300);
    const rejected: string[] = (Array.isArray(body?.rejected) ? body.rejected : []).map((x: unknown) => String(x || '').slice(0, 120)).slice(0, 10);
    const chat = msgs.map((m: any) => ({ role: m?.role === 'assistant' ? 'assistant' : 'user', content: String(m?.content || '').slice(0, 1500) })).filter((m) => m.content);
    if (!chat.length) return fail('Type the address to fix.');
    const extra = [
      area ? `The driver is working around: ${area}. Prefer suburbs near there.` : '',
      original ? `The stop being fixed is written on the run sheet as: "${original}". Combine it with whatever the driver adds (e.g. a postcode or suburb on its own means: this street and number in that place). Common misspellings of street names are likely (e.g. Moorama -> Mooramba).` : '',
      rejected.length ? `The driver said these are WRONG — never suggest them again: ${rejected.join(' | ')}. Suggest other spellings, nearby suburbs or the building's real street.` : '',
      'Keep unit numbers in the address (e.g. "311/5 Mooramba Road").',
    ].filter(Boolean).join('\n');
    const input = { messages: [{ role: 'system', content: ADDRESS_PROMPT + '\n' + extra }, ...chat], max_tokens: 700, temperature: 0.2 };
    let last = '';
    for (const model of ADDRESS_MODELS) {
      try {
        const parsed = parseAddressReply(aiText(await env.AI.run(model, input)));
        if (parsed) return json(parsed);
        last = 'unparsed';
      } catch (e: any) {
        last = String(e?.message || e);
        if (/limit|quota|neuron|4006/i.test(last)) return fail('Today\'s free AI allowance is used up. Try again tomorrow, or place the pin on the map.', 429);
      }
    }
    return fail('The AI helper could not answer just now. Try again, or place the pin on the map.', 502);
  }
  if (path === '/api/route/address-note' && method === 'POST') {
    const account = await currentAccount(request, env);
    if (!account) return fail('Sign in required.', 401);
    if (!['admin', 'manager', 'staff', 'driver'].includes(account.role)) return fail('Forbidden.', 403);
    const body = await jsonBody(request);
    const address = String(body?.address || '').trim().slice(0, 300);
    const note = String(body?.note || '').trim().slice(0, 500);
    if (!address) return fail('Address required.');
    await saveDocument(env, 'addressnotes', await geoKey(address), { address, note, updatedBy: account.id, updatedAt: new Date().toISOString() }, 'set');
    return json({ ok: true });
  }
  if (path === '/api/route/geocode' && method === 'POST') {
    const account = await currentAccount(request, env);
    if (!account) return fail('Sign in required.', 401);
    if (!['admin', 'manager', 'staff', 'driver'].includes(account.role)) return fail('Forbidden.', 403);
    const body = await jsonBody(request);
    const addresses: string[] = Array.isArray(body?.addresses) ? body.addresses.map((a: unknown) => String(a || '').trim()) : [];
    if (!addresses.length) return fail('No addresses to look up.');
    if (addresses.length > 300) return fail('Too many stops in one go (300 max).');
    const results: any[] = await geocodeAddresses(env, addresses);
    // Saved access instructions (gate codes etc.) for each address.
    await Promise.all(addresses.map(async (a, i) => {
      const n = await readDoc(env, 'addressnotes', await geoKey(a));
      if (n && n.note) results[i] = { ...results[i], access: n.note };
    }));
    return json({ results });
  }

  const match = path.match(/^\/api\/data\/([A-Za-z0-9_-]+)(?:\/([^/]+))?$/);
  if (!match) return fail('API route not found.', 404);
  const collection = match[1];
  const id = match[2] ? decodeURIComponent(match[2]) : null;
  if (!COLLECTIONS.has(collection)) return fail('Unknown collection.', 404);
  if (id !== null && !/^[A-Za-z0-9_.:@+-]{1,160}$/.test(id)) return fail('Invalid record id.', 400);
  const account = await currentAccount(request, env);
  if (!account) return fail('Sign in required.', 401);
  const ctx: Ctx = {
    ownDriver: account.driverId ? await readDoc(env, 'drivers', account.driverId) : null,
    ownLabour: account.labourId ? await readDoc(env, 'labour', account.labourId) : null,
    scope: account.role === 'subadmin' ? await subadminScope(env, account) : null,
  };
  const ip = clientIp(request);

  if (method === 'GET' && !id) {
    const rows = await listDocs(env, collection);
    const visible = rows.filter((row) => visibleToAccount(collection, row, account, ctx));
    return json({ docs: visible.map((row) => ({ id: row.id, data: publicView(collection, row.data, account, ctx) })) });
  }
  if (method === 'GET' && id) {
    const data = await readDoc(env, collection, id);
    if (!data || !visibleToAccount(collection, { id, data }, account, ctx)) return json({ id, exists: false, data: null });
    return json({ id, exists: true, data: publicView(collection, data, account, ctx) });
  }

  const body0 = method === 'DELETE' ? {} : await jsonBody(request);
  if (method !== 'DELETE' && (!body0 || typeof body0 !== 'object' || Array.isArray(body0))) return fail('Send the record as a JSON object.');
  let body: any = body0;
  const scope = ctx.scope;

  if (method === 'POST' && !id) {
    if (!canWrite(account, collection, method)) return fail('You do not have permission to create this record.', 403);
    const newId = body?.id ? String(body.id) : uid();
    if (!/^[A-Za-z0-9_.:@+-]{1,160}$/.test(newId)) return fail('Invalid record id.', 400);
    const already = await readDoc(env, collection, newId);
    if (already && !['admin', 'manager'].includes(account.role)) return fail('A record with this id already exists.', 409);
    if (collection === 'staff') {
      if (!canManagePortalLogin(account, body?.role)) return fail('Only a Main Admin who manages users can create Admin, Sub-contractor, Manager, Staff or Payments logins.', 403);
      if (account.role !== 'admin') { delete body.pages; delete body.companyIds; delete body.permissions; delete body.adminPermissions; }
      if (account.role === 'subadmin' && !(scope && scope.driverIds.has(String(body?.driverId)))) return fail('You can only create logins for drivers in your companies.', 403);
      const r = String(body?.role || '').toLowerCase();
      if (r === 'subadmin' || r === 'subcontractor') {
        const known = new Set((await listDocs(env, 'companies')).map((c) => c.id));
        body.companyIds = (Array.isArray(body.companyIds) ? body.companyIds.map(String) : []).filter((x: string) => known.has(x));
      }
    }
    if (collection === 'auditLog') { body.changedBy = account.name; body.changedById = account.id; body.changedAt = now(); }
    if (account.role === 'driver' && collection !== 'auditLog' && body?.driverId !== account.driverId) return fail('Submission does not belong to this Driver account.', 403);
    if (account.role === 'labour' && collection !== 'auditLog' && body?.labourId !== account.labourId) return fail('Record does not belong to this Labour account.', 403);
    if (account.role === 'subadmin' && scope) {
      const bad = 'You can only add records for the companies assigned to you.';
      if (collection === 'drivers') {
        const ids = Array.isArray(body.companyIds) ? body.companyIds.map(String) : [];
        if (!ids.length || ids.some((x: string) => !scope.companyIds.has(x))) return fail('Choose at least one of your companies for this driver.', 403);
        body.companyIds = ids;
      }
      if ((collection === 'driverSubmissions' || collection === 'deliveryBlocks') && !companyRefInScope(body, scope)) return fail(bad, 403);
      if (collection === 'driverAssignments' && (!scope.driverIds.has(String(body.driverId)) || (body.companyId && !scope.companyIds.has(String(body.companyId))))) return fail(bad, 403);
    }
    if (account.role === 'labour' && collection === 'labourLogs' && body?.clockInAt) {
      const siteError = await labourSiteError(env, String(ctx.ownLabour?.companyId || body?.companyId || ''), body?.clockInLocation, 'clock in');
      if (siteError) return fail(siteError, 403);
    }
    if (collection === 'drivers') {
      for (const k of PROTECTED_DRIVER_FIELDS) delete body[k];
      // Drivers added by an admin or Sub-Admin are already working for you; self-registered drivers go through onboarding.
      body.onboardingStatus = 'approved';
      body.addedBy = account.name;
    }
    const blocked = await driverWorkBlocked(env, account, ctx, collection);
    if (blocked) return fail(blocked, 403);
    let saved;
    try { saved = await saveDocument(env, collection, newId, body, 'set', account); }
    catch (error) { return fail(error instanceof Error ? error.message : 'Could not save record.'); }
    if (collection !== 'auditLog') {
      await logActivity(env, account, { action: 'create', entity: collection, entityId: newId, summary: `${account.name} added ${describe(collection, saved, newId)}`, companyIds: companiesOf(collection, newId, saved), driverId: collection === 'drivers' ? newId : saved?.driverId, ip });
    }
    if (collection === 'staff' && isElevated({ role: String(saved?.role) })) {
      await securityAlert(env, newId, `New ${roleLabel(String(saved.role))} login: ${saved.name}`, `${account.name} created a ${roleLabel(String(saved.role))} login for ${saved.name}.`, true);
    }
    return json({ id: newId }, 201);
  }

  if ((method === 'PUT' || method === 'PATCH') && id) {
    if (!canWrite(account, collection, method)) {
      console.warn('UMA write permission denied', { staffId: account.id, role: account.role, collection, method, recordId: id });
      return fail('You do not have permission to update this record.', 403);
    }
    const existing = await readDoc(env, collection, id);
    if (collection === 'staff') {
      const target = existing;
      const fullControl = account.role === 'admin' && account.adminPermissions.includes('users.manage');
      if (!fullControl) {
        const ownProfile = id === account.id;
        if (!ownProfile && (!target || !canManagePortalLogin(account, target.role) || (body?.role && String(body.role).toLowerCase() !== String(target.role).toLowerCase()))) {
          return fail('Only a Main Admin who manages users can change Admin, Sub-contractor, Manager, Staff or Payments logins.', 403);
        }
        if (account.role === 'subadmin' && !ownProfile && !(scope && scope.driverIds.has(String(target?.driverId)) && (!body?.driverId || scope.driverIds.has(String(body.driverId))))) {
          return fail('You can only change logins for drivers in your companies.', 403);
        }
        for (const k of ['pages', 'role', 'companyIds', 'permissions', 'adminPermissions', 'active']) if (ownProfile) delete body[k]; else if (k !== 'active') delete body[k];
      } else if (target && String(target.role) === 'admin') {
        // Never lock everyone out: keep at least one active Main Admin who can manage users.
        const after = { ...target, ...body };
        const stillManager = String(after.role) === 'admin' && after.active !== false && (!Array.isArray(after.adminPermissions) || after.adminPermissions.includes('users.manage'));
        if (!stillManager) {
          const others = (await listDocs(env, 'staff')).filter((r) => r.id !== id && String(r.data?.role) === 'admin' && r.data?.active !== false && (!Array.isArray(r.data?.adminPermissions) || r.data.adminPermissions.includes('users.manage')));
          if (!others.length) return fail('Keep at least one active Main Admin who can manage users.', 409);
        }
      }
      if (['subadmin', 'subcontractor'].includes(String(body?.role)) || (['subadmin', 'subcontractor'].includes(String(target?.role)) && Array.isArray(body?.companyIds))) {
        const known = new Set((await listDocs(env, 'companies')).map((c) => c.id));
        if (Array.isArray(body.companyIds)) body.companyIds = body.companyIds.map(String).filter((x: string) => known.has(x));
      }
    }
    if (collection === 'settings') {
      const current = (await readDoc(env, 'settings', id)) || {};
      // Compliance, security and notification defaults are saved through
      // /api/settings/platform (validated); an ordinary Settings save keeps them.
      for (const k of PLATFORM_SETTINGS_KEYS) { if (k in current) body[k] = current[k]; else delete body[k]; }
      if (account.role === 'staff') {
        // Keep everything as it is; only the numbering counters can move.
        const next: Record<string, unknown> = { ...current };
        for (const k of STAFF_SETTINGS_KEYS) if (Number.isFinite(Number(body[k])) && Number(body[k]) >= Number(current[k] || 0)) next[k] = Number(body[k]);
        body = next;
      } else if (account.role === 'admin' && !account.adminPermissions.includes('finance.view')) {
        // This admin can't see bank details, so saving must not erase them.
        for (const [k, v] of Object.entries(current)) if (BANK_SETTINGS.test(k)) body[k] = v;
      }
    }
    if (account.role === 'subadmin' && scope) {
      const visible = existing && visibleToAccount(collection, { id, data: existing }, account, ctx);
      if (collection !== 'days' && collection !== 'staff' && !visible) return fail('That record is not in your companies.', 403);
      if (collection === 'companies') {
        const next = { ...existing };
        for (const k of SUBADMIN_COMPANY_FIELDS) if (k in body) next[k] = body[k];
        body = next;
      } else if (collection === 'drivers') {
        const incoming = Array.isArray(body.companyIds) ? body.companyIds.map(String) : driverCompanyIds(existing).filter((x) => scope.companyIds.has(x));
        if (incoming.some((x: string) => !scope.companyIds.has(x))) return fail('You can only add your own companies to a driver.', 403);
        const outside = driverCompanyIds(existing).filter((x) => !scope.companyIds.has(x));
        body = { ...existing, ...body, companyIds: [...new Set([...outside, ...incoming])] };
      } else if (collection === 'days') {
        const incoming: any[] = Array.isArray(body.records) ? body.records : [];
        if (incoming.some((r) => !recordInScope(r, scope))) return fail('You can only enter records for the companies assigned to you.', 403);
        const keep = (existing?.records || []).filter((r: any) => !recordInScope(r, scope));
        // Sub-Admins can't see billing, so keep what's there (or work it out) instead of trusting their copy.
        const before = new Map<string, any>((existing?.records || []).map((r: any) => [String(r.id), r]));
        const companies = (await env.store.list('companies')).map((d) => d.data);
        const billed: any[] = [];
        for (const r of incoming) {
          const old = before.get(String(r.id));
          const next = { ...r };
          for (const k of RECORD_BILLING_FIELDS) delete next[k];
          if (old?.invoiceId) next.invoiceId = old.invoiceId;
          const sameWork = old && old.companyName === r.companyName && old.vehicle === r.vehicle && Number(old.parcels) === Number(r.parcels);
          next.charge = sameWork && old.charge != null ? old.charge : await chargeFor(env, r, companies);
          billed.push(next);
        }
        body = { ...(existing || {}), ...body, records: [...keep, ...billed] };
      } else if (['driverSubmissions', 'deliveryBlocks', 'driverAssignments'].includes(collection)) {
        const merged = { ...existing, ...body };
        const okAfter = collection === 'driverAssignments'
          ? scope.driverIds.has(String(merged.driverId)) && (!merged.companyId || scope.companyIds.has(String(merged.companyId)))
          : companyRefInScope(merged, scope) || (collection === 'driverSubmissions' && !merged.companyId && !merged.companyName && scope.driverIds.has(String(merged.driverId)));
        if (!okAfter) return fail('That change would move the record outside your companies.', 403);
        body = merged;
      }
    }
    if (account.role === 'driver' && ['driverSubmissions', 'routes', 'routePhotos'].includes(collection)) {
      if (!existing || existing.driverId !== account.driverId) return fail('Record does not belong to this Driver account.', 403);
      if (body?.driverId && body.driverId !== account.driverId) return fail('Record does not belong to this Driver account.', 403);
    }
    if (account.role === 'labour') {
      if (!['labourLogs', 'labourShifts'].includes(collection)) return fail('Forbidden.', 403);
      if (!existing || existing.labourId !== account.labourId) return fail('Record does not belong to this Labour account.', 403);
      if (body?.labourId && body.labourId !== account.labourId) return fail('Record does not belong to this Labour account.', 403);
      if (collection === 'labourLogs' && body?.clockOutAt) {
        const siteError = await labourSiteError(env, String(existing.companyId || ''), body?.clockOutLocation, 'clock out');
        if (siteError) return fail(siteError, 403);
      }
    }
    if (collection === 'drivers' && existing) {
      for (const k of PROTECTED_DRIVER_FIELDS) { if (k in existing) body[k] = existing[k]; else delete body[k]; }
    }
    const blockedPut = await driverWorkBlocked(env, account, ctx, collection);
    if (blockedPut) return fail(blockedPut, 403);
    // PATCH is always partial. Driver/Labour/Sub-Admin PUTs are merged too, so they can never wipe fields they can't see.
    const writeMode: 'set' | 'update' = method === 'PATCH' || (method === 'PUT' && ['driver', 'labour', 'subadmin'].includes(account.role)) ? 'update' : 'set';
    let saved;
    try { saved = await saveDocument(env, collection, id, body, writeMode, account); }
    catch (error) { return fail(error instanceof Error ? error.message : 'Could not save record.'); }
    if (collection === 'staff' && existing && (body.role !== undefined || body.companyIds !== undefined || body.permissions !== undefined || body.adminPermissions !== undefined || body.active !== undefined)) {
      // Compare the access the person actually ends up with, not the raw saved fields:
      // the same access saved in another order (or [] instead of nothing) is not a change.
      const changes = await describeAccessChange(env, safeAccount(id, existing), safeAccount(id, saved || {}));
      if (changes.length) {
        const who = account.id === id ? `${account.name} changed their own access` : `${account.name} changed ${saved?.name}'s access`;
        await securityAlert(env, id, `Access changed for ${saved?.name}`, `${who}: ${changes.join('; ')}.`, isElevated({ role: String(saved?.role) }) || isElevated({ role: String(existing.role) }));
      }
    }
    if (collection === 'companies' && account.role === 'subadmin') {
      await notify(env, await recipientsFor(env, { companyIds: [] }), { type: 'company_updated', title: `${account.name} updated ${saved?.name}`, body: `${account.name} (Admin) changed the details of ${saved?.name}.`, link: 'companies', companyIds: [id] });
    }
    const changes = collection === 'days'
      ? [{ field: 'records', from: (existing?.records || []).length, to: (saved?.records || []).length }]
      : diff(existing, saved);
    if (changes.length || !existing) {
      const daysCompanies = collection === 'days' && scope ? [...scope.companyIds] : [];
      await logActivity(env, account, { action: existing ? 'update' : 'create', entity: collection, entityId: id, summary: `${account.name} ${existing ? 'changed' : 'added'} ${describe(collection, saved, id)}`, companyIds: [...new Set([...companiesOf(collection, id, saved), ...companiesOf(collection, id, existing), ...daysCompanies])], driverId: collection === 'drivers' ? id : saved?.driverId, changes, ip });
    }
    return json({ ok: true });
  }

  if (method === 'DELETE' && id) {
    if (!canWrite(account, collection, method)) return fail('You do not have permission to delete this record.', 403);
    const existing = await readDoc(env, collection, id);
    if (account.role === 'subadmin' && scope && !(existing && visibleToAccount(collection, { id, data: existing }, account, ctx))) return fail('That record is not in your companies.', 403);

    if (collection === 'staff') {
      if (!(account.role === 'admin' && account.adminPermissions.includes('users.manage'))) return fail('Only a Main Admin who manages users can delete login accounts.', 403);
      if (id === account.id) return fail('You cannot delete your own login.', 409);
      if (!existing) return fail('Account not found.', 404);
      if (String(existing.role || '').trim().toLowerCase() === 'admin' && existing.active !== false && existing.active !== 0) {
        const activeAdmins = (await listDocs(env, 'staff')).filter((row) => String(row.data?.role || '').trim().toLowerCase() === 'admin' && row.data?.active !== false && row.data?.active !== 0);
        if (activeAdmins.length <= 1) return fail('Cannot delete the last active Admin account.', 409);
      }
      await deleteLogin(env, id);
      await logActivity(env, account, { action: 'delete', entity: 'staff', entityId: id, summary: `${account.name} deleted ${describe('staff', existing, id)}`, companyIds: companiesOf('staff', id, existing), ip });
      return json({ ok: true });
    }

    if (collection === 'drivers') {
      if (account.role !== 'admin') return fail('Only Admin can delete Driver accounts.', 403);
      if (!existing) return fail('Driver account not found.', 404);
      const linkedStaff = (await listDocs(env, 'staff')).filter((row) => String(row.data?.driverId || '') === id);
      await env.store.delete('drivers', id);
      const today = now().slice(0, 10);
      for (const a of await listDocs(env, 'driverAssignments')) {
        if (a.data?.driverId === id && String(a.data?.date || '') >= today) await env.store.delete('driverAssignments', a.id);
      }
      for (const staff of linkedStaff) await deleteLogin(env, staff.id);
      await logActivity(env, account, { action: 'delete', entity: 'drivers', entityId: id, summary: `${account.name} deleted ${describe('drivers', existing, id)}`, companyIds: driverCompanyIds(existing), driverId: id, ip });
      return json({ ok: true, revokedLogins: linkedStaff.length, historicalSubmissionsRetained: true });
    }

    if (collection === 'labour') {
      if (account.role !== 'admin') return fail('Only Admin can delete Labour accounts.', 403);
      if (!existing) return fail('Labour account not found.', 404);
      const linkedStaff = (await listDocs(env, 'staff')).filter((row) => String(row.data?.labourId || '') === id);
      await env.store.delete('labour', id);
      const today = now().slice(0, 10);
      for (const sh of await listDocs(env, 'labourShifts')) {
        if (sh.data?.labourId === id && String(sh.data?.date || '') >= today) await env.store.delete('labourShifts', sh.id);
      }
      for (const staff of linkedStaff) await deleteLogin(env, staff.id);
      await logActivity(env, account, { action: 'delete', entity: 'labour', entityId: id, summary: `${account.name} deleted ${describe('labour', existing, id)}`, companyIds: [], ip });
      return json({ ok: true, revokedLogins: linkedStaff.length, historicalLogsRetained: true });
    }

    await env.store.delete(collection, id);
    if (existing) await logActivity(env, account, { action: 'delete', entity: collection, entityId: id, summary: `${account.name} deleted ${describe(collection, existing, id)}`, companyIds: companiesOf(collection, id, existing), ip });
    return json({ ok: true });
  }
  return fail('Method not allowed.', 405);
}

/** What really changed in someone's access, in plain words. Empty when nothing did. */
async function describeAccessChange(env: AppEnv, before: Account, after: Account) {
  const out: string[] = [];
  const set = (a: unknown) => [...new Set((Array.isArray(a) ? a : []).map(String))].sort();
  const diff = (a: unknown, b: unknown) => { const A = set(a), B = set(b); return { added: B.filter((x) => !A.includes(x)), removed: A.filter((x) => !B.includes(x)) }; };
  if (before.kind !== after.kind || before.role !== after.role) out.push(`role changed from ${roleLabel(before.kind || before.role)} to ${roleLabel(after.kind || after.role)}`);
  if (before.active !== after.active) out.push(after.active ? 'login turned back on' : 'login turned off');
  const co = diff(before.companyIds, after.companyIds);
  if (co.added.length || co.removed.length) {
    const names = new Map((await env.store.list('companies')).map((c) => [c.id, String(c.data?.name || c.id)]));
    if (co.added.length) out.push(`companies added: ${co.added.map((x) => names.get(x) || x).join(', ')}`);
    if (co.removed.length) out.push(`companies removed: ${co.removed.map((x) => names.get(x) || x).join(', ')}`);
  }
  const label = (x: string) => ADMIN_PERMISSIONS[x] || SUBADMIN_PERMISSIONS[x] || x;
  for (const [k, what] of [['permissions', 'permissions'], ['adminPermissions', 'admin permissions'], ['pages', 'pages']] as const) {
    const d = diff((before as any)[k], (after as any)[k]);
    if (d.added.length) out.push(`${what} added: ${d.added.map(label).join(', ')}`);
    if (d.removed.length) out.push(`${what} removed: ${d.removed.map(label).join(', ')}`);
  }
  return out;
}

export async function handleApi(request: Request, env: Env): Promise<Response> {
  try {
    return await api(request, env);
  } catch (error) {
    console.error('UMA API error:', error);
    return fail('Server error. Please try again.', 500);
  }
}
