interface Env {
  DB: D1Database;
  EVIDENCE?: R2Bucket;
  ASSETS: Fetcher;
  SESSION_DAYS?: string;
  GOOGLE_MAPS_API_KEY?: string;
  AI?: { run: (model: string, input: unknown) => Promise<any> };
}

type Account = {
  id: string;
  name: string;
  mobile: string;
  role: string;
  active: boolean;
  driverId?: string | null;
  labourId?: string | null;
  companyId?: string | null;
  pages?: string[] | null;
};

type StoredDoc = { collection: string; doc_id: string; data_json: string; created_at: string; updated_at: string };

const COLLECTIONS = new Set([
  'settings', 'staff', 'drivers', 'companies', 'days', 'driverSubmissions',
  'labour', 'labourShifts', 'labourLogs', 'invoices', 'rateCards', 'auditLog',
  'deliveryBlocks', 'driverAssignments', 'routes', 'routePhotos'
]);
const now = () => new Date().toISOString();
const uid = () => crypto.randomUUID();
const json = (value: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin', ...extra } });
const fail = (message: string, status = 400) => json({ error: message }, status);
const jsonBody = async (request: Request): Promise<any> => { try { return await request.json(); } catch { return null; } };

function normalizeMobile(value: unknown): string {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('0061')) digits = digits.slice(2);
  if (digits.startsWith('61')) digits = `0${digits.slice(2)}`;
  else if (digits.length === 9) digits = `0${digits}`;
  return digits;
}
function bytesToHex(value: Uint8Array) { return [...value].map((part) => part.toString(16).padStart(2, '0')).join(''); }
function hexToBytes(value: string) { return new Uint8Array((value.match(/.{1,2}/g) || []).map((part) => parseInt(part, 16))); }
async function digest(value: string) {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));
}
async function verifyPin(pin: string, saltHex: string, expectedHex: string) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
  const derived = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: hexToBytes(saltHex), iterations: 100000, hash: 'SHA-256' }, key, 256);
  const actual = new Uint8Array(derived);
  const expected = hexToBytes(expectedHex);
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual[i] ^ expected[i];
  return diff === 0;
}
async function hashPin(pin: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
  const derived = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, key, 256);
  return { salt: bytesToHex(salt), hash: bytesToHex(new Uint8Array(derived)) };
}
function getCookie(request: Request, name: string) {
  return (request.headers.get('cookie') || '').split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1);
}
function safeAccount(id: string, data: any): Account {
  return { id, name: String(data.name || 'User'), mobile: String(data.mobile || ''), role: String(data.role || 'staff').trim().toLowerCase(), active: data.active !== false && data.active !== 0, driverId: data.driverId || null, labourId: data.labourId || null, companyId: data.companyId || null, pages: Array.isArray(data.pages) ? data.pages.map(String) : null };
}
// ---- Staff page access --------------------------------------------------
// Admin chooses which pages each Staff login can use (Settings -> Access).
// The server only lets Staff read and change the data those pages need.
const STAFF_PAGES = ['dashboard', 'entry', 'records', 'drivers', 'companies', 'labour', 'rate-cards', 'labour-shifts', 'summary', 'payments',
  'driver-submissions', 'delivery-blocks', 'driver-assignments', 'driver-performance', 'routes', 'labour-logs', 'invoices', 'export'];
const STAFF_DEFAULT_PAGES = ['dashboard', 'entry', 'records'];
// Lookup lists every Staff page needs to show names (no bank or pay details).
const STAFF_BASE_READ = ['settings', 'drivers', 'companies', 'days', 'rateCards', 'deliveryBlocks'];
const STAFF_PAGE_READ: Record<string, string[]> = {
  dashboard: ['driverSubmissions', 'labourLogs', 'labourShifts', 'labour'], entry: [], records: [], drivers: [], companies: ['labour'],
  labour: ['labour', 'labourShifts'], 'rate-cards': [], 'labour-shifts': ['labourShifts', 'labour'], summary: ['driverSubmissions'], payments: [],
  'driver-submissions': ['driverSubmissions', 'driverAssignments'], 'delivery-blocks': [], 'driver-assignments': ['driverAssignments'],
  'driver-performance': ['driverSubmissions', 'driverAssignments'], routes: ['routes', 'routePhotos'], 'labour-logs': ['labourLogs', 'labour', 'labourShifts'],
  invoices: ['invoices', 'labourShifts', 'labourLogs', 'labour'], export: ['labourShifts', 'labourLogs', 'labour', 'driverSubmissions'],
};
const STAFF_PAGE_WRITE: Record<string, string[]> = {
  entry: ['days', 'drivers'], records: ['days', 'drivers'], drivers: ['drivers'], companies: ['companies'], labour: ['labour', 'labourShifts'], 'rate-cards': ['rateCards'],
  'labour-shifts': ['labourShifts'], summary: ['days', 'driverSubmissions'], payments: ['days', 'drivers'], 'driver-submissions': ['driverSubmissions', 'days'],
  'delivery-blocks': ['deliveryBlocks'], 'driver-assignments': ['driverAssignments'], routes: ['routes', 'routePhotos'], 'labour-logs': ['labourLogs'], invoices: ['invoices', 'labourLogs'],
};
// Numbering counters Staff may bump in Settings (payment/labour/invoice refs).
const STAFF_SETTINGS_KEYS = ['nextPaymentNumber', 'nextLabourNumber', 'nextInvoiceNumber'];
const BANK_SETTINGS = /bank|bsb|account|abn|tfn/i;
function staffPages(account: Account) {
  const list = account.pages ? account.pages.filter((p) => STAFF_PAGES.includes(p)) : STAFF_DEFAULT_PAGES;
  return list;
}
function staffCanRead(account: Account, collection: string) {
  if (STAFF_BASE_READ.includes(collection)) return true;
  return staffPages(account).some((p) => (STAFF_PAGE_READ[p] || []).includes(collection) || (STAFF_PAGE_WRITE[p] || []).includes(collection));
}
// Driver and Labour app logins can be set up by Admin, Managers, and Staff who
// look after the Drivers / Labour page. Admin, Manager and Staff logins stay
// Admin-only.
function canManagePortalLogin(account: Account, role: unknown) {
  const r = String(role || '').trim().toLowerCase();
  if (account.role === 'admin') return true;
  if (r !== 'labour' && r !== 'driver') return false;
  if (account.role === 'manager') return true;
  if (account.role === 'staff') return staffPages(account).includes(r === 'labour' ? 'labour' : 'drivers');
  return false;
}
function staffCanWrite(account: Account, collection: string) {
  return staffPages(account).some((p) => (STAFF_PAGE_WRITE[p] || []).includes(collection));
}
async function readDoc(env: Env, collection: string, id: string) {
  const row = await env.DB.prepare('SELECT data_json FROM app_documents WHERE collection=? AND doc_id=?').bind(collection, id).first<{ data_json: string }>();
  if (!row) return null;
  try { return JSON.parse(row.data_json); } catch { return null; }
}
// ---- Route planner: reading parcel labels with AI ------------------------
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

// ---- Route planner: AI address helper ------------------------------------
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
// ---- General in-app AI helper ----------------------------------------------
const HELP_MODELS = ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-4-scout-17b-16e-instruct', '@cf/meta/llama-3.1-8b-instruct-fast'];
// Things the assistant can do for the user. The app only offers the ones the
// user's role can use, and every one is shown as a button the user must tap.
const HELP_ACTIONS = ['open_page', 'add_stop', 'mark_stop', 'reoptimise', 'fix_location', 'add_driver', 'clock_in', 'clock_out', 'start_work', 'finish_work'];
const HELP_PROMPT = `You are the built-in assistant of "UMA Management", a web app an Australian delivery/labour business uses every day.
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

// ---- Route planner: address lookup ---------------------------------------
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
  if (!env.GOOGLE_MAPS_API_KEY) return { error: 'Not in saved addresses', lookupInBrowser: true };
  const url = 'https://maps.googleapis.com/maps/api/geocode/json?region=au&components=country:AU&address=' + encodeURIComponent(address) + '&key=' + env.GOOGLE_MAPS_API_KEY;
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
async function currentAccount(request: Request, env: Env): Promise<Account | null> {
  const raw = getCookie(request, 'uma_shared');
  if (!raw) return null;
  let token = raw;
  try { token = decodeURIComponent(raw); } catch {}
  const tokenHash = await digest(token);
  const session = await env.DB.prepare(`SELECT s.staff_id FROM app_auth_sessions s JOIN app_auth_accounts a ON a.staff_id=s.staff_id WHERE s.token_hash=? AND s.expires_at>? AND a.active=1`).bind(tokenHash, now()).first<{ staff_id: string }>();
  if (!session) return null;
  const profile = await readDoc(env, 'staff', session.staff_id);
  if (!profile || profile.active === false || profile.active === 0) return null;
  return safeAccount(session.staff_id, profile);
}
function accountResponse(account: Account) { return { id: account.id, name: account.name, mobile: account.mobile, role: account.role, active: account.active, driverId: account.driverId, labourId: account.labourId, companyId: account.companyId, pages: account.role === 'staff' ? staffPages(account) : null }; }
async function createSession(request: Request, env: Env, account: Account) {
  const token = `${uid()}${uid()}`;
  const days = Math.min(30, Math.max(1, Number(env.SESSION_DAYS) || 7));
  const expires = new Date(Date.now() + days * 86400000).toISOString();
  await env.DB.prepare('INSERT INTO app_auth_sessions(token_hash,staff_id,expires_at,created_at) VALUES(?,?,?,?)').bind(await digest(token), account.id, expires, now()).run();
  return json({ user: accountResponse(account) }, 200, { 'set-cookie': `uma_shared=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${days * 86400}` });
}

async function listDocs(env: Env, collection: string): Promise<Array<{ id: string; data: any }>> {
  const result = await env.DB.prepare('SELECT doc_id,data_json FROM app_documents WHERE collection=? ORDER BY created_at ASC').bind(collection).all<{ doc_id: string; data_json: string }>();
  return (result.results || []).flatMap((row) => {
    try { return [{ id: row.doc_id, data: JSON.parse(row.data_json) }]; } catch { return []; }
  });
}
function visibleToAccount(collection: string, row: { id: string; data: any }, account: Account, ownDriver: any, ownLabour: any) {
  if (['admin', 'manager', 'staff'].includes(account.role)) {
    if (collection === 'staff' && account.role !== 'admin' && row.id !== account.id) return canManagePortalLogin(account, row.data?.role);
    if (collection === 'auditLog' && account.role !== 'admin') return false;
    if (account.role === 'staff') return staffCanRead(account, collection);
    return true;
  }
  if (collection === 'staff') return row.id === account.id;
  if (collection === 'settings') return true; // filtered by publicView()
  if (account.role === 'driver') {
    const driverId = account.driverId;
    if (collection === 'drivers') return row.id === driverId;
    if (collection === 'companies') return true;
    if (collection === 'driverSubmissions') return row.data.driverId === driverId;
    if (collection === 'driverAssignments') return row.data.driverId === driverId;
    if (collection === 'days') {
      const driverName = String(ownDriver?.name || account.name).trim().toLowerCase();
      const records = Array.isArray(row.data.records) ? row.data.records : [];
      const owned = records.filter((item: any) => String(item.driverName || item.driver_name || '').trim().toLowerCase() === driverName);
      return owned.length > 0;
    }
    if (collection === 'deliveryBlocks') return true;
    if (collection === 'routes' || collection === 'routePhotos') return row.data.driverId === driverId;
    return false;
  }
  if (account.role === 'labour') {
    const labourId = account.labourId;
    if (collection === 'labour') return row.id === labourId;
    if (collection === 'companies') return !!ownLabour?.companyId && row.id === ownLabour.companyId;
    if (collection === 'labourShifts') return row.data.labourId === labourId;
    if (collection === 'labourLogs') return row.data.labourId === labourId || String(row.data.mobile || '') === account.mobile;
    return false;
  }
  return false;
}
// Drivers and Labour may read only a few harmless Settings fields (never bank,
// ABN or rate details).
const PUBLIC_SETTINGS = ['businessName', 'failureReasons', 'routeDepotAddress'];
function publicView(collection: string, data: any, account: Account) {
  if (collection === 'settings' && account.role === 'staff') {
    // Staff never see bank/ABN details unless they look after invoices.
    if (staffPages(account).includes('invoices')) return data;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data || {})) if (!BANK_SETTINGS.test(k)) out[k] = v;
    return out;
  }
  if (collection !== 'settings' || ['admin', 'manager'].includes(account.role)) return data;
  const out: Record<string, unknown> = {};
  for (const k of PUBLIC_SETTINGS) if (data && k in data) out[k] = data[k];
  return out;
}
function canWrite(account: Account, collection: string, method: string) {
  const role = String(account.role || '').trim().toLowerCase();
  const target = String(collection || '').trim().toLowerCase();
  const verb = String(method || '').trim().toUpperCase();

  if (role === 'admin') return true;
  // Change history is append-only: everyone who makes a change records it.
  if (target === 'auditlog') return verb === 'POST';
  // Portal logins: checked against the login's role in the routes below.
  if (target === 'staff' && ['manager', 'staff'].includes(role)) return verb !== 'DELETE';
  if (role === 'manager') return true;
  if (role === 'staff') {
    if (target === 'settings') return ['PUT', 'PATCH'].includes(verb); // numbering counters only, see below
    const name = Array.from(COLLECTIONS).find((c) => c.toLowerCase() === target) || '';
    return staffCanWrite(account, name);
  }
  // Driver/Labour updates are permitted only for their own records; record
  // ownership is checked in the update route below.
  if (role === 'driver') return ['driversubmissions', 'routes', 'routephotos'].includes(target) && ['POST', 'PATCH', 'PUT'].includes(verb);
  if (role === 'labour') return ['labourlogs', 'labourshifts'].includes(target) && ['POST', 'PATCH', 'PUT'].includes(verb);
  return false;
}
async function saveDocument(env: Env, collection: string, id: string, data: any, mode: 'set' | 'update', account?: Account) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Document data must be an object.');
  const existing = mode === 'update' ? await readDoc(env, collection, id) : null;
  const incoming = { ...data };
  const pin = collection === 'staff' && Object.prototype.hasOwnProperty.call(incoming, 'pin') ? String(incoming.pin) : null;
  if (collection === 'staff' && pin !== null && !/^\d{4}$/.test(pin)) throw new Error('PIN must contain exactly 4 digits.');
  if (collection === 'staff' && mode === 'set' && pin === null) throw new Error('A new staff account requires a four-digit PIN.');
  if (collection === 'staff') delete incoming.pin;
  const merged = mode === 'update' ? { ...(existing || {}), ...incoming } : incoming;
  const timestamp = now();
  const createdAt = merged.createdAt || merged.created_at || existing?.createdAt || timestamp;
  const updatedAt = merged.updatedAt || timestamp;
  await env.DB.prepare(`INSERT INTO app_documents(collection,doc_id,data_json,created_at,updated_at) VALUES(?,?,?,?,?)
    ON CONFLICT(collection,doc_id) DO UPDATE SET data_json=excluded.data_json,updated_at=excluded.updated_at`).bind(collection, id, JSON.stringify(merged), createdAt, updatedAt).run();
  if (collection === 'staff') {
    const mobile = normalizeMobile(merged.mobile);
    const active = merged.active === false ? 0 : 1;
    if (pin !== null) {
      const hashed = await hashPin(pin);
      await env.DB.prepare(`INSERT INTO app_auth_accounts(staff_id,mobile_norm,pin_salt_hex,pin_hash_hex,active,failed_attempts,locked_until,created_at,updated_at) VALUES(?,?,?,?,?,0,NULL,?,?)
        ON CONFLICT(staff_id) DO UPDATE SET mobile_norm=excluded.mobile_norm,pin_salt_hex=excluded.pin_salt_hex,pin_hash_hex=excluded.pin_hash_hex,active=excluded.active,failed_attempts=0,locked_until=NULL,updated_at=excluded.updated_at`)
        .bind(id, mobile, hashed.salt, hashed.hash, active, createdAt, timestamp).run();
    } else {
      await env.DB.prepare('UPDATE app_auth_accounts SET mobile_norm=?,active=?,updated_at=? WHERE staff_id=?').bind(mobile, active, timestamp, id).run();
    }
    if (!active) await env.DB.prepare('DELETE FROM app_auth_sessions WHERE staff_id=?').bind(id).run();
  }
}

async function api(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (path === '/api/health' && method === 'GET') return json({ ok: true, service: 'UMA Management Shared D1', storage: 'd1' });
  if (path === '/api/auth/status' && method === 'GET') {
    const row = await env.DB.prepare('SELECT COUNT(*) AS count FROM app_auth_accounts WHERE active=1').first<{ count: number }>();
    return json({ hasAccounts: Number(row?.count || 0) > 0 });
  }
  if (path === '/api/auth/lookup' && method === 'POST') {
    const body = await jsonBody(request);
    const mobile = normalizeMobile(body?.mobile);
    if (mobile.length < 8 || mobile.length > 15) return fail('Enter a valid mobile number.');
    const result = await env.DB.prepare(`SELECT a.staff_id,d.data_json FROM app_auth_accounts a JOIN app_documents d ON d.collection='staff' AND d.doc_id=a.staff_id WHERE a.mobile_norm=? AND a.active=1`).bind(mobile).all<{ staff_id: string; data_json: string }>();
    const accounts: Account[] = [];
    for (const row of result.results || []) {
      try {
        const data = JSON.parse(row.data_json);
        if (data.active === false || data.active === 0) continue;
        accounts.push(safeAccount(row.staff_id, data));
      } catch {}
    }
    return json({ accounts });
  }
  if (path === '/api/auth/verify' && method === 'POST') {
    const body = await jsonBody(request);
    const id = String(body?.staffId || '');
    const pin = String(body?.pin || '');
    if (!id || !/^\d{4}$/.test(pin)) return fail('Enter your four-digit PIN.');
    const accountRow = await env.DB.prepare('SELECT pin_salt_hex,pin_hash_hex,active,failed_attempts,locked_until FROM app_auth_accounts WHERE staff_id=?').bind(id).first<{ pin_salt_hex: string; pin_hash_hex: string; active: number; failed_attempts: number; locked_until: string | null }>();
    if (!accountRow || accountRow.active !== 1) return fail('Incorrect PIN or inactive account.', 401);
    if (accountRow.locked_until && accountRow.locked_until > now()) return fail('Too many incorrect PIN attempts. Try again in 15 minutes.', 429);
    if (!await verifyPin(pin, accountRow.pin_salt_hex, accountRow.pin_hash_hex)) {
      const attempts = Number(accountRow.failed_attempts || 0) + 1;
      const lockedUntil = attempts >= 5 ? new Date(Date.now() + 15 * 60000).toISOString() : null;
      await env.DB.prepare('UPDATE app_auth_accounts SET failed_attempts=?,locked_until=?,updated_at=? WHERE staff_id=?').bind(lockedUntil ? 0 : attempts, lockedUntil, now(), id).run();
      return fail(lockedUntil ? 'Too many incorrect PIN attempts. Try again in 15 minutes.' : 'Incorrect PIN.', lockedUntil ? 429 : 401);
    }
    await env.DB.prepare('UPDATE app_auth_accounts SET failed_attempts=0,locked_until=NULL,updated_at=? WHERE staff_id=?').bind(now(), id).run();
    const profile = await readDoc(env, 'staff', id);
    if (!profile || profile.active === false) return fail('This account is inactive. Contact your administrator.', 403);
    return createSession(request, env, safeAccount(id, profile));
  }
  if (path === '/api/auth/me' && method === 'GET') {
    const account = await currentAccount(request, env);
    return account ? json({ user: accountResponse(account) }) : fail('Sign in required.', 401);
  }
  if (path === '/api/auth/logout' && method === 'POST') {
    const raw = getCookie(request, 'uma_shared');
    if (raw) {
      let token = raw; try { token = decodeURIComponent(raw); } catch {}
      await env.DB.prepare('DELETE FROM app_auth_sessions WHERE token_hash=?').bind(await digest(token)).run();
    }
    return json({ ok: true }, 200, { 'set-cookie': 'uma_shared=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0' });
  }
  if (path === '/api/auth/signup' && method === 'POST') {
    const count = await env.DB.prepare('SELECT COUNT(*) AS count FROM app_auth_accounts').first<{ count: number }>();
    if (Number(count?.count || 0) > 0) return fail('Initial account setup is already complete.', 409);
    const body = await jsonBody(request);
    const name = String(body?.name || '').trim();
    const mobile = normalizeMobile(body?.mobile);
    const pin = String(body?.pin || '');
    if (!name || mobile.length < 8 || mobile.length > 15 || !/^\d{4}$/.test(pin)) return fail('Enter a name, valid mobile number and four-digit PIN.');
    const id = uid(), hashed = await hashPin(pin), createdAt = now();
    const profile = { name, mobile, role: 'admin', active: true, createdAt };
    await env.DB.batch([
      env.DB.prepare('INSERT INTO app_documents(collection,doc_id,data_json,created_at,updated_at) VALUES(?,?,?,?,?)').bind('staff', id, JSON.stringify(profile), createdAt, createdAt),
      env.DB.prepare('INSERT INTO app_auth_accounts(staff_id,mobile_norm,pin_salt_hex,pin_hash_hex,active,failed_attempts,locked_until,created_at,updated_at) VALUES(?,?,?,?,1,0,NULL,?,?)').bind(id, mobile, hashed.salt, hashed.hash, createdAt, createdAt)
    ]);
    return createSession(request, env, safeAccount(id, profile));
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
    if (!env.AI) return fail('Photo reading is not switched on yet (Workers AI binding missing).', 503);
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
    if (!env.AI) return fail('Picture reading is not switched on yet (Workers AI binding missing).', 503);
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
    if (!env.AI) return fail('AI is not switched on yet (Workers AI binding missing).', 503);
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
    if (!env.AI) return fail('AI is not switched on yet (Workers AI binding missing).', 503);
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
  const account = await currentAccount(request, env);
  if (!account) return fail('Sign in required.', 401);
  const ownDriver = account.driverId ? await readDoc(env, 'drivers', account.driverId) : null;
  const ownLabour = account.labourId ? await readDoc(env, 'labour', account.labourId) : null;

  if (method === 'GET' && !id) {
    const rows = await listDocs(env, collection);
    const visible = rows.filter((row) => visibleToAccount(collection, row, account, ownDriver, ownLabour));
    return json({ docs: visible.map((row) => ({ id: row.id, data: publicView(collection, row.data, account) })) });
  }
  if (method === 'GET' && id) {
    const data = await readDoc(env, collection, id);
    if (!data || !visibleToAccount(collection, { id, data }, account, ownDriver, ownLabour)) return json({ id, exists: false, data: null });
    return json({ id, exists: true, data: publicView(collection, data, account) });
  }
  if (method === 'POST' && !id) {
    if (!canWrite(account, collection, method)) return fail('You do not have permission to create this record.', 403);
    const body = await jsonBody(request);
    const newId = String(body?.id || uid());
    if (collection === 'staff' && !canManagePortalLogin(account, body?.role)) return fail('Only Admin can create Admin, Manager or Staff logins.', 403);
    if (collection === 'staff' && account.role !== 'admin') delete body.pages;
    if (collection === 'auditLog') { body.changedBy = account.name; body.changedById = account.id; body.changedAt = now(); }
    if (account.role === 'driver' && collection !== 'auditLog' && body?.driverId !== account.driverId) return fail('Submission does not belong to this Driver account.', 403);
    if (account.role === 'labour' && collection !== 'auditLog' && body?.labourId !== account.labourId) return fail('Record does not belong to this Labour account.', 403);
    if (account.role === 'labour' && collection === 'labourLogs' && body?.clockInAt) {
      const siteError = await labourSiteError(env, String(ownLabour?.companyId || body?.companyId || ''), body?.clockInLocation, 'clock in');
      if (siteError) return fail(siteError, 403);
    }
    try { await saveDocument(env, collection, newId, body, 'set', account); }
    catch (error) { return fail(error instanceof Error ? error.message : 'Could not save record.'); }
    return json({ id: newId }, 201);
  }
  if ((method === 'PUT' || method === 'PATCH') && id) {
    if (!canWrite(account, collection, method)) {
      console.warn('UMA write permission denied', {
        staffId: account.id, role: account.role, collection, method, recordId: id
      });
      return fail('You do not have permission to update this record.', 403);
    }
    let body = await jsonBody(request);
    if (collection === 'staff' && account.role !== 'admin') {
      const target = await readDoc(env, 'staff', id);
      if (!target || !canManagePortalLogin(account, target.role) || (body?.role && String(body.role).toLowerCase() !== String(target.role).toLowerCase())) {
        return fail('Only Admin can change Admin, Manager or Staff logins.', 403);
      }
      delete body.pages; delete body.role;
    }
    if (account.role === 'staff' && collection === 'settings') {
      // Keep everything as it is; only the numbering counters can move.
      const existing = (await readDoc(env, 'settings', id)) || {};
      const next: Record<string, unknown> = { ...existing };
      for (const k of STAFF_SETTINGS_KEYS) if (body && Number.isFinite(Number(body[k])) && Number(body[k]) >= Number(existing[k] || 0)) next[k] = Number(body[k]);
      body = next;
    }
    if (String(account.role).trim().toLowerCase() === 'driver' && ['driverSubmissions', 'routes', 'routePhotos'].includes(collection)) {
      const existing = await readDoc(env, collection, id);
      if (!existing || existing.driverId !== account.driverId) return fail('Record does not belong to this Driver account.', 403);
      if (body?.driverId && body.driverId !== account.driverId) return fail('Record does not belong to this Driver account.', 403);
    }
    if (String(account.role).trim().toLowerCase() === 'labour') {
      if (!['labourLogs', 'labourShifts'].includes(collection)) return fail('Forbidden.', 403);
      const existing = await readDoc(env, collection, id);
      if (!existing || existing.labourId !== account.labourId) return fail('Record does not belong to this Labour account.', 403);
      if (body?.labourId && body.labourId !== account.labourId) return fail('Record does not belong to this Labour account.', 403);
      if (collection === 'labourLogs' && body?.clockOutAt) {
        const siteError = await labourSiteError(env, String(existing.companyId || ''), body?.clockOutLocation, 'clock out');
        if (siteError) return fail(siteError, 403);
      }
    }
    // PATCH is always partial. Some legacy Driver/Labour clients submit PUT
    // with partial fields too, so merge those safely while preserving PUT/set
    // behaviour for Admin/Manager/Staff document replacement flows.
    const role = String(account.role || '').trim().toLowerCase();
    const writeMode: 'set' | 'update' =
      method === 'PATCH' || (method === 'PUT' && ['driver', 'labour'].includes(role))
        ? 'update'
        : 'set';
    try { await saveDocument(env, collection, id, body, writeMode, account); }
    catch (error) { return fail(error instanceof Error ? error.message : 'Could not save record.'); }
    return json({ ok: true });
  }
  if (method === 'DELETE' && id) {
    if (!canWrite(account, collection, method)) return fail('You do not have permission to delete this record.', 403);

    if (collection === 'staff') {
      if (account.role !== 'admin') return fail('Only Admin can delete login accounts.', 403);
      if (id === account.id) return fail('You cannot delete your own login.', 409);
      const victim = await readDoc(env, 'staff', id);
      if (!victim) return fail('Account not found.', 404);
      if (String(victim.role || '').trim().toLowerCase() === 'admin' && victim.active !== false && victim.active !== 0) {
        const staffRows = await listDocs(env, 'staff');
        const activeAdmins = staffRows.filter((row) =>
          String(row.data?.role || '').trim().toLowerCase() === 'admin' &&
          row.data?.active !== false && row.data?.active !== 0
        );
        if (activeAdmins.length <= 1) return fail('Cannot delete the last active Admin account.', 409);
      }
    }

    if (collection === 'drivers') {
      if (account.role !== 'admin') return fail('Only Admin can delete Driver accounts.', 403);
      const profile = await readDoc(env, 'drivers', id);
      if (!profile) return fail('Driver account not found.', 404);
      const staffRows = await listDocs(env, 'staff');
      const linkedStaff = staffRows.filter((row) => String(row.data?.driverId || '') === id);
      const statements = [
        env.DB.prepare('DELETE FROM app_documents WHERE collection=? AND doc_id=?').bind('drivers', id),
        env.DB.prepare("DELETE FROM app_documents WHERE collection='driverAssignments' AND json_extract(data_json, '$.driverId')=? AND json_extract(data_json, '$.date')>=?").bind(id, now().slice(0, 10))
      ];
      for (const staff of linkedStaff) {
        statements.push(
          env.DB.prepare('DELETE FROM app_documents WHERE collection=? AND doc_id=?').bind('staff', staff.id),
          env.DB.prepare('DELETE FROM app_auth_accounts WHERE staff_id=?').bind(staff.id),
          env.DB.prepare('DELETE FROM app_auth_sessions WHERE staff_id=?').bind(staff.id)
        );
      }
      await env.DB.batch(statements);
      return json({ ok: true, revokedLogins: linkedStaff.length, historicalSubmissionsRetained: true });
    }

    if (collection === 'labour') {
      if (account.role !== 'admin') return fail('Only Admin can delete Labour accounts.', 403);
      const profile = await readDoc(env, 'labour', id);
      if (!profile) return fail('Labour account not found.', 404);
      const staffRows = await listDocs(env, 'staff');
      const linkedStaff = staffRows.filter((row) => String(row.data?.labourId || '') === id);
      const statements = [
        env.DB.prepare('DELETE FROM app_documents WHERE collection=? AND doc_id=?').bind('labour', id),
        env.DB.prepare("DELETE FROM app_documents WHERE collection='labourShifts' AND json_extract(data_json, '$.labourId')=? AND json_extract(data_json, '$.date')>=?").bind(id, now().slice(0, 10))
      ];
      for (const staff of linkedStaff) {
        statements.push(
          env.DB.prepare('DELETE FROM app_documents WHERE collection=? AND doc_id=?').bind('staff', staff.id),
          env.DB.prepare('DELETE FROM app_auth_accounts WHERE staff_id=?').bind(staff.id),
          env.DB.prepare('DELETE FROM app_auth_sessions WHERE staff_id=?').bind(staff.id)
        );
      }
      await env.DB.batch(statements);
      return json({ ok: true, revokedLogins: linkedStaff.length, historicalLogsRetained: true });
    }

    await env.DB.prepare('DELETE FROM app_documents WHERE collection=? AND doc_id=?').bind(collection, id).run();
    if (collection === 'staff') {
      await env.DB.prepare('DELETE FROM app_auth_accounts WHERE staff_id=?').bind(id).run();
      await env.DB.prepare('DELETE FROM app_auth_sessions WHERE staff_id=?').bind(id).run();
    }
    return json({ ok: true });
  }
  return fail('Method not allowed.', 405);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const url = new URL(request.url);
      if (url.pathname.startsWith('/api/')) return await api(request, env);
      return env.ASSETS.fetch(request);
    } catch (error) {
      console.error('UMA Worker error:', error);
      return fail('Server error. Please try again.', 500);
    }
  }
};
