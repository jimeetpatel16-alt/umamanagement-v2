// UMA Management web app.
//
// One page, routed by the URL hash. Every view renders from `state`, which is
// loaded from the server through a small document API (see makeRemoteDbShim).
// The server checks every permission again; what's hidden here is for tidiness.
(function () {
  'use strict';

  // Every request to our own API carries the app header (the server refuses
  // changes without it, which blocks cross-site attacks). If the server says
  // the session has ended, go back to the sign-in screen.
  const nativeFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    let sameOriginApi = false;
    try { const u = new URL(url, location.href); sameOriginApi = u.origin === location.origin && u.pathname.startsWith('/api/'); } catch (e) {}
    if (!sameOriginApi) return nativeFetch(input, init);
    const opts = Object.assign({ credentials: 'same-origin' }, init || {});
    const headers = new Headers(opts.headers || (typeof input !== 'string' && input.headers) || {});
    headers.set('x-requested-with', 'uma');
    opts.headers = headers;
    return nativeFetch(input, opts).then((res) => {
      const path = new URL(url, location.href).pathname;
      if (res.status === 401 && !path.startsWith('/api/auth/') && window.__umaOnSessionEnded) window.__umaOnSessionEnded();
      return res;
    });
  };

  // State
  const DEFAULT_SETTINGS = {
    businessName: 'The Big Box Group',
    prefixFormat: 'PAY-{NUMBER}',
    nextPaymentNumber: 1,
    labourPrefixFormat: 'LAB-{NUMBER}',
    nextLabourNumber: 1,
    invoicePrefixFormat: 'INV-{NUMBER}',
    nextInvoiceNumber: 1,
    // Used to resolve which rate-card tier applies to a set of hours worked:
    // hours beyond this on an otherwise-standard weekday go to the Overtime
    // tier; a shift starting inside the night window uses the Night tier;
    // a date in publicHolidays uses the Public Holiday tier regardless of
    // day-of-week. See computeHourBreakdown().
    overtimeThresholdHours: 8,
    nightShiftStart: '18:00',
    nightShiftEnd: '06:00',
    publicHolidays: [], // ['2026-12-25', ...] — managed on the Settings page
    // Delivery Performance - Start Work/Finish Work submission settings.
    submissionPrefixFormat: 'SUB-{NUMBER}',
    nextSubmissionNumber: 1,
    screenshotRequired: false,
    failureReasons: ['Customer unavailable', 'Wrong address', 'Access issue (gate/building)', 'Parcel damaged', 'Vehicle breakdown', 'Weather/traffic delay', 'Other'],
    blockPrefixFormat: 'BLK-{NUMBER}',
    nextBlockNumber: 1,
  };
  const VEHICLES = ['Car', 'Van', 'Other'];
  const STATUSES = ['Pending', 'Approved', 'Paid', 'Cancelled'];
  const RATE_TYPES = [{ value: 'fixed', label: 'Fixed rate per block' }, { value: 'per_parcel', label: 'Rate per parcel' }];

  const state = {
    db: null,
    downloads: null,
    sample: null,
    remoteDb: false,
    accountSetupRequired: false,
    staff: [],
    drivers: [],
    companies: [],
    settings: Object.assign({}, DEFAULT_SETTINGS),
    days: [], // [{date, records:[...]}] sorted asc
    session: null,
    route: 'dashboard',
    recordsFilter: null, // optional preset filter when navigating from another page
    entryRows: [], // working rows for the Daily Entry screen
    entryDate: todayStr(),
    entryMode: 'single', // 'single' | 'bulk' — which Daily Entry tab is showing
    bulkText: '',
    bulkRows: null, // null until parsed once; then an array of editable rows
    bulkBusy: false,
    bulkPicStatus: '',
    bulkError: '',
    driverSubmissions: [],
    // Labour roster - simple name/mobile/type/company roster with its own
    // mobile-number login, kept deliberately separate from Drivers (which
    // stays parcel/block-based, untouched).
    labour: [],
    labourShifts: [],
    labourLogs: [],
    invoices: [],
    // Versioned, effective-dated rate tiers per company + labour category
    // (see resolveRateCard()) - each doc is one immutable "version"; adding
    // a new one is how a rate change is recorded, which doubles as the rate
    // history/audit trail the Rate Cards page shows.
    rateCards: [],
    // Append-only record of manual pay/bill overrides (see 'labour-log-override').
    auditLog: [],
    // Delivery Performance - named routes/zones a driver can be assigned to,
    // and the day-by-day assignment linking a driver to one for a given date.
    deliveryBlocks: [],
    driverAssignments: [],
    // Route planner: one doc per uploaded run sheet (see viewDriverRoute()).
    routes: [],
  };

  const SESSION_KEY = 'driverpay_session';
  const VALID_ROLES = new Set(['admin', 'subadmin', 'manager', 'staff', 'payments', 'support', 'driver', 'labour']);

  // What the app remembers about the signed-in person (from the server's /api/auth/me).
  function sessionFromStaff(staffMember) {
    return {
      staffId: staffMember.id,
      name: staffMember.name || 'User',
      role: VALID_ROLES.has(String(staffMember.role || '').trim().toLowerCase()) ? String(staffMember.role).trim().toLowerCase() : 'staff',
      driverId: staffMember.driverId || null,
      labourId: staffMember.labourId || null,
      pages: Array.isArray(staffMember.pages) ? staffMember.pages.slice() : null,
      companyIds: Array.isArray(staffMember.companyIds) ? staffMember.companyIds.slice() : [],
      permissions: Array.isArray(staffMember.permissions) ? staffMember.permissions.slice() : null,
      email: staffMember.email || '',
      username: staffMember.username || '',
      mobile: staffMember.mobile || '',
      subcontractorName: staffMember.subcontractorName || '',
      mfaEnabled: !!staffMember.mfaEnabled,
      mfaMethod: staffMember.mfaMethod || 'email',
      kind: staffMember.kind || staffMember.role || '',
      recoveryCodesLeft: Number(staffMember.recoveryCodesLeft) || 0,
      hasPassword: !!staffMember.hasPassword,
      idleMinutes: Number(staffMember.idleMinutes) || 0,
    };
  }
  // Sub-Admin and Main Admin permission check (server enforces the same).
  // Sub-contractors can look but not change anything. The server enforces this;
  // the app also hides the buttons so they aren't offered.
  function isViewOnly() { return !!(state.session && state.session.kind === 'subcontractor'); }
  const VIEW_ONLY_BLOCKED = /^(assignment-(add|remove)|block-(add|edit|deactivate)|bulk-|company-(add|edit|edit-contact|deactivate|reactivate|manage-rates|registration-link|use-my-location)|doc-(approve|reject|delete)|driver-(add|edit|deactivate|reactivate|delete-account|grant-login|sub-approve|sub-reject)|drv-action|rec-(bulk-|del|dup|edit|select)|route-(stop|reorder|replan|reverse|archive|draft|photo-(start|use|remove|drop|retry)|ai-fix|pin|unmatched|pkg)|pin-|pod-|staff-|entry-|invoice-|labour-|shift-|rate-card-|onb-)/;
  const VIEW_ONLY_CHANGES = /^(rec-status|doc-file|bulk-|entry-|route-(add|photo|file|start|finish)|driver-screenshot|driver-finish|edit-modal|company-(rate|type)|shift-(labour|recalc)|rate-card-company-change|ai-fix)/;
  function hideViewOnlyButtons(root) {
    if (!isViewOnly() || !root) return;
    root.querySelectorAll('[data-action]').forEach((b) => {
      if (VIEW_ONLY_BLOCKED.test(b.dataset.action)) b.hidden = true;
      else if (b.dataset.action === 'nav' && b.dataset.route && !b.closest('#sidebar, #mobilenav') && !roleAllowed(b.dataset.route.split('/')[0], state.session.role)) b.hidden = true;
    });
    root.querySelectorAll('[data-onchange]').forEach((el) => { if (VIEW_ONLY_CHANGES.test(el.dataset.onchange)) el.disabled = true; });
  }
  function hasPerm(p) {
    const s = state.session;
    if (!s) return false;
    if (s.role === 'subadmin' || s.role === 'admin') {
      if (!Array.isArray(s.permissions)) return s.role === 'admin';
      // Seeing records only needs the view permission; managing them includes seeing them.
      if (p === 'records.view') return s.permissions.includes('records.view') || s.permissions.includes('records.manage');
      return s.permissions.includes(p);
    }
    return false;
  }

  function persistSession(session) {
    try { localStorage.setItem(SESSION_KEY, JSON.stringify(session)); } catch (e) {
      console.warn('UMA could not persist the current session in this browser.', e);
    }
  }

  function clearPersistedSession() {
    try { localStorage.removeItem(SESSION_KEY); } catch (e) {
      console.warn('UMA could not clear the saved session in this browser.', e);
    }
  }

  // Helpers
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function todayStr() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function fmtMoney(n) {
    n = Number(n) || 0;
    const neg = n < 0;
    const s = '$' + Math.abs(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return neg ? '-' + s : s;
  }
  function fmtDateHuman(dateStr) {
    if (!dateStr) return '';
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    return dt.toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  }
  function genId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  function companyByName(name) { return state.companies.find((c) => c.name === name); }
  const VEHICLE_RATE_FIELD = { Car: 'carRate', Van: 'vanRate', Other: 'otherRate' };
  function companyVehicleRate(company, vehicle) {
    if (!company) return 0;
    const field = VEHICLE_RATE_FIELD[vehicle] || 'otherRate';
    return Number(company[field]) || 0;
  }
  function computeBaseRate(companyName, vehicle, parcels) {
    const c = companyByName(companyName);
    if (!c) return 0;
    const rate = companyVehicleRate(c, vehicle || 'Car');
    if (c.rateType === 'per_parcel') return rate * (Number(parcels) || 0);
    return rate;
  }
  const VEHICLE_CHARGE_FIELD = { Car: 'chargeCarRate', Van: 'chargeVanRate', Other: 'chargeOtherRate' };
  function hasChargeRates(c) { return !!c && (c.type === 'labour' ? companyBillRate(c) > 0 : ['chargeCarRate', 'chargeVanRate', 'chargeOtherRate'].some((k) => Number(c[k]) > 0)); }
  // What the company is billed for one record. A record saved after the rate
  // was set keeps the amount it was saved with, so later rate changes don't
  // rewrite old invoices or profit.
  function computeCharge(companyName, vehicle, parcels) {
    const c = companyByName(companyName);
    if (!c) return 0;
    const rate = Number(c[VEHICLE_CHARGE_FIELD[vehicle] || 'chargeOtherRate']) || 0;
    return Math.round((c.rateType === 'per_parcel' ? rate * (Number(parcels) || 0) : rate) * 100) / 100;
  }
  function recordCharge(rec) {
    if (rec.charge != null && rec.charge !== '') return Number(rec.charge) || 0;
    return computeCharge(rec.companyName, rec.vehicle || 'Car', rec.parcels);
  }
  function finalPay(rec) { return (Number(rec.baseRate) || 0) + (Number(rec.bonus) || 0) + (Number(rec.adjustment) || 0); }
  function formatPrefix(fmt, number, dateStr) {
    const padded = String(number).padStart(4, '0');
    return (fmt || 'PAY-{NUMBER}').replace('{NUMBER}', padded).replace('{DATE}', (dateStr || '').replace(/-/g, ''));
  }
  function startOfWeek(d) { const dt = new Date(d); const day = (dt.getDay() + 6) % 7; dt.setDate(dt.getDate() - day); dt.setHours(0, 0, 0, 0); return dt; }
  function toDateStr(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }

  function getDay(date) { return state.days.find((d) => d.date === date); }
  // A record belongs to a company if it carries that company's id, or its name
  // matches (ignoring capitals and spaces), so older and renamed records still count.
  const coName = (v) => String(v == null ? '' : v).trim().toLowerCase();
  function sameCompany(rec, company) {
    if (!rec || !company) return false;
    if (rec.companyId && rec.companyId === company.id) return true;
    return !!coName(rec.companyName) && coName(rec.companyName) === coName(company.name);
  }
  function allRecordsFlat() {
    const out = [];
    state.days.forEach((day) => day.records.forEach((rec) => out.push(Object.assign({ date: day.date }, rec))));
    return out;
  }
  // Rendering thousands of table rows on every keystroke/checkbox click (each
  // re-renders the whole view) is the main thing that makes this app feel
  // slow once a business has months of history - capRows() caps what actually
  // gets built into HTML while still reporting the true total, so a page with
  // no narrowing filter applied stays fast; adding a date/status/driver filter
  // (which is what these pages already have) narrows below the cap.
  const ROW_RENDER_CAP = 200;
  function capRows(rows, limit) {
    limit = limit || ROW_RENDER_CAP;
    if (rows.length <= limit) return { shown: rows, total: rows.length, capped: false };
    return { shown: rows.slice(0, limit), total: rows.length, capped: true };
  }
  function capNoticeHtml(cap) {
    if (!cap.capped) return '';
    return `<p class="helptext" style="margin-bottom:10px;">Showing the latest ${cap.shown.length} of ${cap.total} — narrow with the filters above to see the rest.</p>`;
  }
  function activeDrivers() { return state.drivers.filter((d) => d.active !== false); }
  function activeCompanies() { return state.companies.filter((c) => c.active !== false); }
  // Daily Entry / Bulk Add / Driver Submissions only ever deal with delivery
  // work, so their company pickers are scoped to "Delivery Contract" type
  // companies - a "Labour" type company never shows up there.
  function activeDeliveryCompanies() { return state.companies.filter((c) => c.active !== false && (c.type || 'delivery') === 'delivery'); }
  function driverByName(name) { return state.drivers.find((d) => d.name === name); }
  // Case/whitespace-insensitive lookup - used when a driver's name is typed freehand
  // (Daily Entry, Record edit) so "john" matches an existing "John" instead of
  // quietly creating a duplicate driver.
  function driverByNameLoose(name) {
    const n = (name || '').trim().toLowerCase();
    if (!n) return null;
    return state.drivers.find((d) => d.name.trim().toLowerCase() === n) || null;
  }

  // Talks to /api/data. Same shape as the Firestore-style calls the views use
  // (collection().get(), doc().set() and so on), so the views don't care.
  function makeRemoteDbShim() {
    async function request(path, options) {
      const response = await fetch(path, Object.assign({
        credentials: 'same-origin', cache: 'no-store',
        headers: { 'content-type': 'application/json' }
      }, options || {}));
      let body = {};
      try { body = await response.json(); } catch (e) {}
      if (!response.ok) throw new Error(body.error || `Cloud database request failed (${response.status}).`);
      return body;
    }
    function makeDocRef(path) {
      const parts = path.split('/');
      const collection = parts[0], id = parts.slice(1).join('/');
      const url = `/api/data/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`;
      return {
        id, path,
        async get() {
          const result = await request(url);
          return { id, exists: !!result.exists, data: () => result.data };
        },
        async set(data) { await request(url, { method: 'PUT', body: JSON.stringify(data) }); },
        async update(data) { await request(url, { method: 'PATCH', body: JSON.stringify(data) }); },
        async delete() { await request(url, { method: 'DELETE' }); },
        collection(sub) { return makeCollRef(`${path}/${sub}`); }
      };
    }
    function makeCollRef(path) {
      const collection = path.split('/')[0];
      const url = `/api/data/${encodeURIComponent(collection)}`;
      return {
        path,
        doc(id) { return makeDocRef(`${collection}/${id || genId()}`); },
        async add(data) {
          const result = await request(url, { method: 'POST', body: JSON.stringify(data) });
          return makeDocRef(`${collection}/${result.id}`);
        },
        async get() {
          const result = await request(url);
          return { docs: (result.docs || []).map((row) => ({ id: row.id, exists: true, data: () => row.data })) };
        },
        where() { return this; }, orderBy() { return this; }, limit() { return this; }
      };
    }
    return {
      doc: makeDocRef,
      collection: makeCollRef,
      async authStatus() { return request('/api/auth/status'); },
      async authMe() { return request('/api/auth/me'); },
      async authLogout() { return request('/api/auth/logout', { method: 'POST', body: '{}' }); },
      async authUsers() { return (await request('/api/users')).users || []; }
    };
  }

  // DB access
  async function initDb() {
    state.db = null;
    state.remoteDb = false;
    try {
      const response = await fetch('/api/health', { credentials: 'same-origin', cache: 'no-store' });
      const health = response.ok ? await response.json() : null;
      if (health && health.shared === true) {
        state.db = makeRemoteDbShim();
        state.remoteDb = true;
      }
    } catch (e) { /* offline: boot() shows the "can't reach the server" screen */ }
  }
  async function loadSettings() {
    const snap = await state.db.doc('settings/config').get();
    state.settings = snap.exists ? Object.assign({}, DEFAULT_SETTINGS, snap.data()) : Object.assign({}, DEFAULT_SETTINGS);
    if (!snap.exists && (!state.remoteDb || (state.session && state.session.role === 'admin'))) await state.db.doc('settings/config').set(state.settings);
  }
  async function loadStaff() {
    const q = await state.db.collection('staff').get();
    state.staff = q.docs.map((d) => Object.assign({ id: d.id }, d.data()));
  }
  async function loadDrivers() {
    const q = await state.db.collection('drivers').get();
    state.drivers = q.docs.map((d) => Object.assign({ id: d.id }, d.data()));
    state.drivers.sort((a, b) => a.name.localeCompare(b.name));
  }
  async function loadCompanies() {
    const q = await state.db.collection('companies').get();
    state.companies = q.docs.map((d) => Object.assign({ id: d.id }, d.data()));
    state.companies.sort((a, b) => a.name.localeCompare(b.name));
  }
  async function loadDays() {
    const q = await state.db.collection('days').get();
    const days = q.docs.map((d) => d.data());
    days.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    state.days = days;
  }
  async function loadDriverSubmissions() { const q = await state.db.collection('driverSubmissions').get(); state.driverSubmissions = q.docs.map((d) => Object.assign({ id: d.id }, d.data())); }
  async function loadLabour() { const q = await state.db.collection('labour').get(); state.labour = q.docs.map((d) => Object.assign({ id: d.id }, d.data())); state.labour.sort((a, b) => (a.name || '').localeCompare(b.name || '')); }
  async function loadLabourShifts() { const q = await state.db.collection('labourShifts').get(); state.labourShifts = q.docs.map((d) => Object.assign({ id: d.id }, d.data())); state.labourShifts.sort((a, b) => (a.date || '').localeCompare(b.date || '')); }
  async function loadLabourLogs() { const q = await state.db.collection('labourLogs').get(); state.labourLogs = q.docs.map((d) => Object.assign({ id: d.id }, d.data())); }
  async function loadInvoices() { const q = await state.db.collection('invoices').get(); state.invoices = q.docs.map((d) => Object.assign({ id: d.id }, d.data())); }
  async function loadRateCards() {
    const q = await state.db.collection('rateCards').get();
    state.rateCards = q.docs.map((d) => Object.assign({ id: d.id }, d.data()));
    state.rateCards.sort((a, b) => (a.effectiveDate || '').localeCompare(b.effectiveDate || ''));
  }
  async function loadAuditLog() {
    const q = await state.db.collection('auditLog').get();
    state.auditLog = q.docs.map((d) => Object.assign({ id: d.id }, d.data()));
    state.auditLog.sort((a, b) => (b.changedAt || '').localeCompare(a.changedAt || ''));
  }
  async function loadDeliveryBlocks() {
    const q = await state.db.collection('deliveryBlocks').get();
    state.deliveryBlocks = q.docs.map((d) => Object.assign({ id: d.id }, d.data()));
    state.deliveryBlocks.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  }
  async function loadDriverAssignments() {
    const q = await state.db.collection('driverAssignments').get();
    state.driverAssignments = q.docs.map((d) => Object.assign({ id: d.id }, d.data()));
    state.driverAssignments.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  }
  async function loadAll() {
    await Promise.all([
      loadSettings(), loadStaff(), loadDrivers(), loadCompanies(), loadDays(),
      loadDriverSubmissions(), loadLabour(), loadLabourShifts(), loadLabourLogs(), loadInvoices(),
      loadRateCards(), loadAuditLog(), loadDeliveryBlocks(), loadDriverAssignments(), loadRoutes(),
    ]);
    if (state.session && state.session.role === 'driver') await loadOnboarding();
  }

  async function saveDay(date, records) {
    records.sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
    await state.db.doc('days/' + date).set({ date, records, updatedAt: new Date().toISOString() });
    await loadDays();
  }
  async function saveSettings(patch) {
    state.settings = Object.assign({}, state.settings, patch);
    await state.db.doc('settings/config').set(state.settings);
  }
  async function claimPaymentRef(dateStr) {
    const num = state.settings.nextPaymentNumber || 1;
    const ref = formatPrefix(state.settings.prefixFormat, num, dateStr);
    await saveSettings({ nextPaymentNumber: num + 1 });
    return ref;
  }
  async function claimLabourRef() {
    const num = state.settings.nextLabourNumber || 1;
    const ref = formatPrefix(state.settings.labourPrefixFormat, num, '');
    await saveSettings({ nextLabourNumber: num + 1 });
    return ref;
  }
  async function claimInvoiceRef(dateStr) {
    const num = state.settings.nextInvoiceNumber || 1;
    const ref = formatPrefix(state.settings.invoicePrefixFormat, num, dateStr);
    await saveSettings({ nextInvoiceNumber: num + 1 });
    return ref;
  }
  // Driver submission references must not update shared Admin settings.
  // Use the already-created submission document ID to make a stable unique
  // reference, while still respecting the Admin-configured prefix/date tokens.
  async function claimSubmissionRef(submissionId, dateStr) {
    const token = String(submissionId || genId())
      .replace(/[^a-z0-9]/gi, '')
      .slice(-8)
      .toUpperCase();
    const format = state.settings.submissionPrefixFormat || 'SUB-{NUMBER}';
    return String(format)
      .replace('{NUMBER}', token)
      .replace('{DATE}', String(dateStr || '').replace(/-/g, ''));
  }
  async function claimBlockRef() {
    const num = state.settings.nextBlockNumber || 1;
    const ref = formatPrefix(state.settings.blockPrefixFormat, num, '');
    await saveSettings({ nextBlockNumber: num + 1 });
    return ref;
  }
  // Mobile-number login helpers - every account (admin/staff/manager/driver/
  // labour) lives in the `staff` collection and logs in with its mobile
  // number + PIN, so a mobile number must be unique across every role.
  // Canonicalise Australian mobile numbers so the same account is found
  // whether a user types 04xx xxx xxx, +61 4xx xxx xxx, or 4xx xxx xxx.
  // Existing stored values are not rewritten; comparison happens on the fly.
  function normalizeMobile(m) {
    let digits = String(m == null ? '' : m).replace(/\D/g, '');
    // Accept common Australian input forms: 04..., 4..., +614..., 6104...
    if (digits.startsWith('0011')) digits = digits.slice(4);
    if (digits.startsWith('0061')) digits = digits.slice(2);
    if (digits.startsWith('6104') && digits.length === 12) digits = '04' + digits.slice(4);
    else if (digits.startsWith('61') && digits.length === 11) digits = '0' + digits.slice(2);
    if (digits.length === 9 && digits.startsWith('4')) digits = '0' + digits;
    return digits;
  }
  function mobileTaken(mobile, excludeStaffId) {
    const norm = normalizeMobile(mobile);
    if (!norm) return false;
    return state.staff.some((s) => s.id !== excludeStaffId && normalizeMobile(s.mobile) === norm);
  }

  // Toasts & modal
  function toast(msg, type) {
    const box = document.getElementById('toasts');
    const el = document.createElement('div');
    el.className = 'toast' + (type ? ' ' + type : '');
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => el.remove(), 3600);
  }
  function closeModal() { document.getElementById('modal-root').innerHTML = ''; }
  function openModal(innerHtml, opts) {
    opts = opts || {};
    const root = document.getElementById('modal-root');
    root.innerHTML = `<div class="modal-backdrop" data-action="modal-backdrop"><div class="modal ${opts.wide ? 'wide' : ''}" role="dialog" aria-modal="true">${innerHtml}</div></div>`;
    hideViewOnlyButtons(root);
  }
  function confirmDialog(message, opts) {
    opts = opts || {};
    return new Promise((resolve) => {
      openModal(`
        <div class="modal-head"><h3>${esc(opts.title || 'Please confirm')}</h3></div>
        <p style="margin-bottom:18px;color:var(--ink-2);">${message}</p>
        <div style="display:flex;gap:10px;justify-content:flex-end;">
          <button class="btn" data-action="confirm-no">Cancel</button>
          <button class="btn ${opts.danger ? 'btn-danger' : 'btn-primary'}" data-action="confirm-yes">${esc(opts.okLabel || 'Confirm')}</button>
        </div>
      `);
      window.__confirmResolve = (v) => {
        if (!window.__confirmResolve) return;
        window.__confirmResolve = null;
        closeModal();
        resolve(Boolean(v));
      };
    });
  }

  // Navigation
  // `roles` is an explicit allowlist of session roles that may see/use this
  // route - replaces the old `adminOnly` boolean so both the sidebar link
  // AND direct hash navigation (see renderView below) are governed by the
  // same data, for every role including 'driver' and 'labour'.
  const NAV = [
    { id: 'dashboard', group: 'Day to day', label: 'Dashboard', roles: ['admin', 'manager', 'staff', 'subadmin'] },
    { id: 'entry', group: 'Day to day', label: 'Daily entry', roles: ['admin', 'manager', 'staff', 'subadmin'], perm: 'records.manage' },
    { id: 'records', group: 'Day to day', label: 'Records', roles: ['admin', 'manager', 'staff', 'subadmin'], perm: 'records.view' },
    { id: 'routes', group: 'Day to day', label: 'Routes', roles: ['admin', 'manager', 'subadmin'], perm: 'drivers.view' },
    { id: 'live-map', group: 'Day to day', label: 'Live map', roles: ['admin', 'manager', 'subadmin'], perm: 'drivers.view' },
    { id: 'export', group: 'Day to day', label: 'Excel export', roles: ['admin', 'manager', 'staff'] },
    { id: 'drivers', group: 'Drivers', label: 'Drivers', roles: ['admin', 'manager', 'subadmin'], perm: 'drivers.view' },
    { id: 'applications', group: 'Drivers', label: 'Onboarding', roles: ['admin', 'manager', 'subadmin'], perm: 'drivers.view' },
    { id: 'driver-invites', group: 'Drivers', label: 'Invite drivers', roles: ['admin', 'manager', 'subadmin', 'staff', 'support'] },
    { id: 'documents', group: 'Drivers', label: 'Documents', roles: ['admin', 'manager', 'subadmin'], perm: 'drivers.view' },
    { id: 'driver-review', group: 'Drivers', label: 'Driver', roles: ['admin', 'manager', 'subadmin'], perm: 'drivers.view', hidden: true },
    { id: 'driver-submissions', group: 'Drivers', label: 'Submissions', roles: ['admin', 'manager', 'subadmin'], perm: 'records.view' },
    { id: 'delivery-blocks', group: 'Drivers', label: 'Blocks', roles: ['admin', 'manager', 'subadmin'], perm: 'records.manage' },
    { id: 'labour', group: 'Labour', label: 'Labour', roles: ['admin', 'manager'] },
    { id: 'labour-shifts', group: 'Labour', label: 'Shifts', roles: ['admin', 'manager'] },
    { id: 'labour-logs', group: 'Labour', label: 'Labour logs', roles: ['admin', 'manager'] },
    { id: 'hiring-calls', group: 'Hiring', label: 'Hiring calls', roles: ['admin', 'support'] },
    { id: 'rate-cards', group: 'Money', label: 'Rate cards', roles: ['admin', 'manager'] },
    { id: 'summary', group: 'Money', label: 'Driver summary', roles: ['admin', 'manager', 'staff', 'subadmin'], perm: 'records.view' },
    { id: 'invoices', group: 'Money', label: 'Invoices', roles: ['admin', 'manager'] },
    { id: 'pay-run', group: 'Money', label: 'Pay run', roles: ['admin', 'subadmin', 'payments'] },
    // Payment sheets are no longer in the menu: the payments team works from the Pay run.
    { id: 'payment-sheets', group: 'Money', label: 'Payment sheets', roles: ['admin', 'subadmin', 'payments'], hidden: true },
    { id: 'companies', group: 'Admin', label: 'Companies', roles: ['admin', 'manager', 'subadmin'] },
    { id: 'activity', group: 'Admin', label: 'Activity log', roles: ['admin', 'manager', 'subadmin'] },
    { id: 'enquiries', group: 'Admin', label: 'Website enquiries', roles: ['admin'] },
    { id: 'users', group: 'Admin', label: 'Users and access', roles: ['admin'], perm: 'users.manage' },
    { id: 'settings', group: 'Admin', label: 'Settings', roles: ['admin'], perm: 'settings.manage' },
    { id: 'onboarding', label: 'My application', roles: ['driver'] },
    { id: 'driver-route', label: 'Route', roles: ['driver'] },
    { id: 'driver-submit', label: "Today's deliveries", roles: ['driver'] },
    { id: 'driver-my-history', label: 'My submissions', roles: ['driver'] },
    { id: 'labour-log', label: 'Today', roles: ['labour'] },
    { id: 'labour-my-shifts', label: 'My shifts', roles: ['labour'] },
    { id: 'labour-my-history', label: 'My logs', roles: ['labour'] },
    { id: 'my-payslips', label: 'My pay slips', roles: ['driver', 'labour'] },
    { id: 'account', label: 'My account', roles: ['admin', 'manager', 'staff', 'subadmin', 'payments', 'support', 'driver', 'labour'], hidden: true },
  ];

  // Icons beside the menu section headings, so each section is easy to spot.
  const NAV_GROUP_ICONS = {
    'Day to day': '<svg class="nav-group-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>',
    'Drivers': '<svg class="nav-group-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7h11v9H3zM14 10h4l3 3v3h-7z"/><circle cx="7" cy="17.5" r="1.8"/><circle cx="17" cy="17.5" r="1.8"/></svg>',
    'Labour': '<svg class="nav-group-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3.2"/><path d="M3 20a6 6 0 0 1 12 0"/><circle cx="17" cy="9" r="2.6"/><path d="M16 14.2a5 5 0 0 1 5.5 5.8"/></svg>',
    'Hiring': '<svg class="nav-group-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2z"/></svg>',
    'Money': '<svg class="nav-group-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v18M16.5 7.5C16 6 14.3 5 12 5c-2.8 0-4.5 1.4-4.5 3.3 0 4.4 9 2.4 9 7 0 1.9-1.8 3.4-4.5 3.4-2.5 0-4.3-1.1-4.8-2.8"/></svg>',
    'Admin': '<svg class="nav-group-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  };
  function isAdmin() { return state.session && state.session.role === 'admin'; }
  function isManager() { return state.session && state.session.role === 'manager'; }
  function isDriverRole() { return state.session && state.session.role === 'driver'; }
  function isAdminOrManager() { return isAdmin() || isManager(); }
  function currentDriverId() { return state.session ? state.session.driverId || null : null; }
  function currentLabourId() { return state.session ? state.session.labourId || null : null; }
  // Which pages a role can open. Used for the menu and for typed-in URLs.
  // Staff only get the pages an admin ticked for them (Settings > Access),
  // or the starter set if nothing has been saved. The server checks the same list.
  const STAFF_PAGES = ['dashboard', 'entry', 'records', 'drivers', 'companies', 'labour', 'rate-cards', 'labour-shifts', 'summary',
    'driver-submissions', 'delivery-blocks', 'routes', 'labour-logs', 'invoices', 'export'];
  // Pages folded into another; access saved before the change carries over.
  const MERGED_PAGES = { payments: 'records', 'driver-assignments': 'delivery-blocks', 'driver-performance': 'summary' };
  const MOVED_ROUTES = MERGED_PAGES;
  const STAFF_DEFAULT_PAGES = ['dashboard', 'entry', 'records'];
  function staffPageList(pages) {
    if (!Array.isArray(pages)) return STAFF_DEFAULT_PAGES.slice();
    return [...new Set(pages.map((p) => MERGED_PAGES[p] || p))].filter((p) => STAFF_PAGES.includes(p));
  }
  function roleAllowed(route, role) {
    const nav = NAV.find((n) => n.id === route);
    if (!nav || !nav.roles) return true;
    if (route === 'account') return !!role;
    if ((route === 'payment-sheets' || route === 'pay-run' || route === 'driver-invites') && isViewOnly()) return false;
    if (role === 'driver' && !driverCanWork() && route !== 'onboarding') return false;
    if (role === 'staff') return route === 'driver-invites' || staffPageList(state.session && state.session.pages).includes(route);
    if (!nav.roles.includes(role)) return false;
    if (nav.perm && (role === 'subadmin' || role === 'admin')) return role === 'admin' && !(nav.perm in ADMIN_PERMS_LIST) ? true : hasPerm(nav.perm);
    return true;
  }
  const ADMIN_PERMS_LIST = { 'users.manage': 1, 'settings.manage': 1, 'finance.view': 1 };
  function homeRoute(role) {
    if (role === 'driver') return driverCanWork() ? 'driver-submit' : 'onboarding';
    if (role === 'labour') return 'labour-log';
    if (role === 'support') return 'hiring-calls';
    const first = NAV.find((n) => VIEWS[n.id] && roleAllowed(n.id, role));
    return first ? first.id : 'dashboard';
  }

  function navHtml() {
    const role = state.session ? state.session.role : null;
    const current = String(state.route || '').split('/')[0];
    const link = (n) => {
      const active = current === n.id || (current === 'driver-review' && n.id === 'applications');
      const label = n.id === 'onboarding' && driverCanWork() ? 'My profile and documents' : n.label;
      return `<button class="nav-link${active ? ' active' : ''}" data-action="nav" data-route="${n.id}"${active ? ' aria-current="page"' : ''}>${esc(label)}</button>`;
    };
    const items = NAV.filter((n) => !n.hidden && roleAllowed(n.id, role));
    // Drivers and labour only see a handful of pages, so they get a flat list.
    if (!items.some((n) => n.group)) return items.map(link).join('');
    const groups = [];
    for (const n of items) {
      const name = n.group || '';
      let g = groups.find((x) => x.name === name);
      if (!g) groups.push(g = { name, items: [] });
      g.items.push(n);
    }
    return groups.map((g) => `<div class="nav-group">${g.name && groups.length > 1 ? `<div class="nav-group-title">${NAV_GROUP_ICONS[g.name] || ''}<span>${esc(g.name)}</span></div>` : ''}${g.items.map(link).join('')}</div>`).join('');
  }

  function renderSidebar() {
    const sb = document.getElementById('sidebar');
    sb.innerHTML = `
      <div class="brand"><img class="brand-logo" src="brand/big-box-group-logo-white.svg" alt="${esc(state.settings.businessName || 'The Big Box Group')}" width="168" height="49">${state.session ? bellButton('bell-side') : ''}</div>
      ${navHtml()}
      <div id="staffbox">
        <button class="staffbox-me" data-action="nav" data-route="account" title="My account">
          <span class="avatar">${esc((state.session && state.session.name || '?').slice(0, 2).toUpperCase())}</span>
          <span class="who">
            <span class="name">${esc(state.session ? state.session.name : '')}</span>
            <span class="role">${esc(state.session ? roleLabel(state.session.kind || state.session.role) + (state.session.subcontractorName ? ', ' + state.session.subcontractorName : '') : '')}</span>
          </span>
        </button>
        <button data-action="switch-user">Sign out</button>
      </div>
    `;
    const mn = document.getElementById('mobilenav');
    mn.innerHTML = sb.innerHTML;
    const slot = document.getElementById('topbar-actions');
    if (slot) slot.innerHTML = state.session ? bellButton('bell-top') : '';
  }

  function setRoute(route) {
    state.route = route;
    location.hash = route;
    renderSidebar();
    renderView();
    document.getElementById('mobilenav').classList.add('hidden');
    document.getElementById('drawer-backdrop').classList.add('hidden');
  }

  // View: Dashboard
  function rangeStats(fromStr, toStr) {
    let jobs = 0, car = 0, van = 0, other = 0, pay = 0, driversSet = new Set();
    state.days.forEach((day) => {
      if (day.date < fromStr || day.date > toStr) return;
      day.records.forEach((rec) => {
        jobs++;
        if (rec.vehicle === 'Car') car++; else if (rec.vehicle === 'Van') van++; else other++;
        pay += finalPay(rec);
        driversSet.add(rec.driverName);
      });
    });
    return { jobs, car, van, other, pay, drivers: driversSet.size };
  }

  function companyRangeStats(fromStr, toStr) {
    const byCompany = {};
    state.days.forEach((day) => {
      if (day.date < fromStr || day.date > toStr) return;
      day.records.forEach((rec) => {
        const key = rec.companyName || '(No company)';
        const s = byCompany[key] || { name: key, jobs: 0, car: 0, van: 0, pay: 0 };
        s.jobs++; if (rec.vehicle === 'Car') s.car++; else if (rec.vehicle === 'Van') s.van++;
        s.pay += finalPay(rec);
        byCompany[key] = s;
      });
    });
    return Object.values(byCompany).sort((a, b) => b.pay - a.pay);
  }

  const dashboardUi = { range: 'today', from: '', to: '' };
  function dashboardRange() {
    const today = todayStr();
    if (dashboardUi.range === 'today') return { from: today, to: today };
    if (dashboardUi.range === 'week') return { from: toDateStr(startOfWeek(new Date())), to: today };
    if (dashboardUi.range === 'month') { const n = new Date(); return { from: n.getFullYear() + '-' + String(n.getMonth() + 1).padStart(2, '0') + '-01', to: today }; }
    return { from: dashboardUi.from || today, to: dashboardUi.to || today };
  }

  // Cost visibility (Employment Hero-style): rostered/estimated labour cost
  // vs the actual cost of approved hours, plus the resulting margin (bill
  // rate charged to the company vs pay rate paid to the worker).
  function labourCostStats(from, to) {
    const shiftsInRange = state.labourShifts.filter((s) => s.date >= from && s.date <= to);
    const estBillCost = shiftsInRange.reduce((sum, s) => sum + (Number(s.estBillCost) || 0), 0);
    const estPayCost = shiftsInRange.reduce((sum, s) => sum + (Number(s.estPayCost) || 0), 0);
    const logsInRange = state.labourLogs.filter((g) => g.date >= from && g.date <= to && g.status === 'Approved');
    const actualBillCost = logsInRange.reduce((sum, g) => sum + (Number(g.amount) || 0), 0);
    const actualPayCost = logsInRange.reduce((sum, g) => sum + (Number(g.payAmount) || 0), 0);
    return { estBillCost, estPayCost, actualBillCost, actualPayCost };
  }
  function labourCostCard(from, to) {
    const st = labourCostStats(from, to);
    if (!st.estBillCost && !st.actualBillCost) return '';
    return `
      <div class="section-title"><h2>Labour cost visibility</h2></div>
      <div class="grid-stats" style="margin-bottom:16px;">
        <div class="stat-tile"><div class="stat-label">Rostered bill (estimated)</div><div class="stat-value">${fmtMoney(st.estBillCost)}</div></div>
        <div class="stat-tile"><div class="stat-label">Rostered worker pay (estimated)</div><div class="stat-value">${fmtMoney(st.estPayCost)}</div></div>
        <div class="stat-tile accent"><div class="stat-label">Actual bill (approved hours)</div><div class="stat-value">${fmtMoney(st.actualBillCost)}</div></div>
        <div class="stat-tile"><div class="stat-label">Actual margin (approved hours)</div><div class="stat-value">${fmtMoney(st.actualBillCost - st.actualPayCost)}</div></div>
      </div>
    `;
  }
  // Success rate is always delivered / attempted (delivered+failed), never
  // delivered / (delivered+failed+pending) - an in-progress shift has no
  // attempted count yet, so it's excluded from these stats entirely.
  function successRatePct(delivered, attempted) {
    const a = Number(attempted) || 0;
    if (!a) return 0;
    return Math.round(((Number(delivered) || 0) / a) * 1000) / 10;
  }
  function submissionAttempted(s) {
    return s.attempted != null ? Number(s.attempted) || 0 : (Number(s.delivered) || 0) + (Number(s.failed) || 0);
  }
  function deliveryOpsStats(from, to) {
    const subs = state.driverSubmissions.filter((s) => s.date >= from && s.date <= to);
    const delivered = subs.reduce((sum, s) => sum + (Number(s.delivered) || 0), 0);
    const failed = subs.reduce((sum, s) => sum + (Number(s.failed) || 0), 0);
    const attempted = subs.reduce((sum, s) => sum + submissionAttempted(s), 0);
    const started = subs.length;
    const finished = subs.filter((s) => s.status === 'Pending' || s.status === 'Approved').length;
    const pendingReview = subs.filter((s) => s.status === 'Pending').length;
    return { delivered, failed, attempted, started, finished, pendingReview };
  }
  function deliveryOpsCard(from, to) {
    const st = deliveryOpsStats(from, to);
    if (!st.started) return '';
    return `
      <div class="section-title"><h2>Delivery operations</h2></div>
      <div class="grid-stats" style="margin-bottom:16px;">
        <div class="stat-tile accent"><div class="stat-label">Drivers started</div><div class="stat-value">${st.started}</div></div>
        <div class="stat-tile"><div class="stat-label">Drivers finished</div><div class="stat-value">${st.finished}</div></div>
        <div class="stat-tile"><div class="stat-label">Delivered / Failed</div><div class="stat-value">${st.delivered} / ${st.failed}</div></div>
        <div class="stat-tile"><div class="stat-label">Success rate</div><div class="stat-value">${successRatePct(st.delivered, st.attempted)}%</div></div>
        ${st.pendingReview ? `<div class="stat-tile"><div class="stat-label">Awaiting review</div><div class="stat-value">${st.pendingReview}</div></div>` : ''}
      </div>
    `;
  }
  function viewDashboard() {
    const { from, to } = dashboardRange();
    const s = rangeStats(from, to);
    const companyRows = companyRangeStats(from, to);

    // last 7 days bar data (always the trailing week, independent of the range picker above)
    const bars = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(); d.setDate(d.getDate() - i);
      const ds = toDateStr(d);
      const bs = rangeStats(ds, ds);
      bars.push({ label: d.toLocaleDateString('en-AU', { weekday: 'short' }), pay: bs.pay, isToday: i === 0 });
    }
    const maxPay = Math.max(1, ...bars.map((b) => b.pay));
    const fmtMoneyShort = (n) => { n = Number(n) || 0; return Math.abs(n) >= 1000 ? `$${(n / 1000).toFixed(1).replace(/\.0$/, '')}k` : `$${Math.round(n)}`; };
    const barsAria = 'Pay for the last 7 days: ' + bars.map((b) => `${b.label} ${fmtMoney(b.pay)}`).join(', ');

    const companyBody = companyRows.length ? companyRows.map((c) => `
      <tr><td>${esc(c.name)}</td><td class="tnum">${c.jobs}</td><td class="tnum col-opt">${c.car}</td><td class="tnum col-opt">${c.van}</td><td class="tnum" style="font-weight:700;">${fmtMoney(c.pay)}</td><td class="tnum col-opt">${fmtMoney(c.jobs ? c.pay / c.jobs : 0)}</td></tr>
    `).join('') : `<tr><td colspan="6"><div class="empty-state">No activity in this range.</div></td></tr>`;
    const rangeText = from === to ? fmtDateHuman(from) : `${fmtDateHuman(from)} – ${fmtDateHuman(to)}`;
    const attentionRows = (isAdminOrManager() ? driverSubmissionsBanner() + labourLogsBanner() : '') + (canSeeBilling() ? overdueInvoicesBanner() : '');
    const billing = canSeeBilling();
    const money = billing ? state.companies.map((c) => Object.assign({ name: c.name, type: c.type || 'delivery' }, companyMoney(c, from, to))).filter((m) => m.jobs) : [];
    const moneyTotals = money.reduce((t, m) => ({ charged: t.charged + m.charged, paid: t.paid + m.paid, profit: t.profit + m.profit, jobs: t.jobs + m.jobs }), { charged: 0, paid: 0, profit: 0, jobs: 0 });
    const pct = (profit, charged) => (charged ? Math.round((profit / charged) * 100) + '%' : '');
    const companyTotals = companyRows.reduce((acc, c) => ({ jobs: acc.jobs + c.jobs, car: acc.car + c.car, van: acc.van + c.van, pay: acc.pay + c.pay }), { jobs: 0, car: 0, van: 0, pay: 0 });

    return `
      <div class="view-header">
        <div><h1>Dashboard</h1><div class="sub">${rangeText}</div></div>
        <button class="btn btn-primary" data-action="nav" data-route="entry"><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" style="vertical-align:-3px;margin-right:6px;"><path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>Add a record</button>
      </div>

      ${attentionRows ? `<ul class="attention" aria-label="Needs attention">${attentionRows}</ul>` : ''}

      <div class="dash-range">
        <div class="seg" role="group" aria-label="Date range">
          ${[['today', 'Today'], ['week', 'Week'], ['month', 'Month'], ['custom', 'Custom']].map(([key, label]) => `<button type="button" aria-pressed="${dashboardUi.range === key}" data-action="dash-range" data-range="${key}">${label}</button>`).join('')}
        </div>
        ${dashboardUi.range === 'custom' ? `<div class="dash-custom-dates"><label class="field">From <input type="date" value="${dashboardUi.from}" data-onchange="dash-custom" data-field="from"></label><label class="field">To <input type="date" value="${dashboardUi.to}" data-onchange="dash-custom" data-field="to"></label></div>` : ''}
      </div>

      ${billing ? `
      <section class="kpi kpi-money">
        <div>
          <div class="eyebrow">Profit</div>
          <div class="kpi-value tnum ${moneyTotals.profit < 0 ? 'txt-bad' : ''}">${fmtMoney(moneyTotals.profit)}</div>
          <div class="kpi-meta">${moneyTotals.charged ? `${pct(moneyTotals.profit, moneyTotals.charged)} of what you charged` : 'Nothing charged in this range yet'}</div>
        </div>
        <dl class="kpi-side">
          <div><dt>Charged</dt><dd class="tnum">${fmtMoney(moneyTotals.charged)}</dd></div>
          <div><dt>Paid to drivers and labour</dt><dd class="tnum">${fmtMoney(moneyTotals.paid)}</dd></div>
          <div><dt>Driver blocks</dt><dd class="tnum">${s.jobs} (${s.car} car, ${s.van} van)</dd></div>
        </dl>
      </section>

      <div class="section-title"><h2>Profit by company</h2></div>
      <div class="table-wrap dash-company">
        <table class="data">
          <thead><tr><th>Company</th><th class="num col-opt">Jobs</th><th class="num">Charged</th><th class="num col-opt">Paid</th><th class="num">Profit</th><th class="num col-opt">Margin</th></tr></thead>
          <tbody>${money.length ? money.sort((a, b) => b.profit - a.profit).map((m) => `<tr><td>${esc(m.name)}<div class="cell-sub">${m.type === 'labour' ? 'Labour hire' : 'Deliveries'}</div></td><td class="num col-opt">${m.jobs}</td><td class="num">${fmtMoney(m.charged)}</td><td class="num col-opt">${fmtMoney(m.paid)}</td><td class="num ${m.profit < 0 ? 'txt-bad' : ''}"><strong>${fmtMoney(m.profit)}</strong></td><td class="num col-opt">${pct(m.profit, m.charged)}</td></tr>`).join('') : '<tr><td colspan="6"><div class="empty-state">No work in this range.</div></td></tr>'}</tbody>
          ${money.length > 1 ? `<tfoot><tr><td>Total</td><td class="num col-opt">${moneyTotals.jobs}</td><td class="num">${fmtMoney(moneyTotals.charged)}</td><td class="num col-opt">${fmtMoney(moneyTotals.paid)}</td><td class="num">${fmtMoney(moneyTotals.profit)}</td><td class="num col-opt">${pct(moneyTotals.profit, moneyTotals.charged)}</td></tr></tfoot>` : ''}
        </table>
      </div>` : `
      <section class="kpi">
        <div class="eyebrow">Total pay</div>
        <div class="kpi-value tnum">${fmtMoney(s.pay)}</div>
        <div class="kpi-meta tnum">${s.jobs} block${s.jobs === 1 ? '' : 's'} (${s.car} car, ${s.van} van) by ${s.drivers} driver${s.drivers === 1 ? '' : 's'}</div>
      </section>`}

      <div class="section-title"><h2>${billing ? 'Driver pay by company' : 'By company'}</h2></div>
      <div class="table-wrap dash-company">
        <table class="data">
          <thead><tr><th>Company</th><th class="num">Blocks</th><th class="num col-opt">Car</th><th class="num col-opt">Van</th><th class="num">Total pay</th><th class="num col-opt">Avg per block</th></tr></thead>
          <tbody>${companyBody}</tbody>
          <tfoot><tr><td>Total</td><td class="tnum">${companyTotals.jobs}</td><td class="tnum col-opt">${companyTotals.car}</td><td class="tnum col-opt">${companyTotals.van}</td><td class="tnum">${fmtMoney(companyTotals.pay)}</td><td class="tnum col-opt">${fmtMoney(companyTotals.jobs ? companyTotals.pay / companyTotals.jobs : 0)}</td></tr></tfoot>
        </table>
      </div>

      ${isAdminOrManager() ? deliveryOpsCard(from, to) : ''}
      ${isAdminOrManager() ? labourCostCard(from, to) : ''}

      <div class="section-title"><h2>Pay, last 7 days</h2></div>
      <div class="card">
        <div class="bars dash-bars" role="img" aria-label="${esc(barsAria)}">
          ${bars.map((b) => `<div class="bar-col" aria-hidden="true"><div class="bar-val tnum">${fmtMoneyShort(b.pay)}</div><div class="bar${b.isToday ? ' is-today' : ''}" style="height:${Math.max(3, Math.round((b.pay / maxPay) * 100))}%"></div><div class="bar-label">${esc(b.label)}</div></div>`).join('')}
        </div>
      </div>
    `;
  }

  // View: Daily Entry
  function blankEntryRow() {
    const firstCompany = activeDeliveryCompanies()[0];
    return { id: genId(), _new: true, block: '', driverName: '', vehicle: 'Car', companyName: firstCompany ? firstCompany.name : '', parcels: 0, bonus: 0, adjustment: 0, notes: '' };
  }
  function loadEntryRowsForDate() {
    // Daily Entry is always a single fresh row for adding ONE new record - it
    // never reloads what's already saved for the date (that cluttered the
    // screen with every existing record as an editable row). To view, edit or
    // remove existing records, use the Records page instead.
    state.entryRows = [blankEntryRow()];
  }
  // <datalist> options for the free-text driver-name field - offers existing
  // drivers as type-ahead suggestions without forcing an exact dropdown pick,
  // so a name that isn't in the list yet is simply created on save.
  function driverDatalistOptions() {
    return activeDrivers().map((d) => `<option value="${esc(d.name)}">`).join('');
  }
  function vehicleOptions(selected) {
    return VEHICLES.map((v) => `<option value="${v}" ${v === selected ? 'selected' : ''}>${v}</option>`).join('');
  }
  function companyOptions(selected) {
    const list = activeDeliveryCompanies();
    if (!list.length) return '<option value="">No companies set up yet</option>';
    let opts = '<option value="">Select company…</option>';
    opts += list.map((c) => `<option value="${esc(c.name)}" ${c.name === selected ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
    return opts;
  }

  function findDuplicates(dateStr, rows) {
    const dups = [];
    rows.forEach((row) => {
      if (!row.driverName || !row.block) return;
      state.days.forEach((day) => {
        if (day.date !== dateStr) return;
        day.records.forEach((rec) => {
          if (rec.id === row.id) return;
          if (rec.driverName === row.driverName && String(rec.block).trim().toLowerCase() === String(row.block).trim().toLowerCase()) {
            dups.push({ driverName: row.driverName, block: row.block });
          }
        });
      });
      // also check duplicates within the batch itself
      rows.forEach((other) => {
        if (other === row) return;
        if (other.driverName === row.driverName && other.block && row.block && String(other.block).trim().toLowerCase() === String(row.block).trim().toLowerCase()) {
          if (!dups.find((d) => d.driverName === row.driverName && d.block === row.block)) dups.push({ driverName: row.driverName, block: row.block });
        }
      });
    });
    const seen = new Set();
    return dups.filter((d) => {
      const key = d.driverName + '|' + d.block;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  // Shared save path for one-at-a-time and pasted lists: resolves each row's
  // freehand driver name (reusing an existing driver regardless of case, or
  // quietly creating a new one), warns about likely duplicates, then commits
  // every row into the day's records. Returns the number of rows saved, or
  // -1 if the save was cancelled/declined (e.g. no rows, or the duplicate
  // warning was declined).
  async function commitEntryRows(dateStr, inputRows, opts) {
    opts = opts || {};
    const resolvedRows = [];
    let createdAnyDriver = false;
    for (const r of inputRows) {
      const typedName = (r.driverName || '').trim();
      if (!typedName) continue;
      const existing = driverByNameLoose(typedName);
      if (existing) {
        resolvedRows.push(Object.assign({}, r, { driverName: existing.name }));
      } else {
        await state.db.collection('drivers').add({ name: typedName, vehicleType: r.vehicle || 'Car', active: true, companyIds: companyIdsForNewDriver(r.companyName), createdAt: new Date().toISOString() });
        // Remember it right away so a second row in the same batch with the
        // same new name reuses this driver instead of creating a duplicate.
        state.drivers.push({ name: typedName, vehicleType: r.vehicle || 'Car', active: true });
        createdAnyDriver = true;
        resolvedRows.push(Object.assign({}, r, { driverName: typedName }));
      }
    }
    if (createdAnyDriver) await loadDrivers();
    const rows = resolvedRows;
    if (!rows.length) { toast('Add at least one driver row.', 'err'); return -1; }
    const dups = opts.skipDuplicateCheck ? [] : findDuplicates(dateStr, rows);
    if (dups.length) {
      const ok = await confirmDialog(`Similar record${dups.length > 1 ? 's' : ''} already exist for: ${dups.map((d) => `${esc(d.driverName)} / ${esc(d.block)}`).join(', ')}. Continue anyway?`, { okLabel: 'Save anyway', danger: true });
      if (!ok) return -1;
    }
    const existingDay = getDay(dateStr);
    const finalRecords = existingDay ? existingDay.records.slice() : [];
    for (const row of rows) {
      const idx = finalRecords.findIndex((r) => r.id === row.id);
      const vehicle = row.vehicle || 'Car';
      // A spreadsheet of past work can bring its own pay; otherwise use today's rates.
      const baseRate = row.baseRate != null ? Number(row.baseRate) || 0 : computeBaseRate(row.companyName, vehicle, row.parcels);
      const charge = computeCharge(row.companyName, vehicle, row.parcels);
      if (idx >= 0) {
        finalRecords[idx] = Object.assign({}, finalRecords[idx], { block: row.block, driverName: row.driverName, vehicle, companyName: row.companyName || '', parcels: Number(row.parcels) || 0, baseRate, charge, bonus: Number(row.bonus) || 0, adjustment: Number(row.adjustment) || 0, notes: row.notes, updatedAt: new Date().toISOString() });
      } else {
        const ref = await claimPaymentRef(dateStr);
        finalRecords.push({
          id: row.id, block: row.block, driverName: row.driverName, vehicle, companyName: row.companyName || '', parcels: Number(row.parcels) || 0, baseRate, charge,
          bonus: Number(row.bonus) || 0, adjustment: Number(row.adjustment) || 0, notes: row.notes || '',
          paymentRef: ref, status: 'Pending', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
          createdBy: state.session ? state.session.name : '',
        });
      }
    }
    await saveDay(dateStr, finalRecords);
    return rows.length;
  }

  function renderSingleEntryCard() {
    const row = state.entryRows[0];
    const company = companyByName(row.companyName);
    const perParcel = company && company.rateType === 'per_parcel';
    const base = computeBaseRate(row.companyName, row.vehicle, row.parcels);
    const total = base + (Number(row.bonus) || 0) + (Number(row.adjustment) || 0);
    const rowHtml = `
      <div class="entry-row" data-row-id="${row.id}">
        <div data-label="Block"><input type="text" placeholder="Block 1" value="${esc(row.block)}" data-onchange="entry-field" data-field="block" data-row="${row.id}"></div>
        <div data-label="Driver">
          <input type="text" list="driverNamesList" autocomplete="off" placeholder="Type driver's name…" value="${esc(row.driverName)}" data-onchange="entry-field" data-field="driverName" data-row="${row.id}">
        </div>
        <div data-label="Vehicle"><select data-onchange="entry-field" data-field="vehicle" data-row="${row.id}">${vehicleOptions(row.vehicle)}</select></div>
        <div data-label="Company"><select data-onchange="entry-field" data-field="companyName" data-row="${row.id}">${companyOptions(row.companyName)}</select></div>
        <div data-label="Parcels"><input type="number" min="0" step="1" value="${row.parcels || 0}" ${perParcel ? '' : 'disabled placeholder="—"'} data-onchange="entry-field" data-field="parcels" data-row="${row.id}"></div>
        <div data-label="Bonus"><input type="number" step="0.01" value="${row.bonus || 0}" data-onchange="entry-field" data-field="bonus" data-row="${row.id}"></div>
        <div data-label="Adjust" title="Adjustment"><input type="number" step="0.01" value="${row.adjustment || 0}" data-onchange="entry-field" data-field="adjustment" data-row="${row.id}"></div>
        <div data-label="Pay" class="tnum" style="font-weight:700;">${fmtMoney(total)}</div>
        <div data-label="Notes"><input type="text" placeholder="Optional" value="${esc(row.notes || '')}" data-onchange="entry-field" data-field="notes" data-row="${row.id}"></div>
      </div>`;

    return `
      <div class="card" style="overflow-x:auto;">
        <div class="entry-grid">
          <div class="eh">Block</div><div class="eh">Driver</div><div class="eh">Vehicle</div><div class="eh">Company</div><div class="eh">Parcels</div><div class="eh">Bonus</div><div class="eh">Adjust.</div><div class="eh">Pay</div><div class="eh">Notes</div>
        </div>
        <div class="entry-rows">${rowHtml}</div>
        <datalist id="driverNamesList">${driverDatalistOptions()}</datalist>
        <div style="display:flex;gap:10px;margin-top:14px;flex-wrap:wrap;">
          <button class="btn btn-primary" data-action="entry-save-all" style="margin-left:auto;">Save record</button>
        </div>
      </div>
      <p class="helptext" style="margin-top:10px;">Pay comes from the company's rate for that vehicle: fixed-rate companies pay per block, per-parcel companies pay for each parcel. Start typing a driver's name to pick them, or type a new name to add them. Use Bonus or Adjustment to change the pay for this record.</p>
    `;
  }

  function renderBulkReviewGrid() {
    const rows = state.bulkRows;
    const rowsHtml = rows.map((row) => {
      const company = companyByName(row.companyName);
      const perParcel = company && company.rateType === 'per_parcel';
      const base = computeBaseRate(row.companyName, row.vehicle, row.parcels);
      const total = base + (Number(row.bonus) || 0) + (Number(row.adjustment) || 0);
      return `
        <div class="bulk-row-wrap">
          <div class="entry-row" data-row-id="${row.id}" style="flex:1;">
            <div data-label="Block"><input type="text" placeholder="Block 1" value="${esc(row.block)}" data-onchange="bulk-field" data-field="block" data-row="${row.id}"></div>
            <div data-label="Driver"><input type="text" list="driverNamesList" autocomplete="off" placeholder="Driver name" value="${esc(row.driverName)}" data-onchange="bulk-field" data-field="driverName" data-row="${row.id}"></div>
            <div data-label="Vehicle"><select data-onchange="bulk-field" data-field="vehicle" data-row="${row.id}">${vehicleOptions(row.vehicle)}</select></div>
            <div data-label="Company"><select data-onchange="bulk-field" data-field="companyName" data-row="${row.id}">${companyOptions(row.companyName)}</select></div>
            <div data-label="Parcels"><input type="number" min="0" step="1" value="${row.parcels || 0}" ${perParcel || row._pic ? '' : 'disabled placeholder="—"'} data-onchange="bulk-field" data-field="parcels" data-row="${row.id}"></div>
            <div data-label="Bonus"><input type="number" step="0.01" value="${row.bonus || 0}" data-onchange="bulk-field" data-field="bonus" data-row="${row.id}"></div>
            <div data-label="Adjust" title="Adjustment"><input type="number" step="0.01" value="${row.adjustment || 0}" data-onchange="bulk-field" data-field="adjustment" data-row="${row.id}"></div>
            <div data-label="Pay" class="tnum" style="font-weight:700;">${fmtMoney(total)}</div>
            <div data-label="Notes"><input type="text" placeholder="Optional" value="${esc(row.notes || '')}" data-onchange="bulk-field" data-field="notes" data-row="${row.id}"></div>
          </div>
          <button type="button" class="btn btn-sm btn-icon btn-danger" data-action="bulk-remove-row" data-row="${row.id}" title="Remove row" aria-label="Remove row">✕</button>
        </div>
        ${row._pic ? `<div class="pic-check ${row._issues && row._issues.length ? 'warn' : 'ok'}">
          ${row._snippet ? `<img src="${row._snippet}" alt="This row in the picture">` : ''}
          <div class="pic-notes">
            ${row._issues && row._issues.length ? row._issues.map((t) => `<div>${esc(t)}</div>`).join('') + `<button type="button" class="btn btn-sm" data-action="bulk-pic-ok" data-row="${row.id}">Looks right</button>` : `<div>✓ ${row._checked ? `Read the same ${row._reads >= 3 ? 'three times' : 'twice'}` : 'Checked'}</div>`}
            ${row._newDriver ? `<div class="pic-new">New driver — will be added to Drivers when saved</div>` : ''}
          </div>
        </div>` : ''}`;
    }).join('');

    return `
      <div class="card" style="overflow-x:auto;margin-top:16px;">
        <div style="display:flex;gap:8px;align-items:center;">
          <div class="entry-grid" style="flex:1;">
            <div class="eh">Block</div><div class="eh">Driver</div><div class="eh">Vehicle</div><div class="eh">Company</div><div class="eh">Parcels</div><div class="eh">Bonus</div><div class="eh">Adjust.</div><div class="eh">Pay</div><div class="eh">Notes</div>
          </div>
          <div style="width:34px;flex-shrink:0;"></div>
        </div>
        ${rows.some((r) => r._pic) ? (() => { const pic = rows.filter((r) => r._pic); const bad = pic.filter((r) => r._issues && r._issues.length).length; return `<p class="pic-summary ${bad ? 'warn' : 'ok'}">${bad ? `${bad} of ${pic.length} rows from the photo need checking (highlighted below). Fix the value, then tap <b>Looks right</b>.` : `All ${pic.length} rows from the photo checked. Total parcels: ${pic.reduce((s, r) => s + (Number(r.parcels) || 0), 0)}.`}</p>`; })() : ''}
        ${rows.length > 1 ? `<div class="bulk-all">Set for all rows: <select data-onchange="bulk-all" data-field="companyName"><option value="">Company…</option>${activeDeliveryCompanies().map((c) => `<option value="${esc(c.name)}">${esc(c.name)}</option>`).join('')}</select> <select data-onchange="bulk-all" data-field="vehicle"><option value="">Vehicle…</option>${VEHICLES.map((v) => `<option>${v}</option>`).join('')}</select></div>` : ''}
        ${rows.length ? `<div class="entry-rows">${rowsHtml}</div>` : `<div class="empty-state"><p>No rows yet. Add one by hand or read the list again.</p></div>`}
        <datalist id="driverNamesList">${driverDatalistOptions()}</datalist>
        <div style="display:flex;gap:10px;margin-top:14px;flex-wrap:wrap;">
          <button class="btn btn-sm" data-action="bulk-add-row">+ Add a row</button>
          <button class="btn btn-primary" data-action="bulk-save-all" style="margin-left:auto;" ${rows.length && !rows.some((r) => r._pic && r._issues && r._issues.length) ? '' : 'disabled'} title="${rows.some((r) => r._pic && r._issues && r._issues.length) ? 'Check the highlighted rows first' : ''}">Save all ${rows.length}</button>
        </div>
      </div>
    `;
  }

  function renderBulkEntryCard() {
    const rows = state.bulkRows;
    return `
      <div class="card">
        <label class="field-label" for="bulkTextArea">Paste daily notes or copy rows directly from Excel</label>
        <textarea id="bulkTextArea" rows="5" placeholder="e.g. Ravi block 1 Amazon Car 5 parcels bonus 10&#10;Honey block 2 Amazon Van&#10;&#10;Or paste a table with columns: Driver, Block, Vehicle, Company, Parcels, Bonus, Adjustment, Notes" data-onchange="bulk-text-change" style="width:100%;margin-top:6px;resize:vertical;">${esc(state.bulkText)}</textarea>
        <div style="display:flex;gap:10px;margin-top:12px;flex-wrap:wrap;align-items:center;">
          <button class="btn btn-primary" data-action="bulk-parse" ${state.bulkBusy || !state.bulkText.trim() ? 'disabled' : ''}>${state.bulkBusy ? 'Reading…' : 'Read the list'}</button>
          <label class="btn ${state.bulkBusy ? 'disabled' : ''}">Add from a photo<input type="file" accept="image/*" multiple data-onchange="bulk-picture" hidden ${state.bulkBusy ? 'disabled' : ''}></label>
          ${state.bulkRows !== null ? `<button class="btn btn-sm" data-action="bulk-discard">Discard</button>` : ''}
          ${state.bulkPicStatus ? `<span class="helptext">${esc(state.bulkPicStatus)}</span>` : ''}
          ${state.bulkError ? `<span style="color:var(--red);font-size:0.85rem;">${esc(state.bulkError)}</span>` : ''}
        </div>
        <p class="helptext" style="margin-top:10px;">Paste one driver per line, or a table copied from Excel. Check each row's company, block, vehicle and amounts before saving. Every row is saved against the date above.</p>
      </div>
      ${rows !== null ? renderBulkReviewGrid() : ''}
    `;
  }

  function viewEntry() {
    if (!activeDeliveryCompanies().length) {
      return `
        <div class="view-header"><div><h1>Daily entry</h1><div class="sub">Add one record for a date</div></div></div>
        <div class="card empty-state">
                    <p>No Delivery Contract companies have been set up yet — pay is calculated from each row's Company.</p>
          ${isAdmin() ? `<button class="btn btn-primary" style="margin-top:12px;" data-action="nav" data-route="companies">+ Add a company</button>` : `<p class="helptext">Ask an admin to add a company in Settings first.</p>`}
        </div>
      `;
    }
    if (!state.entryRows.length) loadEntryRowsForDate();
    const isToday = state.entryDate === todayStr();
    return `
      <div class="view-header">
        <div><h1>Daily entry</h1><div class="sub">Each record saves as soon as you add it.</div></div>
      </div>

      <div class="card date-section" style="margin-bottom:16px;">
        <div class="date-section-inner">
          <div>
            <label class="field-label" for="entryDateInput">Date for this entry</label>
            <div class="date-display">${fmtDateHuman(state.entryDate)}</div>
          </div>
          <div class="date-section-controls">
            <input id="entryDateInput" type="date" value="${state.entryDate}" data-onchange="entry-date-change">
            ${isToday ? '' : `<button class="btn btn-sm" data-action="entry-date-today">Today</button>`}
          </div>
        </div>
      </div>

      <div class="toolbar" style="margin-bottom:16px;">
        <button class="btn btn-sm ${state.entryMode === 'single' ? 'btn-primary' : ''}" data-action="entry-mode" data-mode="single">One at a time</button>
        <button class="btn btn-sm ${state.entryMode === 'bulk' ? 'btn-primary' : ''}" data-action="entry-mode" data-mode="bulk">Paste a list</button>
        <label class="btn btn-sm">From a photo<input type="file" accept="image/*" multiple data-onchange="bulk-picture" hidden></label>
        <label class="btn btn-sm">Upload Excel<input type="file" accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv" data-onchange="entry-excel" hidden></label>
        <button class="link-btn" data-action="entry-excel-template" style="margin-left:4px;">Download the Excel template</button>
      </div>

      ${state.entryMode === 'bulk' ? renderBulkEntryCard() : renderSingleEntryCard()}
    `;
  }

  // View: Records
  const recordsUi = { search: '', from: '', to: '', driver: '', vehicle: '', company: '', block: '', status: '', sort: 'date_desc', selected: new Set() };

  function applyRecordsPreset() {
    if (state.recordsFilter) {
      Object.assign(recordsUi, state.recordsFilter);
      state.recordsFilter = null;
    }
  }

  function filteredRecords() {
    let rows = allRecordsFlat();
    const q = recordsUi.search.trim().toLowerCase();
    if (q) rows = rows.filter((r) => [r.driverName, r.block, r.paymentRef, r.notes, r.date].some((v) => String(v || '').toLowerCase().includes(q)));
    if (recordsUi.from) rows = rows.filter((r) => r.date >= recordsUi.from);
    if (recordsUi.to) rows = rows.filter((r) => r.date <= recordsUi.to);
    if (recordsUi.driver) rows = rows.filter((r) => r.driverName === recordsUi.driver);
    if (recordsUi.vehicle) rows = rows.filter((r) => r.vehicle === recordsUi.vehicle);
    if (recordsUi.company) rows = rows.filter((r) => r.companyName === recordsUi.company);
    if (recordsUi.block) rows = rows.filter((r) => String(r.block || '').toLowerCase().includes(recordsUi.block.toLowerCase()));
    if (recordsUi.status) rows = rows.filter((r) => (r.status || 'Pending') === recordsUi.status);
    const sorters = {
      date_desc: (a, b) => b.date.localeCompare(a.date),
      date_asc: (a, b) => a.date.localeCompare(b.date),
      driver_az: (a, b) => a.driverName.localeCompare(b.driverName),
      pay_desc: (a, b) => finalPay(b) - finalPay(a),
    };
    rows.sort(sorters[recordsUi.sort] || sorters.date_desc);
    return rows;
  }

  function statusPillHtml(status) {
    const cls = { Pending: 'pill-pending', Approved: 'pill-approved', Paid: 'pill-paid', Cancelled: 'pill-cancelled' }[status] || 'pill-pending';
    return `<span class="pill ${cls}">${esc(status)}</span>`;
  }
  function vehiclePillHtml(v) {
    const cls = { Car: 'pill-car', Van: 'pill-van' }[v] || 'pill-other';
    return `<span class="pill ${cls}">${esc(v)}</span>`;
  }

  function viewRecords() {
    applyRecordsPreset();
    const allRows = filteredRecords();
    const cap = capRows(allRows);
    const rows = cap.shown;
    const billing = canSeeBilling();
    const driverOpts = state.drivers.map((d) => `<option value="${esc(d.name)}" ${recordsUi.driver === d.name ? 'selected' : ''}>${esc(d.name)}</option>`).join('');
    // Totals by status use every filter except status itself, so the tabs read as a breakdown.
    const status = recordsUi.status;
    recordsUi.status = '';
    const unfiltered = filteredRecords();
    recordsUi.status = status;
    const byStatus = (st) => unfiltered.filter((r) => (r.status || 'Pending') === st);
    const tot = (list) => list.reduce((t, r) => t + finalPay(r), 0);
    const tabs = [['', 'All', unfiltered], ...STATUSES.map((st) => [st, st, byStatus(st)])];
    const cols = billing ? 16 : 15;

    const body = rows.length ? rows.map((r) => `
      <tr>
        <td><input type="checkbox" data-action="rec-select" data-date="${r.date}" data-id="${r.id}" ${recordsUi.selected.has(r.date + '|' + r.id) ? 'checked' : ''} aria-label="Select ${esc(r.driverName)} ${esc(r.block || '')}"></td>
        <td class="nowrap">${pdfDate(r.date)}</td>
        <td class="tnum">${esc(r.paymentRef || '')}</td>
        <td>${esc(r.block || '')}</td>
        <td>${esc(r.driverName)}</td>
        <td>${vehiclePillHtml(r.vehicle)}</td>
        <td>${esc(r.companyName || '')}</td>
        <td class="num">${r.parcels ? r.parcels : ''}</td>
        <td class="num">${fmtMoney(r.baseRate)}</td>
        <td class="num">${Number(r.bonus) ? fmtMoney(r.bonus) : ''}</td>
        <td class="num">${Number(r.adjustment) ? fmtMoney(r.adjustment) : ''}</td>
        <td class="num"><strong>${fmtMoney(finalPay(r))}</strong></td>
        ${billing ? `<td class="num">${fmtMoney(recordCharge(r))}${r.invoiceId ? '<div class="cell-sub">Invoiced</div>' : ''}</td>` : ''}
        <td><select class="status-select st-${(r.status || 'Pending').toLowerCase()}" data-onchange="rec-status" data-date="${r.date}" data-id="${r.id}" aria-label="Status">${STATUSES.map((st) => `<option ${st === (r.status || 'Pending') ? 'selected' : ''}>${st}</option>`).join('')}</select></td>
        <td class="wrap">${esc(r.notes || '')}</td>
        <td class="cell-actions">
          <button class="btn btn-sm" data-action="rec-edit" data-date="${r.date}" data-id="${r.id}">Edit</button>
          <button class="btn btn-sm" data-action="rec-dup" data-date="${r.date}" data-id="${r.id}">Copy</button>
          <button class="btn btn-sm btn-danger" data-action="rec-del" data-date="${r.date}" data-id="${r.id}">Delete</button>
        </td>
      </tr>
    `).join('') : `<tr><td colspan="${cols}"><div class="empty-state">No records match these filters.</div></td></tr>`;

    return `
      <div class="view-header">
        <div><h1>Records</h1><div class="sub">${allRows.length} record${allRows.length === 1 ? '' : 's'}, ${fmtMoney(tot(allRows))} driver pay${billing ? `, ${fmtMoney(allRows.reduce((t, r) => t + recordCharge(r), 0))} charged` : ''}</div></div>
        <button class="btn btn-primary" data-action="nav" data-route="entry">Add records</button>
      </div>
      <div class="tabs" role="tablist" aria-label="Payment status">
        ${tabs.map(([k, label, list]) => `<button class="tab ${status === k ? 'active' : ''}" data-action="rec-status-tab" data-status="${k}">${label} <span class="tab-count">${list.length}</span><span class="tab-money">${fmtMoney(tot(list))}</span></button>`).join('')}
      </div>
      <div class="toolbar">
        <div class="search-input grow"><span class="ic">⌕</span><input type="text" placeholder="Search driver, block, payment ref" value="${esc(recordsUi.search)}" data-onchange="rec-filter" data-field="search"></div>
        <input type="date" value="${recordsUi.from}" data-onchange="rec-filter" data-field="from" aria-label="From date">
        <input type="date" value="${recordsUi.to}" data-onchange="rec-filter" data-field="to" aria-label="To date">
        <select data-onchange="rec-filter" data-field="driver"><option value="">All drivers</option>${driverOpts}</select>
        <select data-onchange="rec-filter" data-field="vehicle"><option value="">All vehicles</option>${VEHICLES.map((v) => `<option ${recordsUi.vehicle === v ? 'selected' : ''}>${v}</option>`).join('')}</select>
        <select data-onchange="rec-filter" data-field="company"><option value="">All companies</option>${state.companies.map((c) => `<option value="${esc(c.name)}" ${recordsUi.company === c.name ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>
        <input type="text" placeholder="Block" style="width:100px;" value="${esc(recordsUi.block)}" data-onchange="rec-filter" data-field="block" aria-label="Block">
        <select data-onchange="rec-filter" data-field="sort" aria-label="Sort">
          <option value="date_desc" ${recordsUi.sort === 'date_desc' ? 'selected' : ''}>Newest first</option>
          <option value="date_asc" ${recordsUi.sort === 'date_asc' ? 'selected' : ''}>Oldest first</option>
          <option value="driver_az" ${recordsUi.sort === 'driver_az' ? 'selected' : ''}>Driver A to Z</option>
          <option value="pay_desc" ${recordsUi.sort === 'pay_desc' ? 'selected' : ''}>Highest pay</option>
        </select>
      </div>
      ${recordsUi.selected.size ? `
      <div class="action-bar">
        <strong>${recordsUi.selected.size} selected</strong>
        <select id="bulkStatusSelect" aria-label="New status">${STATUSES.map((st) => `<option>${st}</option>`).join('')}</select>
        <button class="btn btn-primary btn-sm" data-action="rec-bulk-status">Set status</button>
        <button class="btn btn-danger btn-sm" data-action="rec-bulk-delete">Delete</button>
        <button class="btn btn-sm" data-action="rec-clear-selection">Clear selection</button>
      </div>` : ''}
      ${capNoticeHtml(cap)}
      <div class="table-wrap">
        <table class="data">
          <thead><tr><th><input type="checkbox" aria-label="Select all shown records" data-action="rec-select-all" ${rows.length && rows.every((r) => recordsUi.selected.has(r.date + '|' + r.id)) ? 'checked' : ''}></th><th>Date</th><th>Ref</th><th>Block</th><th>Driver</th><th>Vehicle</th><th>Company</th><th class="num">Parcels</th><th class="num">Base</th><th class="num">Bonus</th><th class="num">Adj.</th><th class="num">Pay</th>${billing ? '<th class="num">Charge</th>' : ''}<th>Status</th><th>Notes</th><th></th></tr></thead>
          <tbody>${body}</tbody>
        </table>
      </div>
    `;
  }

  function recordEditModal(dateStr, id) {
    const day = getDay(dateStr);
    const rec = day ? day.records.find((r) => r.id === id) : null;
    if (!rec) return;
    openModal(`
      <div class="modal-head"><h3>Edit record</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      <form data-onsubmit="rec-save-edit" data-date="${dateStr}" data-id="${id}">
        <div class="field-row">
          <div class="field"><label class="field-label">Date</label><input type="date" name="date" value="${dateStr}" required></div>
          <div class="field"><label class="field-label">Block</label><input type="text" name="block" value="${esc(rec.block || '')}"></div>
        </div>
        <div class="field-row">
          <div class="field"><label class="field-label">Driver</label><input type="text" name="driverName" list="driverNamesListEdit" autocomplete="off" required value="${esc(rec.driverName || '')}"><datalist id="driverNamesListEdit">${driverDatalistOptions()}</datalist></div>
          <div class="field"><label class="field-label">Vehicle</label><select name="vehicle" data-onchange="edit-modal-recalc">${vehicleOptions(rec.vehicle)}</select></div>
        </div>
        <div class="field-row">
          <div class="field"><label class="field-label">Company</label><select name="companyName" data-onchange="edit-modal-recalc">${companyOptions(rec.companyName)}</select></div>
          <div class="field"><label class="field-label">Parcels</label><input type="number" min="0" step="1" name="parcels" value="${rec.parcels || 0}" ${(companyByName(rec.companyName) || {}).rateType === 'per_parcel' ? '' : 'disabled'} data-onchange="edit-modal-recalc"></div>
        </div>
        <div class="field-row">
          <div class="field"><label class="field-label">Base pay</label><input type="number" step="0.01" name="baseRate" value="${rec.baseRate}"></div>
          <div class="field"><label class="field-label">Bonus</label><input type="number" step="0.01" name="bonus" value="${rec.bonus || 0}"></div>
          <div class="field"><label class="field-label">Adjustment</label><input type="number" step="0.01" name="adjustment" value="${rec.adjustment || 0}"></div>
        </div>
        <p class="helptext" style="margin:-8px 0 12px;">Base pay auto-fills from the selected Company and Vehicle, but you can still type over it here for a one-off manual override.</p>
        <div class="field-row">
          <div class="field"><label class="field-label">Payment status</label><select name="status">${STATUSES.map((s) => `<option ${s === (rec.status || 'Pending') ? 'selected' : ''}>${s}</option>`).join('')}</select></div>
          <div class="field"><label class="field-label">Payment ref</label><input type="text" name="paymentRef" value="${esc(rec.paymentRef || '')}" readonly></div>
        </div>
        <div class="field"><label class="field-label">Notes</label><textarea name="notes" rows="2">${esc(rec.notes || '')}</textarea></div>
        <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px;">
          <button type="button" class="btn" data-action="modal-close">Cancel</button>
          <button type="submit" class="btn btn-primary">Save changes</button>
        </div>
      </form>
    `);
  }

  // View: Drivers
  const driversUi = { search: '', tab: 'active' };
  function viewDrivers() {
    let rows = state.drivers.filter((d) => (driversUi.tab === 'active' ? d.active !== false : d.active === false));
    if (driversUi.search.trim()) {
      const q = driversUi.search.toLowerCase();
      rows = rows.filter((d) => d.name.toLowerCase().includes(q));
    }
    const body = rows.length ? rows.map((d) => {
      const recCount = allRecordsFlat().filter((r) => r.driverName === d.name).length;
      const hasLogin = state.staff.some((s) => s.driverId === d.id && s.active !== false);
      return `
      <tr>
        <td><div class="avatar" style="width:26px;height:26px;font-size:.68rem;">${esc(d.name.slice(0, 2).toUpperCase())}</div></td>
        <td>${esc(d.name)}</td>
        <td>${vehiclePillHtml(d.vehicleType || 'Car')}</td>
        <td class="tnum">${recCount}</td>
        <td>${d.active !== false ? '<span class="pill pill-paid">Active</span>' : '<span class="pill pill-cancelled">Inactive</span>'}</td>
        <td>${hasLogin ? '<span class="pill pill-paid">Yes</span>' : '<span class="pill pill-cancelled">No</span>'}</td>
        <td>
          <button class="btn btn-sm" data-action="driver-history" data-name="${esc(d.name)}">History</button>
          <button class="btn btn-sm" data-action="driver-edit" data-id="${d.id}">Edit</button>
          ${!hasLogin ? `<button class="btn btn-sm" data-action="driver-grant-login" data-id="${d.id}">Grant login</button>` : ''}
          ${d.active !== false
            ? `<button class="btn btn-sm btn-danger" data-action="driver-deactivate" data-id="${d.id}">Deactivate</button>`
            : `<button class="btn btn-sm" data-action="driver-reactivate" data-id="${d.id}">Reactivate</button>`}
          ${isAdmin() ? `<button class="btn btn-sm btn-danger" data-action="driver-delete-account" data-id="${d.id}">Delete account</button>` : ''}
        </td>
      </tr>`;
    }).join('') : `<tr><td colspan="7"><div class="empty-state">No ${driversUi.tab} drivers found.</div></td></tr>`;

    return `
      <div class="view-header">
        <div><h1>Drivers</h1><div class="sub">${state.drivers.length} total</div></div>
        <button class="btn btn-primary" data-action="driver-add">+ Add driver</button>
      </div>
      <div class="toolbar">
        <button class="btn btn-sm ${driversUi.tab === 'active' ? 'btn-primary' : ''}" data-action="driver-tab" data-tab="active">Active</button>
        <button class="btn btn-sm ${driversUi.tab === 'inactive' ? 'btn-primary' : ''}" data-action="driver-tab" data-tab="inactive">Inactive</button>
        <div class="search-input grow"><span class="ic">⌕</span><input type="text" placeholder="Search drivers…" value="${esc(driversUi.search)}" data-onchange="driver-search"></div>
      </div>
      <p class="helptext" style="margin-bottom:10px;">Drivers with a portal login can send in their own daily delivery count from their phone.</p>
      <div class="table-wrap">
        <table class="data"><thead><tr><th></th><th>Name</th><th>Default vehicle</th><th>Records</th><th>Status</th><th>Portal login</th><th>Actions</th></tr></thead><tbody>${body}</tbody></table>
      </div>
    `;
  }

  // A new driver belongs to the company they deliver for (Sub-Admins: always one of theirs).
  function companyIdsForNewDriver(companyName) {
    const c = state.companies.find((x) => String(x.name || '').trim().toLowerCase() === String(companyName || '').trim().toLowerCase());
    if (c) return [c.id];
    if (state.session && state.session.role === 'subadmin' && state.session.companyIds.length) return [state.session.companyIds[0]];
    return [];
  }
  function driverModal(driver) {
    const isEdit = !!driver;
    const deliveryCompanies = state.companies.filter((c) => (c.type || 'delivery') !== 'labour' && (c.active !== false || (driver && (driver.companyIds || []).includes(c.id))));
    const chosen = isEdit ? (driver.companyIds || []) : (state.session && state.session.role === 'subadmin' && deliveryCompanies.length === 1 ? [deliveryCompanies[0].id] : []);
    openModal(`
      <div class="modal-head"><h3>${isEdit ? 'Edit driver' : 'Add driver'}</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      <form data-onsubmit="driver-save" data-id="${isEdit ? driver.id : ''}">
        <div class="field" style="margin-bottom:12px;"><label class="field-label">Name</label><input type="text" name="name" value="${isEdit ? esc(driver.name) : ''}" required></div>
        <div class="field" style="margin-bottom:12px;"><label class="field-label">Default vehicle</label><select name="vehicleType">${vehicleOptions(isEdit ? driver.vehicleType : 'Car')}</select></div>
        <div class="field"><label class="field-label">Companies this driver works for</label>
          ${deliveryCompanies.length ? `<div class="check-grid">${deliveryCompanies.map((c) => `<label class="check-row"><input type="checkbox" name="companyIds" value="${esc(c.id)}" ${chosen.includes(c.id) ? 'checked' : ''}> ${esc(c.name)}</label>`).join('')}</div>` : '<p class="helptext">No delivery companies yet.</p>'}
          <p class="helptext">Admins of these companies can see and manage this driver.</p></div>
        <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px;">
          <button type="button" class="btn" data-action="modal-close">Cancel</button>
          <button type="submit" class="btn btn-primary">${isEdit ? 'Save changes' : 'Add driver'}</button>
        </div>
      </form>
    `);
  }

  // View: Companies
  const companiesUi = { search: '', tab: 'active' };
  // Charged, paid and profit for one company over a date range.
  function companyMoney(c, from, to) {
    let charged = 0, paid = 0, jobs = 0;
    if ((c.type || 'delivery') === 'labour') {
      for (const g of state.labourLogs) {
        if (g.companyId !== c.id || g.status === 'Rejected' || g.date < from || g.date > to) continue;
        charged += Number(g.amount) || 0; paid += Number(g.payAmount) || 0; jobs++;
      }
    } else {
      for (const r of allRecordsFlat()) {
        if (r.companyName !== c.name || r.status === 'Cancelled' || r.date < from || r.date > to) continue;
        charged += recordCharge(r); paid += finalPay(r); jobs++;
      }
    }
    charged = Math.round(charged * 100) / 100; paid = Math.round(paid * 100) / 100;
    return { charged, paid, profit: Math.round((charged - paid) * 100) / 100, jobs };
  }
  function canSeeBilling() {
    const r = state.session && state.session.role;
    return r === 'admin' || r === 'manager' || (r === 'staff' && staffPageList(state.session.pages).includes('invoices'));
  }
  function monthStart() { const n = new Date(); return n.getFullYear() + '-' + String(n.getMonth() + 1).padStart(2, '0') + '-01'; }

  function viewCompanies() {
    let rows = state.companies.filter((c) => (companiesUi.tab === 'active' ? c.active !== false : c.active === false));
    if (companiesUi.search.trim()) {
      const q = companiesUi.search.toLowerCase();
      rows = rows.filter((c) => c.name.toLowerCase().includes(q));
    }
    const billing = canSeeBilling();
    const from = monthStart(), to = todayStr();
    const missing = billing ? state.companies.filter((c) => c.active !== false && !hasChargeRates(c)) : [];
    const rateLine = (c) => {
      if ((c.type || 'delivery') === 'labour') {
        return { charge: `${fmtMoney(companyBillRate(c))}/hr`, pay: Number(c.labourPayRate) ? `${fmtMoney(c.labourPayRate)}/hr` : 'Per person' };
      }
      const unit = c.rateType === 'per_parcel' ? '/parcel' : '/block';
      const pair = (car, van) => `Car ${fmtMoney(car)}, van ${fmtMoney(van)}${unit}`;
      return { charge: hasChargeRates(c) ? pair(c.chargeCarRate, c.chargeVanRate) : '<span class="txt-warn">Not set</span>', pay: pair(c.carRate, c.vanRate) };
    };
    const cols = billing ? 8 : 5;
    const body = rows.length ? rows.map((c) => {
      const type = c.type || 'delivery';
      const rl = rateLine(c);
      const m = billing ? companyMoney(c, from, to) : null;
      const sub = state.session.role === 'subadmin';
      return `
      <tr>
        <td><div class="cell-title">${esc(c.name)}</div><div class="cell-sub">${type === 'labour' ? 'Labour hire' : 'Deliveries'}${c.contactPerson ? ', ' + esc(c.contactPerson) : ''}</div></td>
        ${billing ? `<td class="tnum">${rl.charge}</td><td class="tnum">${rl.pay}</td>
        <td class="num">${fmtMoney(m.charged)}</td><td class="num ${m.profit < 0 ? 'txt-bad' : ''}"><strong>${fmtMoney(m.profit)}</strong></td>` : ''}
        <td class="num">${m ? m.jobs : (type === 'delivery' ? allRecordsFlat().filter((r) => sameCompany(r, c)).length : state.labour.filter((l) => l.companyId === c.id).length)}</td>
        <td>${c.active !== false ? '<span class="pill pill-paid">Active</span>' : '<span class="pill pill-cancelled">Inactive</span>'}</td>
        <td class="cell-actions">
          ${sub ? (hasPerm('companies.edit') ? `<button class="btn btn-sm" data-action="company-edit-contact" data-id="${c.id}">Edit details</button>` : '') : `<button class="btn btn-sm" data-action="company-edit" data-id="${c.id}">Edit</button>`}
          ${billing && !sub ? `<button class="btn btn-sm" data-action="invoice-generate" data-company="${c.id}">Invoice</button>` : ''}
          ${type !== 'labour' ? `<button class="btn btn-sm" data-action="company-registration-link" data-id="${c.id}">Sign-up link${c.registrationOpen ? ' (open)' : ''}</button>` : ''}
          ${type === 'labour' && !sub ? `<button class="btn btn-sm" data-action="company-manage-rates" data-id="${c.id}">Rate cards</button>` : ''}
          ${sub ? '' : c.active !== false
            ? `<button class="btn btn-sm btn-danger" data-action="company-deactivate" data-id="${c.id}">Deactivate</button>`
            : `<button class="btn btn-sm" data-action="company-reactivate" data-id="${c.id}">Reactivate</button>`}
        </td>
      </tr>`;
    }).join('') : `<tr><td colspan="${cols}"><div class="empty-state">No ${companiesUi.tab} companies found.</div></td></tr>`;
    const totals = billing ? rows.reduce((t, c) => { const m = companyMoney(c, from, to); t.charged += m.charged; t.profit += m.profit; return t; }, { charged: 0, profit: 0 }) : null;

    return `
      <div class="view-header">
        <div><h1>Companies</h1><div class="sub">${state.companies.length} compan${state.companies.length === 1 ? 'y' : 'ies'}${billing ? `. Charged and profit are for ${new Date().toLocaleDateString('en-AU', { month: 'long' })} so far.` : ''}</div></div>
        ${state.session.role === 'subadmin' ? '' : '<button class="btn btn-primary" data-action="company-add">Add company</button>'}
      </div>
      ${missing.length ? `<div class="banner banner-warn"><strong>${missing.length === 1 ? `${esc(missing[0].name)} has` : `${missing.length} companies have`} no charge rate yet</strong><span>Invoices and profit need it. Open ${missing.length === 1 ? 'the company' : 'each company'} and add what you charge them.</span></div>` : ''}
      <div class="toolbar">
        <div class="seg" role="group" aria-label="Show">
          <button type="button" aria-pressed="${companiesUi.tab === 'active'}" data-action="company-tab" data-tab="active">Active</button>
          <button type="button" aria-pressed="${companiesUi.tab === 'inactive'}" data-action="company-tab" data-tab="inactive">Inactive</button>
        </div>
        <div class="search-input grow"><span class="ic">⌕</span><input type="text" placeholder="Search companies" value="${esc(companiesUi.search)}" data-onchange="company-search"></div>
      </div>
      <div class="table-wrap">
        <table class="data"><thead><tr><th>Company</th>${billing ? '<th>We charge</th><th>We pay</th><th class="num">Charged</th><th class="num">Profit</th>' : ''}<th class="num">${billing ? 'Jobs' : 'Records'}</th><th>Status</th><th></th></tr></thead>
        <tbody>${body}</tbody>
        ${totals && rows.length > 1 ? `<tfoot><tr><td>Total</td><td></td><td></td><td class="num">${fmtMoney(totals.charged)}</td><td class="num">${fmtMoney(totals.profit)}</td><td></td><td></td><td></td></tr></tfoot>` : ''}
        </table>
      </div>
      <p class="helptext" style="margin-top:12px;">Deactivating a company hides it from new entries but keeps its records, invoices and exports.</p>
    `;
  }

  // Labour clock-in site location
  // A Labour company can have a site pin (siteLat/siteLng) and an allowed
  // radius in metres. When set, Labour can only clock in/out from within
  // that radius. The Worker repeats the same check server-side.
  const SITE_ACCURACY_ALLOWANCE_M = 50;
  function hasSitePin(company) {
    return !!company && company.siteLat !== '' && company.siteLat != null && company.siteLng !== '' && company.siteLng != null &&
      Number.isFinite(Number(company.siteLat)) && Number.isFinite(Number(company.siteLng));
  }
  function parseSiteCoords(text) {
    const m = String(text || '').match(/(-?\d{1,3}(?:\.\d+)?)\s*[, ]\s*(-?\d{1,3}(?:\.\d+)?)/);
    if (!m) return null;
    const lat = Number(m[1]); const lng = Number(m[2]);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    return { lat, lng };
  }
  function distanceMetres(lat1, lng1, lat2, lng2) {
    const R = 6371000; const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1); const dLng = toRad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return Math.round(2 * R * Math.asin(Math.sqrt(a)));
  }
  function getCurrentPosition() {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) { reject(new Error('This browser cannot share your location. Try Chrome or Safari on your phone.')); return; }
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: Math.round(pos.coords.accuracy || 0) }),
        (err) => reject(new Error(err && err.code === 1
          ? 'Location is turned off for this site. Allow location in your browser settings, then try again.'
          : 'Could not get your location. Move outside or near a window, then try again.')),
        { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 }
      );
    });
  }
  // Returns { ok, location, message }. location is saved on the log.
  async function checkLabourSite(company, action) {
    if (!hasSitePin(company)) return { ok: true, location: null };
    let pos;
    try { pos = await getCurrentPosition(); }
    catch (e) { return { ok: false, message: e.message }; }
    const radius = Number(company.siteRadius) || 200;
    const distance = distanceMetres(pos.lat, pos.lng, Number(company.siteLat), Number(company.siteLng));
    const location = { lat: pos.lat, lng: pos.lng, accuracy: pos.accuracy, distance, at: new Date().toISOString() };
    if (distance - Math.min(pos.accuracy, SITE_ACCURACY_ALLOWANCE_M) > radius) {
      const away = distance >= 1000 ? (distance / 1000).toFixed(1) + ' km' : distance + ' m';
      return { ok: false, location, message: `You're ${away} from ${company.name}. You can only ${action} at the site (within ${radius} m).` };
    }
    return { ok: true, location };
  }

  function companyModal(company) {
    const isEdit = !!company;
    const c = company || {};
    const type = c.type || 'delivery';
    const rateType = c.rateType || 'fixed';
    const unit = rateType === 'per_parcel' ? '/parcel' : '/block';
    const val = (k) => (isEdit && c[k] != null && c[k] !== '' ? c[k] : '');
    const money = (name, label, value, required) => `<div class="field"><label class="field-label">${label}</label><input type="number" step="0.01" min="0" name="${name}" value="${value}" ${required ? 'required' : ''} inputmode="decimal"></div>`;
    const vehicleRates = (prefix, title, help) => `
      <fieldset class="rate-set">
        <legend>${title}</legend>
        <p class="helptext">${help}</p>
        <div class="field-row">
          ${money(prefix + 'Car', `Car ($<span class="rate-unit">${unit}</span>)`, val(prefix === 'charge' ? 'chargeCarRate' : 'carRate'), false)}
          ${money(prefix + 'Van', `Van ($<span class="rate-unit">${unit}</span>)`, val(prefix === 'charge' ? 'chargeVanRate' : 'vanRate'), false)}
          ${money(prefix + 'Other', `Other ($<span class="rate-unit">${unit}</span>)`, val(prefix === 'charge' ? 'chargeOtherRate' : 'otherRate'), false)}
        </div>
      </fieldset>`;
    openModal(`
      <div class="modal-head"><h3>${isEdit ? 'Edit company' : 'Add company'}</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      <form data-onsubmit="company-save" data-id="${isEdit ? c.id : ''}">
        <div class="field-row" style="margin-bottom:12px;">
          <div class="field" style="flex:2;"><label class="field-label">Company name</label><input type="text" name="name" value="${esc(c.name || '')}" required></div>
          <div class="field">
            <label class="field-label">Type of work</label>
            <select name="type" data-onchange="company-type-change">
              <option value="delivery" ${type === 'delivery' ? 'selected' : ''}>Deliveries (drivers)</option>
              <option value="labour" ${type === 'labour' ? 'selected' : ''}>Labour hire (by the hour)</option>
            </select>
          </div>
        </div>

        <div id="companyDeliveryFields" ${type === 'labour' ? 'hidden' : ''}>
          <div class="field" style="margin-bottom:12px;">
            <label class="field-label">Paid by</label>
            <select name="rateType" data-onchange="company-rate-type-change">${RATE_TYPES.map((r) => `<option value="${r.value}" ${r.value === rateType ? 'selected' : ''}>${r.label}</option>`).join('')}</select>
          </div>
          ${vehicleRates('charge', 'What we charge this company', 'Used on the invoice. Add the rate for each vehicle you run for them.')}
          ${vehicleRates('pay', 'What we pay the driver', 'Used for driver pay and pay slips.')}
          <div class="rate-margin" id="companyMargin"></div>
          <label class="check-row" style="margin:12px 0;"><input type="checkbox" name="registrationOpen" value="1" ${c.registrationOpen ? 'checked' : ''}> Drivers can pick this company when they sign up online</label>
        </div>

        <div id="companyLabourFields" ${type === 'labour' ? '' : 'hidden'}>
          <fieldset class="rate-set">
            <legend>Hourly rates</legend>
            <p class="helptext">Dated rate cards (overtime, weekends, public holidays) override these once you add them.</p>
            <div class="field-row">
              ${money('rate', 'We charge ($/hr)', isEdit ? (companyBillRate(c) || '') : '', false)}
              ${money('labourPayRate', 'We pay labour ($/hr)', val('labourPayRate'), false)}
            </div>
          </fieldset>
          <div class="rate-margin" id="companyMarginLabour"></div>
          <details class="more-fields" ${hasSitePin(c) || c.contractStartDate ? 'open' : ''}>
            <summary>Site and contract</summary>
            <div class="field" style="margin:12px 0;"><label class="field-label">Warehouse or site address</label><input type="text" name="siteAddress" value="${esc(c.siteAddress || '')}"></div>
            <p class="helptext" style="margin:0 0 10px;">Labour can only clock in near the site pin. Leave it empty to allow clocking in anywhere. Stand at the site and tap "Use my location", or copy the numbers from Google Maps.</p>
            <div class="field-row" style="margin-bottom:12px;align-items:flex-end;">
              <div class="field" style="flex:2;"><label class="field-label">Site pin (latitude, longitude)</label><input type="text" name="siteCoords" inputmode="decimal" placeholder="-33.86882, 151.20929" value="${hasSitePin(c) ? esc(c.siteLat + ', ' + c.siteLng) : ''}"></div>
              <div class="field"><label class="field-label">Allowed distance (m)</label><input type="number" name="siteRadius" min="25" max="5000" step="5" value="${c.siteRadius || 200}"></div>
            </div>
            <div style="margin-bottom:12px;"><button type="button" class="btn btn-sm" data-action="company-use-my-location">Use my location</button></div>
            <div class="field-row" style="margin-bottom:12px;">
              <div class="field"><label class="field-label">Contract start</label><input type="date" name="contractStartDate" value="${c.contractStartDate || ''}"></div>
              <div class="field"><label class="field-label">Contract end</label><input type="date" name="contractEndDate" value="${c.contractEndDate || ''}"></div>
              <div class="field"><label class="field-label">Contract status</label><select name="contractStatus">${['Active', 'Pending', 'Expired'].map((st) => `<option ${(c.contractStatus || 'Active') === st ? 'selected' : ''}>${st}</option>`).join('')}</select></div>
            </div>
          </details>
        </div>

        <details class="more-fields" ${c.abn || c.email ? 'open' : ''}>
          <summary>Billing details for the invoice</summary>
          <div class="field-row" style="margin:12px 0;">
            <div class="field"><label class="field-label">ABN</label><input type="text" name="abn" value="${esc(c.abn || '')}" inputmode="numeric"></div>
            <div class="field"><label class="field-label">Contact person</label><input type="text" name="contactPerson" value="${esc(c.contactPerson || '')}"></div>
          </div>
          <div class="field-row" style="margin-bottom:12px;">
            <div class="field"><label class="field-label">Accounts email</label><input type="email" name="email" value="${esc(c.email || '')}"></div>
            <div class="field"><label class="field-label">Phone</label><input type="tel" name="phone" value="${esc(c.phone || '')}"></div>
          </div>
          <div class="field" style="margin-bottom:12px;"><label class="field-label">Billing address</label><input type="text" name="address" value="${esc(c.address || '')}"></div>
          <div class="field" style="margin-bottom:12px;"><label class="field-label">Payment terms (days)</label><input type="number" name="termsDays" min="0" max="120" value="${c.termsDays != null && c.termsDays !== '' ? c.termsDays : ''}" placeholder="${Number(state.settings.invoiceTermsDays != null ? state.settings.invoiceTermsDays : 14)} (your default)"></div>
        </details>

        <p class="helptext" style="margin-top:12px;">Only the company name is needed. Add rates and billing details now or later. Until a rate is added, that work shows $0 and the invoice asks for it.</p>
        <div class="modal-actions">
          <button type="button" class="btn" data-action="modal-close">Cancel</button>
          <button type="submit" class="btn btn-primary">${isEdit ? 'Save changes' : 'Add company'}</button>
        </div>
      </form>
    `, { wide: true });
    const form = document.querySelector('form[data-onsubmit="company-save"]');
    if (form) { syncCompanySections(form); updateCompanyMargin(form); form.addEventListener('input', () => updateCompanyMargin(form)); }
  }
  // Inputs in the hidden section are disabled so the browser doesn't insist
  // on rates for the type of work you didn't pick.
  function syncCompanySections(form) {
    const labour = form.elements.type.value === 'labour';
    const del = form.querySelector('#companyDeliveryFields');
    const lab = form.querySelector('#companyLabourFields');
    del.hidden = labour; lab.hidden = !labour;
    del.querySelectorAll('input, select').forEach((x) => { x.disabled = labour; });
    lab.querySelectorAll('input, select').forEach((x) => { x.disabled = !labour; });
  }
  // Shows the profit on each rate as you type, so a wrong number stands out.
  function updateCompanyMargin(form) {
    const n = (name) => Number(form.elements[name] && form.elements[name].value) || 0;
    const per = form.elements.rateType && form.elements.rateType.value === 'per_parcel' ? 'parcel' : 'block';
    const line = (label, charge, pay, unit) => {
      if (!charge && !pay) return '';
      const m = charge - pay;
      const pct = charge ? ` (${Math.round((m / charge) * 100)}%)` : '';
      return `<span class="${m < 0 ? 'txt-bad' : ''}">${label}: ${fmtMoney(m)} profit per ${unit}${pct}</span>`;
    };
    const d = form.querySelector('#companyMargin');
    if (d) d.innerHTML = [['Car', 'Car'], ['Van', 'Van'], ['Other', 'Other']].map(([label, k]) => line(label, n('charge' + k), n('pay' + k), per)).join('');
    const l = form.querySelector('#companyMarginLabour');
    if (l) l.innerHTML = line('Labour', n('rate'), n('labourPayRate'), 'hour');
  }


  // View: Driver Summary
  const summaryUi = { range: 'month', from: '', to: '', onlyActive: false, tab: 'pay' };
  function summaryRange() {
    const today = todayStr();
    if (summaryUi.range === 'today') return { from: today, to: today };
    if (summaryUi.range === 'week') return { from: toDateStr(startOfWeek(new Date())), to: today };
    if (summaryUi.range === 'month') { const n = new Date(); return { from: n.getFullYear() + '-' + String(n.getMonth() + 1).padStart(2, '0') + '-01', to: today }; }
    if (summaryUi.range === 'all') return { from: '0000-01-01', to: '9999-12-31' };
    return { from: summaryUi.from || '0000-01-01', to: summaryUi.to || '9999-12-31' };
  }
  function firstRecordDate() { return state.days.reduce((m, d) => (d.records && d.records.length && d.date < m ? d.date : m), todayStr()); }
  function summaryData(from, to) {
    const blank = (name) => ({ name, jobs: 0, parcels: 0, car: 0, van: 0, basePay: 0, bonus: 0, adjustment: 0, paid: 0, unpaid: 0 });
    const byDriver = {};
    const daily = [];
    state.days.forEach((day) => {
      if (day.date < from || day.date > to) return;
      const d = Object.assign(blank(''), { date: day.date });
      day.records.forEach((rec) => {
        if (rec.status === 'Cancelled') return;
        const s = byDriver[rec.driverName] || blank(rec.driverName);
        const parcels = Number(rec.parcels) || 0;
        for (const t of [s, d]) {
          t.jobs++; t.parcels += parcels;
          if (rec.vehicle === 'Car') t.car++; else if (rec.vehicle === 'Van') t.van++;
          t.basePay += Number(rec.baseRate) || 0; t.bonus += Number(rec.bonus) || 0; t.adjustment += Number(rec.adjustment) || 0;
        }
        if (rec.status === 'Paid') s.paid += finalPay(rec); else s.unpaid += finalPay(rec);
        byDriver[rec.driverName] = s;
      });
      if (d.jobs) daily.push(d);
    });
    daily.sort((a, b) => b.date.localeCompare(a.date));
    if (!summaryUi.onlyActive) state.drivers.forEach((d) => { if (!(d.name in byDriver) && d.active !== false) byDriver[d.name] = blank(d.name); });
    const total = (r) => r.basePay + r.bonus + r.adjustment;
    const rows = Object.values(byDriver).sort((a, b) => total(b) - total(a));
    const totals = rows.reduce((acc, r) => { for (const k of Object.keys(acc)) acc[k] += r[k]; return acc; }, { jobs: 0, parcels: 0, car: 0, van: 0, basePay: 0, bonus: 0, adjustment: 0, paid: 0, unpaid: 0 });
    return { rows, daily, totals, total };
  }
  function deliveryStats(from, to) {
    // Unfinished (no attempted count yet) and rejected (replaced by a resubmission) don't count.
    const inRange = state.driverSubmissions.filter((x) => x.date >= from && x.date <= to && (x.status === 'Approved' || x.status === 'Pending'));
    const byDriver = {}, reasons = {};
    inRange.forEach((x) => {
      const key = x.driverName || 'Unknown driver';
      const d = byDriver[key] || { name: key, submissions: 0, delivered: 0, failed: 0, attempted: 0 };
      d.submissions++; d.delivered += Number(x.delivered) || 0; d.failed += Number(x.failed) || 0; d.attempted += submissionAttempted(x);
      byDriver[key] = d;
      if ((Number(x.failed) || 0) > 0 && x.failureReason) reasons[x.failureReason] = (reasons[x.failureReason] || 0) + (Number(x.failed) || 0);
    });
    return { drivers: Object.values(byDriver).sort((a, b) => b.attempted - a.attempted), reasons: Object.entries(reasons).sort((a, b) => b[1] - a[1]) };
  }
  function viewSummary() {
    const { from, to } = summaryRange();
    const { rows, daily, totals, total } = summaryData(from, to);
    const ranges = [['today', 'Today'], ['week', 'This week'], ['month', 'This month'], ['all', 'All time'], ['custom', 'Custom']];
    const tabs = [['pay', 'Pay'], ['daily', 'By day'], ['deliveries', 'Deliveries']];
    let content = '';
    if (summaryUi.tab === 'daily') {
      const body = daily.map((d) => `<tr><td class="nowrap">${fmtDateHuman(d.date)}</td><td class="num">${d.jobs}</td><td class="num">${d.parcels}</td><td class="num">${d.car}</td><td class="num">${d.van}</td><td class="num">${fmtMoney(d.basePay)}</td><td class="num">${fmtMoney(d.bonus)}</td><td class="num">${fmtMoney(d.adjustment)}</td><td class="num"><strong>${fmtMoney(total(d))}</strong></td></tr>`).join('');
      content = `<div class="table-wrap"><table class="data">
        <thead><tr><th>Date</th><th class="num">Jobs</th><th class="num">Parcels</th><th class="num">Car</th><th class="num">Van</th><th class="num">Base pay</th><th class="num">Bonus</th><th class="num">Adjustment</th><th class="num">Total</th></tr></thead>
        <tbody>${body || '<tr><td colspan="9"><div class="empty-state">No work in this range.</div></td></tr>'}</tbody>
        <tfoot><tr><td>Total</td><td class="num">${totals.jobs}</td><td class="num">${totals.parcels}</td><td class="num">${totals.car}</td><td class="num">${totals.van}</td><td class="num">${fmtMoney(totals.basePay)}</td><td class="num">${fmtMoney(totals.bonus)}</td><td class="num">${fmtMoney(totals.adjustment)}</td><td class="num">${fmtMoney(total(totals))}</td></tr></tfoot>
      </table></div>`;
    } else if (summaryUi.tab === 'deliveries') {
      const st = deliveryStats(from, to);
      const totalFailed = st.reasons.reduce((t, [, n]) => t + n, 0);
      content = `
        <p class="helptext" style="margin:0 0 10px;">From the delivery counts drivers send in from their phones.</p>
        <div class="table-wrap"><table class="data"><thead><tr><th>Driver</th><th class="num">Days sent in</th><th class="num">Delivered</th><th class="num">Failed</th><th class="num">Attempted</th><th class="num">Success rate</th></tr></thead>
        <tbody>${st.drivers.length ? st.drivers.map((d) => `<tr><td>${esc(d.name)}</td><td class="num">${d.submissions}</td><td class="num">${d.delivered}</td><td class="num">${d.failed}</td><td class="num">${d.attempted}</td><td class="num ${successRatePct(d.delivered, d.attempted) < 95 && d.attempted ? 'txt-warn' : ''}">${successRatePct(d.delivered, d.attempted)}%</td></tr>`).join('') : '<tr><td colspan="6"><div class="empty-state">No delivery counts sent in for this range.</div></td></tr>'}</tbody></table></div>
        <div class="section-title"><h2>Why deliveries failed</h2></div>
        <div class="table-wrap"><table class="data"><thead><tr><th>Reason</th><th class="num">Parcels</th><th class="num">Share</th></tr></thead>
        <tbody>${st.reasons.length ? st.reasons.map(([reason, n]) => `<tr><td>${esc(reason)}</td><td class="num">${n}</td><td class="num">${totalFailed ? Math.round((n / totalFailed) * 1000) / 10 : 0}%</td></tr>`).join('') : '<tr><td colspan="3"><div class="empty-state">No failed deliveries in this range.</div></td></tr>'}</tbody></table></div>`;
    } else {
      const body = rows.length ? rows.map((r) => `<tr>
        <td>${esc(r.name)}</td><td class="num">${r.jobs}</td><td class="num">${r.parcels}</td><td class="num col-opt">${r.car}</td><td class="num col-opt">${r.van}</td>
        <td class="num">${fmtMoney(r.basePay)}</td><td class="num">${fmtMoney(r.bonus)}</td><td class="num">${fmtMoney(r.adjustment)}</td>
        <td class="num"><strong>${fmtMoney(total(r))}</strong></td>
        <td class="num">${r.unpaid ? fmtMoney(r.unpaid) : r.jobs ? '<span class="txt-ok">Paid</span>' : ''}</td>
        <td class="cell-actions">${r.jobs ? `<button class="btn btn-sm" data-action="payslip" data-driver="${esc(r.name)}">Pay slip</button>` : ''}</td>
      </tr>`).join('') : '<tr><td colspan="11"><div class="empty-state">No work in this range.</div></td></tr>';
      content = `
        <div class="toolbar"><label class="checkbox-row" style="margin-left:auto;"><input type="checkbox" ${summaryUi.onlyActive ? 'checked' : ''} data-onchange="summary-only-active"> Only drivers who worked</label></div>
        <div class="table-wrap"><table class="data">
          <thead><tr><th>Driver</th><th class="num">Jobs</th><th class="num">Parcels</th><th class="num col-opt">Car</th><th class="num col-opt">Van</th><th class="num">Base pay</th><th class="num">Bonus</th><th class="num">Adjustment</th><th class="num">Total</th><th class="num">Still to pay</th><th></th></tr></thead>
          <tbody>${body}</tbody>
          <tfoot><tr><td>Total</td><td class="num">${totals.jobs}</td><td class="num">${totals.parcels}</td><td class="num col-opt">${totals.car}</td><td class="num col-opt">${totals.van}</td><td class="num">${fmtMoney(totals.basePay)}</td><td class="num">${fmtMoney(totals.bonus)}</td><td class="num">${fmtMoney(totals.adjustment)}</td><td class="num">${fmtMoney(total(totals))}</td><td class="num">${fmtMoney(totals.unpaid)}</td><td></td></tr></tfoot>
        </table></div>`;
    }
    return `
      <div class="view-header"><div><h1>Driver summary</h1><div class="sub">${fmtDateHuman(from) === fmtDateHuman(to) ? fmtDateHuman(from) : summaryUi.range === 'all' ? 'All time' : `${fmtDateHuman(from)} to ${fmtDateHuman(to)}`}</div></div>
        ${summaryUi.tab === 'pay' && rows.some((r) => r.jobs) ? '<button class="btn" data-action="payslip-all">All pay slips</button>' : ''}</div>
      <div class="dash-range">
        <div class="seg" role="group" aria-label="Date range">${ranges.map(([k, l]) => `<button type="button" aria-pressed="${summaryUi.range === k}" data-action="summary-range" data-range="${k}">${l}</button>`).join('')}</div>
        ${summaryUi.range === 'custom' ? `<div class="dash-custom-dates"><label class="field">From <input type="date" value="${summaryUi.from}" data-onchange="summary-custom" data-field="from"></label><label class="field">To <input type="date" value="${summaryUi.to}" data-onchange="summary-custom" data-field="to"></label></div>` : ''}
      </div>
      <div class="tabs" role="tablist">${tabs.map(([k, l]) => `<button class="tab ${summaryUi.tab === k ? 'active' : ''}" data-action="summary-tab" data-tab="${k}">${l}</button>`).join('')}</div>
      ${content}
    `;
  }

  // View: Excel Export / Import
  const exportUi = { mode: 'all', from: '', to: '', driver: '', company: '' };
  function viewExport() {
    const driverOpts = state.drivers.slice().sort((a, b) => String(a.name).localeCompare(String(b.name))).map((d) => `<option value="${esc(d.name)}" ${exportUi.driver === d.name ? 'selected' : ''}>${esc(d.name)}</option>`).join('');
    const companyOpts = state.companies.slice().sort((a, b) => String(a.name).localeCompare(String(b.name))).map((c) => `<option value="${esc(c.id)}" ${exportUi.company === c.id ? 'selected' : ''}>${esc(c.name)}${c.active === false ? ' (inactive)' : ''}</option>`).join('');
    const pick = exportPayload();
    const pickCount = pick.days.reduce((t, d) => t + d.records.length, 0);
    return `
      <div class="view-header"><div><h1>Excel export</h1><div class="sub">One workbook, same layout as your original template</div></div></div>
      <div class="card">
        <h3 style="margin-bottom:14px;">Choose what to export</h3>
        <div class="toolbar" style="margin-bottom:14px;">
          <button class="btn btn-sm ${exportUi.mode === 'all' ? 'btn-primary' : ''}" data-action="export-mode" data-mode="all">Export All</button>
          <button class="btn btn-sm ${exportUi.mode === 'today' ? 'btn-primary' : ''}" data-action="export-mode" data-mode="today">Export Today</button>
          <button class="btn btn-sm ${exportUi.mode === 'range' ? 'btn-primary' : ''}" data-action="export-mode" data-mode="range">Export Date Range</button>
          <button class="btn btn-sm ${exportUi.mode === 'driver' ? 'btn-primary' : ''}" data-action="export-mode" data-mode="driver">Export by Driver</button>
          <button class="btn btn-sm ${exportUi.mode === 'company' ? 'btn-primary' : ''}" data-action="export-mode" data-mode="company">Export by Company</button>
        </div>
        ${exportUi.mode === 'range' ? `<div class="field-row" style="margin-bottom:14px;"><div class="field"><label class="field-label">From</label><input type="date" value="${exportUi.from}" data-onchange="export-field" data-field="from"></div><div class="field"><label class="field-label">To</label><input type="date" value="${exportUi.to}" data-onchange="export-field" data-field="to"></div></div>` : ''}
        ${exportUi.mode === 'driver' ? `<div class="field" style="max-width:280px;margin-bottom:14px;"><label class="field-label">Driver</label><select data-onchange="export-field" data-field="driver"><option value="">Select driver…</option>${driverOpts}</select></div>` : ''}
        ${exportUi.mode === 'company' ? `<div class="field" style="max-width:280px;margin-bottom:14px;"><label class="field-label">Company</label><select data-onchange="export-field" data-field="company"><option value="">Select company…</option>${companyOpts}</select></div>` : ''}
        <p class="helptext" style="margin-bottom:12px;">${(exportUi.mode === 'company' && !exportUi.company) || (exportUi.mode === 'driver' && !exportUi.driver) ? `Choose a ${exportUi.mode} above.` : `<strong>${pickCount} record${pickCount === 1 ? '' : 's'}</strong> will go into the workbook${exportUi.mode === 'company' && exportUi.company ? ` for ${esc((state.companies.find((c) => c.id === exportUi.company) || {}).name || '')}` : ''}.`}</p>
        <button class="btn btn-primary" data-action="export-run">⬇ Generate & download workbook</button>
        <p class="helptext" style="margin-top:12px;">Includes Instructions, Companies, Driver Payments, Driver Summary, Company Summary, Sheet1 and Daily Summary — matching your original template's sheets, columns and formulas, with payment tracking and company columns appended.</p>
      </div>

    `;
  }

  function exportPayload() {
    let days = state.days.filter((d) => d.records && d.records.length);
    if (exportUi.mode === 'today') { const t = todayStr(); days = days.filter((d) => d.date === t); }
    else if (exportUi.mode === 'range') { days = days.filter((d) => (!exportUi.from || d.date >= exportUi.from) && (!exportUi.to || d.date <= exportUi.to)); }
    else if (exportUi.mode === 'driver' && exportUi.driver) { days = days.map((d) => ({ date: d.date, records: d.records.filter((r) => r.driverName === exportUi.driver) })).filter((d) => d.records.length); }
    else if (exportUi.mode === 'company' && exportUi.company) {
      const co = state.companies.find((c) => c.id === exportUi.company) || { id: '', name: exportUi.company };
      days = days.map((d) => ({ date: d.date, records: d.records.filter((r) => sameCompany(r, co)) })).filter((d) => d.records.length);
    }
    const driverNames = exportUi.mode === 'driver' && exportUi.driver ? [exportUi.driver] : state.drivers.map((d) => d.name);
    // Labour roster / logs / invoices aren't affected by the driver-payment
    // export mode filters above - they're always exported in full alongside
    // whatever driver-payment slice was requested.
    return {
      days, drivers: driverNames, companies: state.companies, settings: state.settings,
      labour: state.labour, labourShifts: state.labourShifts, labourLogs: state.labourLogs, invoices: state.invoices,
      rateCards: state.rateCards, auditLog: state.auditLog,
      driverSubmissions: state.driverSubmissions, deliveryBlocks: state.deliveryBlocks,
    };
  }

  async function downloadBlobInBrowser(blob, filename) {
    if (!(blob instanceof Blob)) throw new Error('The export did not produce a downloadable file.');
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename; a.style.display = 'none';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  async function runExport() {
    try {
      if (exportUi.mode === 'company' && !exportUi.company) { toast('Choose a company first.', 'err'); return; }
      if (exportUi.mode === 'driver' && !exportUi.driver) { toast('Choose a driver first.', 'err'); return; }
      const payload = exportPayload();
      if (!payload.days.length) { toast('No records match this export selection.', 'err'); return; }
      await excelLib();
      const wb = await XL.buildWorkbook(payload);
      const blob = await XL.workbookToBlob(wb);
      const stamp = todayStr();
      const label = exportUi.mode === 'all' ? 'All' : exportUi.mode === 'today' ? 'Today' : exportUi.mode === 'range' ? 'Range' : exportUi.mode === 'company' ? ((state.companies.find((c) => c.id === exportUi.company) || {}).name || 'Company').replace(/[^A-Za-z0-9]+/g, '-') : (exportUi.driver || 'Driver');
      await downloadBlobInBrowser(blob, `Big-Box-Group-${label}-${stamp}.xlsx`);
      toast('Workbook generated. Check your browser Downloads folder.', 'ok');
    } catch (e) {
      if (e && e.code === 'declined') return;
      console.error(e);
      toast('Could not build the workbook: ' + (e && e.message ? e.message : e) + '', 'err');
    }
  }

  // Daily entry: upload a spreadsheet of records
  let entryUpload = null;
  function csvToRows(text) {
    const rows = []; let row = [], cell = '', quoted = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quoted) {
        if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
        else if (ch === '"') quoted = false;
        else cell += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ',') { row.push(cell); cell = ''; }
      else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
      else cell += ch;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    return rows.filter((r) => r.some((c) => String(c).trim()));
  }
  async function readEntrySheet(file) {
    const ExcelJS = await excelLib();
    let buf = await file.arrayBuffer();
    if (/\.csv$/i.test(file.name) || file.type === 'text/csv') {
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('Sheet1');
      csvToRows(new TextDecoder().decode(buf)).forEach((r) => ws.addRow(r));
      buf = await wb.xlsx.writeBuffer();
    }
    return XL.parseImportWorkbook(buf);
  }
  function companyNameLoose(name) {
    const t = String(name || '').trim().toLowerCase();
    if (!t) return null;
    const list = activeDeliveryCompanies();
    return list.find((c) => c.name.toLowerCase() === t) || list.find((c) => c.name.toLowerCase().replace(/\s+/g, '') === t.replace(/\s+/g, '')) || null;
  }
  function prepareUploadRows(parsed) {
    const existing = new Set(allRecordsFlat().map((r) => [r.date, String(r.driverName).toLowerCase(), String(r.block || '').toLowerCase()].join('|')));
    const seen = new Set();
    return parsed.rows.map((r) => {
      const date = r.date || state.entryDate;
      const company = companyNameLoose(r.companyName) || (!r.companyName && activeDeliveryCompanies().length === 1 ? activeDeliveryCompanies()[0] : null);
      const driver = driverByNameLoose(r.driverName);
      const key = [date, String(driver ? driver.name : r.driverName).toLowerCase(), String(r.block || '').toLowerCase()].join('|');
      const problems = [];
      if (!company) problems.push(r.companyName ? `No company called "${r.companyName}"` : 'No company');
      const duplicate = existing.has(key) || seen.has(key);
      seen.add(key);
      const vehicle = r.vehicle || (driver && driver.vehicleType) || 'Car';
      const row = {
        id: genId(), date, sourceRow: r.sourceRow, block: r.block, driverName: driver ? driver.name : r.driverName, newDriver: !driver,
        vehicle, companyName: company ? company.name : r.companyName, parcels: r.parcels, bonus: r.bonus, adjustment: r.adjustment, notes: r.notes,
        duplicate, problems,
      };
      row.baseRate = r.basePay != null ? Number(r.basePay) || 0 : null;
      const base = row.baseRate != null ? row.baseRate : company ? computeBaseRate(company.name, vehicle, r.parcels) : 0;
      row.pay = base + (Number(r.bonus) || 0) + (Number(r.adjustment) || 0);
      row.include = !problems.length && !duplicate;
      return row;
    });
  }

  // iMile "Bill Details" export: one row per parcel line. Rows paying for a
  // delivery count as parcels for that driver that day; negative rows (iMile's
  // deductions, e.g. "adjustBill") come off that driver's pay and off what iMile
  // pays us. Each bill line's serial number is kept on the record, so uploading
  // the same file twice changes nothing.
  let imileUpload = null;
  const imCell = (v) => {
    if (v == null) return '';
    if (v instanceof Date) return v.toISOString().replace('T', ' ').slice(0, 19);
    if (typeof v === 'object') { if (v.richText) return v.richText.map((t) => t.text).join(''); if (v.text != null) return String(v.text); if (v.result != null) return String(v.result); }
    return String(v);
  };
  async function readImileFile(file) {
    if (!/\.xlsx$/i.test(file.name)) return null;
    const ExcelJS = await excelLib();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await file.arrayBuffer());
    const ws = wb.worksheets[0]; if (!ws) return null;
    const head = {}; ws.getRow(1).eachCell((c, i) => { head[imCell(c.value).trim().toLowerCase()] = i; });
    if (!head['waybill no'] || !head['delivery da name'] || !head['settlement amount']) return null;
    const col = (row, name) => (head[name] ? imCell(row.getCell(head[name]).value).trim() : '');
    const rows = [];
    for (let i = 2; i <= ws.rowCount; i++) {
      const row = ws.getRow(i);
      const waybill = col(row, 'waybill no'), da = col(row, 'delivery da name');
      if (!waybill && !da) continue;
      const amount = Number(col(row, 'settlement amount')) || 0;
      const when = col(row, 'business time') || col(row, 'bill date');
      rows.push({
        serial: col(row, 'serial number') || `${col(row, 'bill number')}:${waybill}:${i}`, waybill, amount,
        date: (when.match(/\d{4}-\d{2}-\d{2}/) || [col(row, 'bill date')])[0] || '',
        daName: da.replace(/\s+/g, ' '), daCode: col(row, 'delivery da code'), title: col(row, 'billing title'), remark: col(row, 'verify remark') || col(row, 'adjudicate reason'),
        org: col(row, 'name of organization'), station: col(row, 'station name'),
      });
    }
    return rows;
  }
  function imilePlan() {
    const u = imileUpload; const company = state.companies.find((c) => c.id === u.companyId) || null;
    const done = new Set(); allRecordsFlat().forEach((r) => (r.imileSerials || []).forEach((x) => done.add(x)));
    const groups = new Map(); let already = 0;
    for (const r of u.rows) {
      if (done.has(r.serial)) { already++; continue; }
      const drv = state.drivers.find((d) => d.imileCode && d.imileCode === r.daCode) || driverByNameLoose(r.daName);
      const name = drv ? drv.name : r.daName;
      const key = `${r.date}|${name.toLowerCase()}`;
      if (!groups.has(key)) groups.set(key, { key, date: r.date, driverName: name, daName: r.daName, newDriver: !drv, parcels: new Set(), deduct: 0, deductions: 0, serials: [] });
      const g = groups.get(key);
      g.serials.push(r.serial);
      if (r.amount > 0) g.parcels.add(r.waybill);
      else if (r.amount < 0) { g.deduct += r.amount; g.deductions++; }
    }
    const list = [...groups.values()].sort((a, b) => (a.date + a.driverName).localeCompare(b.date + b.driverName));
    for (const g of list) {
      g.deduct = Math.round(g.deduct * 100) / 100;
      const day = getDay(g.date);
      g.existing = company && day ? day.records.find((r) => coName(r.driverName) === coName(g.driverName) && sameCompany(r, company) && r.status !== 'Cancelled') || null : null;
      const drv = driverByNameLoose(g.driverName);
      const vehicle = (g.existing && g.existing.vehicle) || (drv && drv.vehicleType) || 'Car';
      const n = g.parcels.size;
      g.vehicle = vehicle;
      g.addParcels = g.existing ? (Number(g.existing.parcels) ? 0 : n) : n;
      g.payChange = (company && !g.existing ? computeBaseRate(company.name, vehicle, n) : g.addParcels && company ? computeBaseRate(company.name, vehicle, n) - (Number(g.existing.baseRate) || 0) : 0) + g.deduct;
      g.action = g.existing ? (g.addParcels ? 'Fills in parcels and adds deductions' : g.deductions ? 'Adds deductions to the record' : 'Already entered') : n ? 'New record' : 'New record for the deductions';
      g.include = u.picks && u.picks[g.key] != null ? u.picks[g.key] : !!(g.addParcels || g.deductions || !g.existing);
    }
    return { company, list, already };
  }
  function imileModal() {
    const u = imileUpload; const plan = imilePlan(); u.plan = plan;
    const companies = activeDeliveryCompanies();
    const picked = plan.list.filter((g) => g.include);
    const parcels = plan.list.reduce((t, g) => t + g.parcels.size, 0), deductions = plan.list.reduce((t, g) => t + g.deductions, 0), deductSum = plan.list.reduce((t, g) => t + g.deduct, 0);
    const newDrivers = [...new Set(picked.filter((g) => g.newDriver).map((g) => g.driverName))];
    const body = plan.list.map((g, i) => `<tr class="${g.include ? '' : 'row-muted'}">
      <td><input type="checkbox" data-onchange="imile-pick" data-i="${i}" ${g.include ? 'checked' : ''} aria-label="Include ${esc(g.driverName)} ${esc(g.date)}"></td>
      <td class="nowrap">${pdfDate(g.date)}</td>
      <td>${esc(g.driverName)}${g.newDriver ? ' <span class="pill pill-van">New</span>' : ''}${g.daName !== g.driverName ? `<div class="cell-sub">iMile: ${esc(g.daName)}</div>` : ''}</td>
      <td class="num">${g.parcels.size || ''}</td>
      <td class="num">${g.deductions ? `${g.deductions} · <span class="txt-bad">${fmtMoney(g.deduct)}</span>` : ''}</td>
      <td class="num">${fmtMoney(g.payChange)}</td>
      <td class="wrap">${esc(g.action)}</td></tr>`).join('');
    openModal(`
      <div class="modal-head"><h3>iMile bill: ${esc(u.fileName)}</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      <p class="helptext" style="margin-bottom:10px;">${u.rows.length} bill line${u.rows.length === 1 ? '' : 's'} read: ${parcels} parcel${parcels === 1 ? '' : 's'} delivered and ${deductions} deduction${deductions === 1 ? '' : 's'} (${fmtMoney(deductSum)}), grouped by driver and day.${plan.already ? ` ${plan.already} line${plan.already === 1 ? ' was' : 's were'} imported before and ${plan.already === 1 ? 'is' : 'are'} skipped.` : ''}</p>
      <div class="field" style="margin-bottom:12px;max-width:340px;"><label class="field-label" for="im-co">Company</label>
        <select id="im-co" data-onchange="imile-company"><option value="">Choose the company</option>${companies.map((c) => `<option value="${esc(c.id)}" ${u.companyId === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div>
      ${!plan.company ? '<div class="banner banner-warn"><strong>Choose the company these parcels were delivered for</strong><span>Pay for parcels comes from that company\u2019s per-parcel rate.</span></div>' : ''}
      ${plan.list.length ? `<div class="table-wrap" style="max-height:360px;overflow-y:auto;"><table class="data"><thead><tr><th></th><th>Date</th><th>Driver</th><th class="num">Parcels</th><th class="num">Deductions</th><th class="num">Pay change</th><th>What happens</th></tr></thead><tbody>${body}</tbody></table></div>`
        : '<p class="helptext">Everything in this file has already been imported.</p>'}
      <p class="helptext" style="margin-top:10px;">Deductions come off the driver\u2019s pay and off what iMile is charged for that day, so your profit stays right. Every bill line is remembered, so uploading this file again won\u2019t count anything twice.${newDrivers.length ? ` New driver${newDrivers.length === 1 ? '' : 's'} will be added: ${newDrivers.map(esc).join(', ')}.` : ''}</p>
      <div class="modal-actions">
        <button class="btn" data-action="modal-close">Cancel</button>
        <button class="btn btn-primary" data-action="imile-save" ${picked.length && plan.company ? '' : 'disabled'}>Import ${picked.length} driver-day${picked.length === 1 ? '' : 's'}</button>
      </div>`, { wide: true });
  }
  async function imileSave() {
    const u = imileUpload; const plan = imilePlan(); const company = plan.company;
    const groups = plan.list.filter((g) => g.include);
    // new drivers first
    for (const g of groups.filter((x) => x.newDriver)) {
      if (driverByNameLoose(g.driverName)) continue;
      const row = u.rows.find((r) => r.daName === g.daName) || {};
      await state.db.collection('drivers').add({ name: g.driverName, vehicleType: 'Car', active: true, companyIds: [company.id], imileCode: row.daCode || '', createdAt: new Date().toISOString() });
      state.drivers.push({ name: g.driverName, vehicleType: 'Car', active: true });
    }
    await loadDrivers();
    const byDate = {};
    for (const g of groups) (byDate[g.date] = byDate[g.date] || []).push(g);
    let n = 0;
    for (const [date, list] of Object.entries(byDate)) {
      const day = getDay(date);
      const records = day ? day.records.slice() : [];
      for (const g of list) {
        const note = `iMile bill: ${g.parcels.size ? `${g.parcels.size} parcel${g.parcels.size === 1 ? '' : 's'}` : ''}${g.parcels.size && g.deductions ? ', ' : ''}${g.deductions ? `${g.deductions} deduction${g.deductions === 1 ? '' : 's'} (${fmtMoney(g.deduct)})` : ''}`;
        const idx = g.existing ? records.findIndex((r) => r.id === g.existing.id) : -1;
        if (idx >= 0) {
          const r = records[idx];
          const parcels = g.addParcels ? g.addParcels : Number(r.parcels) || 0;
          const baseRate = g.addParcels ? computeBaseRate(company.name, r.vehicle || 'Car', parcels) : Number(r.baseRate) || 0;
          const charge = (g.addParcels ? computeCharge(company.name, r.vehicle || 'Car', parcels) : recordCharge(r)) + g.deduct;
          records[idx] = Object.assign({}, r, { parcels, baseRate, charge: Math.round(charge * 100) / 100, adjustment: Math.round(((Number(r.adjustment) || 0) + g.deduct) * 100) / 100,
            notes: [r.notes, note].filter(Boolean).join(' · '), imileSerials: [...new Set([...(r.imileSerials || []), ...g.serials])], updatedAt: new Date().toISOString() });
        } else {
          const drv = driverByNameLoose(g.driverName);
          const vehicle = (drv && drv.vehicleType) || 'Car';
          const parcels = g.parcels.size;
          records.push({
            id: genId(), block: '', driverName: drv ? drv.name : g.driverName, vehicle, companyName: company.name, companyId: company.id, parcels,
            baseRate: computeBaseRate(company.name, vehicle, parcels), charge: Math.round((computeCharge(company.name, vehicle, parcels) + g.deduct) * 100) / 100,
            bonus: 0, adjustment: g.deduct, notes: note, imileSerials: g.serials, paymentRef: await claimPaymentRef(date), status: 'Pending',
            createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), createdBy: state.session ? state.session.name : '',
          });
        }
        n++;
      }
      await saveDay(date, records);
    }
    return n;
  }

  function entryUploadModal() {
    const u = entryUpload;
    const rows = u.rows;
    const picked = rows.filter((r) => r.include);
    const dates = [...new Set(picked.map((r) => r.date))].sort();
    const bad = rows.filter((r) => r.problems.length).length;
    const dup = rows.filter((r) => r.duplicate).length;
    const newDrivers = [...new Set(picked.filter((r) => r.newDriver).map((r) => r.driverName))];
    const body = rows.map((r, i) => `<tr class="${r.problems.length ? 'row-alert' : r.duplicate ? 'row-muted' : ''}">
      <td><input type="checkbox" data-onchange="entry-upload-pick" data-i="${i}" ${r.include ? 'checked' : ''} ${r.problems.length ? 'disabled' : ''} aria-label="Include row ${r.sourceRow}"></td>
      <td class="nowrap">${pdfDate(r.date)}</td>
      <td>${esc(r.driverName)}${r.newDriver ? ' <span class="pill pill-van">New</span>' : ''}</td>
      <td>${esc(r.block)}</td><td>${esc(r.vehicle)}</td><td>${esc(r.companyName || '')}</td>
      <td class="num">${r.parcels || ''}</td><td class="num">${fmtMoney(r.pay)}</td>
      <td class="wrap">${r.problems.length ? `<span class="txt-bad">${esc(r.problems.join('. '))}</span>` : r.duplicate ? 'Already entered' : ''}</td>
    </tr>`).join('');
    openModal(`
      <div class="modal-head"><h3>${esc(u.fileName)}</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      <p class="helptext" style="margin-bottom:10px;">${rows.length} row${rows.length === 1 ? '' : 's'} read.${rows.some((r) => r.baseRate != null) ? ' Pay comes from the file’s pay column.' : ' Pay is worked out from each company’s rates.'}${dup ? ` ${dup} already entered ${dup === 1 ? 'is' : 'are'} left out; tick ${dup === 1 ? 'it' : 'them'} to add anyway.` : ''} Rows without a date use ${fmtDateHuman(state.entryDate)}.</p>
      ${bad ? `<div class="banner banner-warn"><strong>${bad} row${bad === 1 ? '' : 's'} can't be added</strong><span>Fix the company name in the file, or add the company first, then upload again.</span></div>` : ''}
      <div class="table-wrap" style="max-height:380px;overflow-y:auto;">
        <table class="data"><thead><tr><th></th><th>Date</th><th>Driver</th><th>Block</th><th>Vehicle</th><th>Company</th><th class="num">Parcels</th><th class="num">Pay</th><th></th></tr></thead><tbody>${body}</tbody></table>
      </div>
      ${newDrivers.length ? `<p class="helptext" style="margin-top:10px;">New driver${newDrivers.length === 1 ? '' : 's'} will be added: ${newDrivers.map(esc).join(', ')}.</p>` : ''}
      <div class="modal-actions">
        <button class="btn" data-action="modal-close">Cancel</button>
        <button class="btn btn-primary" data-action="entry-upload-save" ${picked.length ? '' : 'disabled'}>Add ${picked.length} record${picked.length === 1 ? '' : 's'}${dates.length > 1 ? ` over ${dates.length} days` : ''}</button>
      </div>
    `, { wide: true });
  }
  // View: Settings
  function viewSettings() {
    const s = state.settings;
    const staffRows = state.staff.map((st) => `
      <tr>
        <td>${esc(st.name)}</td>
        <td>${esc(st.mobile || '—')}</td>
        <td>${esc(st.role)}${st.role === 'staff' ? `<div class="helptext">${staffPageList(st.pages).map((id) => esc((NAV.find((n) => n.id === id) || {}).label || id)).join(', ') || 'No pages'}</div>` : ''}</td>
        <td>${st.active !== false ? '<span class="pill pill-paid">Active</span>' : '<span class="pill pill-cancelled">Inactive</span>'}</td>
        <td>
          <button class="btn btn-sm" data-action="staff-reset-pin" data-id="${st.id}">Reset PIN</button>
          ${st.role === 'labour' || st.role === 'driver' ? '' : `<button class="btn btn-sm" data-action="staff-access" data-id="${st.id}">Role &amp; access</button>`}
          ${st.active !== false ? `<button class="btn btn-sm btn-danger" data-action="staff-deactivate" data-id="${st.id}">Deactivate</button>` : `<button class="btn btn-sm" data-action="staff-reactivate" data-id="${st.id}">Reactivate</button>`}
          ${isAdmin() && (!state.session || st.id !== state.session.staffId) ? `<button class="btn btn-sm btn-danger" data-action="staff-delete-account" data-id="${st.id}">Delete login</button>` : ''}
        </td>
      </tr>
    `).join('');

    return `
      <div class="view-header"><div><h1>Settings</h1><div class="sub">Rates, staff, prefixes and export preferences</div></div></div>

      <div class="card" style="margin-bottom:18px;">
        <h3 style="margin-bottom:14px;">Business name</h3>
        <form data-onsubmit="settings-save-rates">
          <div class="field-row">
            <div class="field"><label class="field-label">Business name</label><input type="text" name="businessName" value="${esc(s.businessName)}"></div>
          </div>
          <button class="btn btn-primary" type="submit">Save name</button>
        </form>
        <p class="helptext" style="margin:14px 0 0;">Rates are no longer set per vehicle — each company now has its own Fixed or Per-Parcel rate. Manage them on the <a href="#companies" data-action="nav" data-route="companies" style="color:var(--brand);text-decoration:underline;cursor:pointer;">Companies</a> page.</p>
      </div>

      <div class="card" style="margin-bottom:18px;">
        <h3 style="margin-bottom:4px;">Route planner</h3>
        <p class="helptext" style="margin:0 0 14px;">Drivers can start their route from here instead of their current location. Addresses are looked up free on OpenStreetMap and saved, so repeat addresses are instant.</p>
        <form data-onsubmit="settings-save-route" style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap;">
          <div class="field" style="flex:1;min-width:240px;"><label class="field-label">Depot address</label><input type="text" name="routeDepotAddress" value="${esc(s.routeDepotAddress || '')}" placeholder="Street, Suburb STATE Postcode"></div>
          <button class="btn btn-primary" type="submit">Save</button>
        </form>
      </div>

      <div class="card" style="margin-bottom:18px;">
        <h3 style="margin-bottom:4px;">Invoice details</h3>
        <p class="helptext" style="margin:0 0 14px;">Printed on every invoice PDF. Workers' pay and your margin are never shown on invoices.</p>
        <form data-onsubmit="settings-save-invoice">
          <div class="field-row" style="margin-bottom:12px;">
            <div class="field"><label class="field-label">ABN</label><input type="text" name="invoiceAbn" value="${esc(s.invoiceAbn || '')}" placeholder="12 345 678 901"></div>
            <div class="field"><label class="field-label">Phone</label><input type="tel" name="invoicePhone" value="${esc(s.invoicePhone || '')}"></div>
            <div class="field"><label class="field-label">Email</label><input type="email" name="invoiceEmail" value="${esc(s.invoiceEmail || '')}"></div>
          </div>
          <div class="field" style="margin-bottom:12px;"><label class="field-label">Business address</label><input type="text" name="invoiceAddress" value="${esc(s.invoiceAddress || '')}" placeholder="Street, Suburb STATE Postcode"></div>
          <div class="field-row" style="margin-bottom:12px;">
            <div class="field"><label class="field-label">GST</label><select name="invoiceGst"><option value="none" ${s.invoiceGst !== 'add10' ? 'selected' : ''}>Not registered — no GST</option><option value="add10" ${s.invoiceGst === 'add10' ? 'selected' : ''}>Registered — add 10% GST</option></select></div>
            <div class="field"><label class="field-label">Payment due (days)</label><input type="number" name="invoiceTermsDays" min="0" max="120" value="${s.invoiceTermsDays != null ? s.invoiceTermsDays : 14}"></div>
          </div>
          <p class="eyebrow" style="margin:14px 0 8px;">Bank details for payment</p>
          <div class="field-row" style="margin-bottom:12px;">
            <div class="field"><label class="field-label">Account name</label><input type="text" name="invoiceBankName" value="${esc(s.invoiceBankName || '')}"></div>
            <div class="field"><label class="field-label">BSB</label><input type="text" name="invoiceBsb" inputmode="numeric" value="${esc(s.invoiceBsb || '')}" placeholder="062-000"></div>
            <div class="field"><label class="field-label">Account number</label><input type="text" name="invoiceAccount" inputmode="numeric" value="${esc(s.invoiceAccount || '')}"></div>
          </div>
          <div class="field" style="margin-bottom:14px;"><label class="field-label">Note at the bottom of invoices (optional)</label><input type="text" name="invoiceNote" value="${esc(s.invoiceNote || '')}" placeholder="Thank you for your business."></div>
          <button class="btn btn-primary" type="submit">Save invoice details</button>
        </form>
      </div>

      <div class="card" style="margin-bottom:18px;">
        <h3 style="margin-bottom:14px;">Payment reference format</h3>
        <form data-onsubmit="settings-save-prefix">
          <div class="field-row">
            <div class="field"><label class="field-label">Format</label><input type="text" name="prefixFormat" value="${esc(s.prefixFormat)}"></div>
            <div class="field"><label class="field-label">Next number</label><input type="number" name="nextPaymentNumber" value="${s.nextPaymentNumber}"></div>
          </div>
          <p class="helptext" style="margin:10px 0;">Use <code>{NUMBER}</code> for the sequence (e.g. PAY-0001) and optionally <code>{DATE}</code> for the record's date. Changing this only affects new records.</p>
          <button class="btn btn-primary" type="submit">Save format</button>
        </form>
      </div>

      <div class="card" style="margin-bottom:18px;">
        <h3 style="margin-bottom:14px;">Rate tier rules</h3>
        <form data-onsubmit="settings-save-tiers">
          <div class="field-row" style="margin-bottom:12px;">
            <div class="field"><label class="field-label">Overtime after (hours/day)</label><input type="number" step="0.5" min="0" name="overtimeThresholdHours" value="${s.overtimeThresholdHours}"></div>
            <div class="field"><label class="field-label">Night shift start</label><input type="time" name="nightShiftStart" value="${s.nightShiftStart}"></div>
            <div class="field"><label class="field-label">Night shift end</label><input type="time" name="nightShiftEnd" value="${s.nightShiftEnd}"></div>
          </div>
          <p class="helptext" style="margin:0 0 12px;">Used to resolve which Rate Card tier applies: hours beyond the threshold on an otherwise-standard weekday become Overtime; a shift starting inside the night window uses the Night tier instead (Saturday/Sunday/Public Holiday always take priority over both).</p>
          <button class="btn btn-primary" type="submit">Save tier rules</button>
        </form>
        <div style="margin-top:18px;padding-top:16px;border-top:1px solid var(--line);">
          <label class="field-label">Public holidays</label>
          <div class="field-row" style="margin:8px 0 12px;">
            <div class="field"><input type="date" id="newPublicHoliday"></div>
            <button type="button" class="btn" data-action="settings-add-holiday">+ Add date</button>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:8px;">
            ${(s.publicHolidays || []).length ? s.publicHolidays.slice().sort().map((d) => `<span class="pill pill-other">${d} <button data-action="settings-remove-holiday" data-date="${d}" style="border:none;background:none;cursor:pointer;color:inherit;margin-left:4px;">✕</button></span>`).join('') : '<p class="helptext" style="margin:0;">No public holidays configured yet.</p>'}
          </div>
        </div>
      </div>

      <div class="card" style="margin-bottom:18px;">
        <h3 style="margin-bottom:14px;">Delivery Performance settings</h3>
        <form data-onsubmit="settings-save-delivery">
          <div class="field-row" style="margin-bottom:12px;">
            <div class="field"><label class="field-label">Submission reference format</label><input type="text" name="submissionPrefixFormat" value="${esc(s.submissionPrefixFormat || 'SUB-{NUMBER}')}"></div>
            <div class="field"><label class="field-label">Next number</label><input type="number" name="nextSubmissionNumber" value="${s.nextSubmissionNumber || 1}"></div>
          </div>
          <div class="field" style="margin-bottom:12px;"><label><input type="checkbox" name="screenshotRequired" ${s.screenshotRequired ? 'checked' : ''}> Require a screenshot before a driver can finish work</label></div>
          <button class="btn btn-primary" type="submit">Save delivery settings</button>
        </form>
        <div style="margin-top:18px;padding-top:16px;border-top:1px solid var(--line);">
          <label class="field-label">Failure reasons (shown to drivers when they report a failed delivery)</label>
          <div class="field-row" style="margin:8px 0 12px;">
            <div class="field"><input type="text" id="newFailureReason" placeholder="e.g. Site closed"></div>
            <button type="button" class="btn" data-action="settings-add-failure-reason">+ Add reason</button>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:8px;">
            ${(s.failureReasons || []).length ? s.failureReasons.map((r) => `<span class="pill pill-other">${esc(r)} <button data-action="settings-remove-failure-reason" data-reason="${esc(r)}" style="border:none;background:none;cursor:pointer;color:inherit;margin-left:4px;">✕</button></span>`).join('') : '<p class="helptext" style="margin:0;">No failure reasons configured yet.</p>'}
          </div>
        </div>
      </div>

      ${platformSettingsCards()}
      <div class="card" style="margin-bottom:18px;">
        <h3 style="margin-bottom:6px;">Users &amp; access</h3>
        <p class="helptext" style="margin-bottom:12px;">Main Admins, Admins, Managers and Staff are managed on the Users and access page. Driver and Labour app logins are set up on the Drivers and Labour pages.</p>
        <button class="btn" data-action="nav" data-route="users">Open Users and access</button>
      </div>
    `;
  }

  // Sign-in
  //
  // Everyone signs in with their mobile number, email or username plus their
  // password (drivers and labour can still use their 4-digit PIN). Admin-type
  // logins (Main Admin, Manager, Staff, Sub-Admin) then enter the 6-digit code
  // from their authenticator app. Accounts still on an old PIN are taken
  // through a one-time setup: new password, then authenticator.
  const gateUi = { stage: 'login', identifier: '', secret: '', ticket: '', needs: [], choose: [], via: '', codeEmail: '', newEmail: false, hasRecovery: false, recovery: [], pendingUser: null, name: '', message: '', error: '', busy: false, useRecovery: false, emailEnabled: false };
  let switchingUser = false;
  let gateSubmitting = false;
  const ROLE_LABELS = { admin: 'Main Admin', subadmin: 'Admin', subcontractor: 'Sub-contractor', manager: 'Manager', staff: 'Staff', payments: 'Payments', support: 'Customer service', driver: 'Driver', labour: 'Labour' };
  const roleLabel = (r) => ROLE_LABELS[String(r || '').toLowerCase()] || String(r || '');

  function gateReset(stage, extra) {
    Object.assign(gateUi, { stage: stage || 'login', secret: '', ticket: '', needs: [], choose: [], via: '', codeEmail: '', newEmail: false, hasRecovery: false, recovery: [], pendingUser: null, error: '', busy: false, useRecovery: false }, extra || {});
  }

  // Return to the sign-in screen without a full page reload, clearing the
  // previous person's page and data so it is never shown to the next person.
  function showLoginGate(options) {
    options = options || {};
    stopIdleTimer();
    const wasSignedIn = !!state.session;
    state.session = null;
    state.route = 'dashboard';
    state.recordsFilter = null;
    gateSubmitting = false;
    clearPersistedSession();
    if (wasSignedIn && options.logout !== false && state.remoteDb && state.db && state.db.authLogout) state.db.authLogout().catch((error) => console.warn('UMA remote logout:', error));
    try { if (location.hash) history.replaceState(null, '', location.pathname + location.search); } catch (e) { location.hash = ''; }
    closeModal();
    window.__confirmResolve = null;
    document.getElementById('mobilenav').classList.add('hidden');
    document.getElementById('drawer-backdrop').classList.add('hidden');
    document.getElementById('shell').classList.add('hidden');
    document.getElementById('content').innerHTML = '';
    hideHome();
    const gate = document.getElementById('gate');
    gate.classList.remove('hidden');
    gateReset('login', { message: options.message || '' });
    renderGate();
  }

  async function authCall(path, body) {
    const res = await fetch(path, { method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    let data = {};
    try { data = await res.json(); } catch (e) {}
    return { ok: res.ok, status: res.status, data };
  }

  function gateField(id, label, input, hint) {
    return `<div class="auth-field"><label for="${id}">${esc(label)}</label>${input}${hint ? `<p class="auth-hint">${hint}</p>` : ''}</div>`;
  }
  function secretInput(id, name, autocomplete, extra) {
    return `<div class="auth-secret"><input id="${id}" name="${name}" type="password" autocomplete="${autocomplete}" spellcheck="false" autocapitalize="off" ${extra || ''} required><button type="button" class="auth-eye" data-action="auth-toggle-secret" data-for="${id}" aria-label="Show password">Show</button></div>`;
  }
  function passwordRules(id) {
    return `<ul class="auth-rules" id="${id}-rules" aria-live="polite">
      <li data-rule="len">At least 10 characters</li>
      <li data-rule="mix">Three of: lower-case, capitals, numbers, symbols</li>
      <li data-rule="match">Both entries match</li></ul>`;
  }
  function updatePasswordRules(form) {
    const pw = form.querySelector('[name="password"]'), pw2 = form.querySelector('[name="confirm"]');
    const list = form.querySelector('.auth-rules');
    if (!pw || !list) return;
    const v = pw.value || '';
    const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(v)).length;
    const set = (rule, ok) => { const li = list.querySelector(`[data-rule="${rule}"]`); if (li) li.classList.toggle('ok', ok); };
    set('len', v.length >= 10); set('mix', kinds >= 3); set('match', !!v && !!pw2 && pw2.value === v);
  }

  function authShell(title, sub, body, opts) {
    opts = opts || {};
    const brand = esc(state.settings.businessName || 'The Big Box Group');
    return `
      <div class="auth-wrap">
        <aside class="auth-side" aria-hidden="true">
          <img src="brand/big-box-group-logo-white.svg" alt="" width="200" height="59">
          <div class="auth-side-copy">
            <h2>Every block, shift and payment in one place.</h2>
            <p>Daily entry, routes, onboarding and pay for your delivery drivers and labour crews.</p>
            <ul class="auth-side-list"><li>Drivers and labour on their phones</li><li>Invoices and pay runs by company</li><li>Live routes from the Yennora warehouse</li></ul>
          </div>
          <div class="auth-side-foot">${brand}</div>
        </aside>
        <div class="auth-main">
          <div class="auth-logo"><img class="auth-logo-img" src="brand/big-box-group-logo.svg" alt="${brand}" width="220" height="65"></div>
          <div class="auth-card" role="region" aria-label="${esc(title)}">
            ${opts.step ? `<p class="auth-step">${esc(opts.step)}</p>` : ''}
            <h1 class="auth-title">${esc(title)}</h1>
            ${sub ? `<p class="auth-sub">${sub}</p>` : ''}
            ${gateUi.message ? `<div class="auth-note" role="status">${esc(gateUi.message)}</div>` : ''}
            ${gateUi.error ? `<div class="auth-error" role="alert">${esc(gateUi.error)}</div>` : ''}
            ${body}
          </div>
          <p class="auth-foot">For security you'll be signed out after a while without activity.</p>
        </div>
      </div>`;
  }

  let gateLastStage = '';
  function renderGate() {
    const gate = document.getElementById('gate');
    // Keep what the person typed when the same screen is drawn again (e.g. after an error).
    const kept = {};
    if (gateLastStage === gateUi.stage) gate.querySelectorAll('input[name]').forEach((i) => { if (i.type !== 'checkbox' && i.name !== 'code') kept[i.name] = i.value; });
    gateLastStage = gateUi.stage;
    const busy = gateUi.busy ? 'disabled aria-busy="true"' : '';
    const s = gateUi.stage;
    let html = '';
    if (s === 'signup') {
      html = authShell('Create the first Main Admin account', 'This is a new system. The first account becomes the Main Admin and can add everyone else.', `
        <form data-onsubmit="auth-signup" novalidate>
          ${gateField('su-name', 'Your full name', '<input id="su-name" name="name" autocomplete="name" required>')}
          ${gateField('su-mobile', 'Mobile number', '<input id="su-mobile" name="mobile" type="tel" inputmode="tel" autocomplete="tel" required>')}
          ${gateField('su-email', 'Email (sign-in codes are sent here)', '<input id="su-email" name="email" type="email" autocomplete="email" required>')}
          ${gateField('su-pw', 'Password', secretInput('su-pw', 'password', 'new-password'))}
          ${gateField('su-pw2', 'Confirm password', secretInput('su-pw2', 'confirm', 'new-password'))}
          ${passwordRules('su')}
          <button class="btn btn-primary auth-submit" type="submit" ${busy}>Create account</button>
        </form>`, { step: 'Step 1 of 2' });
    } else if (s === 'choose') {
      html = authShell('Choose your account', 'More than one account uses these details. Pick the one you want to use.', `
        <div class="auth-accounts">${gateUi.choose.map((a) => `
          <button type="button" class="auth-account" data-action="auth-choose" data-id="${esc(a.id)}" ${busy}>
            <span class="auth-avatar">${esc(String(a.name || 'U').slice(0, 2).toUpperCase())}</span>
            <span><strong>${esc(a.name)}</strong><small>${esc(roleLabel(a.role))}</small></span><span class="auth-chev" aria-hidden="true">›</span>
          </button>`).join('')}</div>
        <button type="button" class="btn btn-ghost auth-link" data-action="auth-back">Back to sign in</button>`);
    } else if (s === 'mfa') {
      const byEmail = gateUi.via === 'email';
      const intro = gateUi.useRecovery
        ? 'Enter one of the recovery codes you saved. Each code works once.'
        : byEmail
          ? `We emailed a 6-digit code to ${esc(gateUi.codeEmail)}. It works for 10 minutes.${gateUi.newEmail ? ' Entering it also confirms this is your email.' : ''}`
          : `Open your authenticator app and enter the 6-digit code for ${esc(state.settings.businessName || 'The Big Box Group')}.`;
      html = authShell(byEmail && !gateUi.useRecovery ? 'Check your email' : 'Enter your security code', intro, `
        <form data-onsubmit="auth-mfa" novalidate>
          ${gateUi.useRecovery
            ? gateField('mfa-code', 'Recovery code', '<input id="mfa-code" name="code" autocomplete="off" inputmode="numeric" placeholder="1234-5678" required>')
            : gateField('mfa-code', '6-digit code', '<input id="mfa-code" name="code" class="auth-code" autocomplete="one-time-code" inputmode="numeric" pattern="[0-9 ]*" maxlength="7" placeholder="123 456" required>')}
          <button class="btn btn-primary auth-submit" type="submit" ${busy}>Sign in</button>
        </form>
        ${byEmail && !gateUi.useRecovery ? `<p class="auth-hint">Not there? Check your spam folder, or <button type="button" class="link-btn" data-action="auth-mfa-resend" ${busy}>send a new code</button>.</p>` : ''}
        ${!byEmail || gateUi.hasRecovery || gateUi.useRecovery ? `<button type="button" class="btn btn-ghost auth-link" data-action="auth-recovery-toggle">${gateUi.useRecovery ? (byEmail ? 'Use the emailed code instead' : 'Use my authenticator app instead') : (byEmail ? 'Can\u2019t get to your email? Use a recovery code' : 'Lost your phone? Use a recovery code')}</button>` : ''}
        <button type="button" class="btn btn-ghost auth-link" data-action="auth-back">Back to sign in</button>`, { step: 'Step 2 of 2' });
    } else if (s === 'need-email') {
      html = authShell('Add your email', 'Each time you sign in we\u2019ll email you a 6-digit code, so nobody else can get in with just your password or PIN. Enter the email you want codes sent to.', `
        <form data-onsubmit="auth-need-email" novalidate>
          ${gateField('ne-email', 'Your email', '<input id="ne-email" name="email" type="email" autocomplete="email" autocapitalize="off" spellcheck="false" required>')}
          <button class="btn btn-primary auth-submit" type="submit" ${busy}>Send me a code</button>
        </form>
        <button type="button" class="btn btn-ghost auth-link" data-action="auth-back">Back to sign in</button>`, { step: 'Step 2 of 2' });
    } else if (s === 'setup-password') {
      html = authShell(gateUi.name ? `Welcome, ${gateUi.name.split(' ')[0]}` : 'Choose a password', 'Choose a strong password for your account. Don\u2019t reuse a password from another website.', `
        <form data-onsubmit="auth-setup-password" novalidate>
          ${gateField('sp-pw', 'New password', secretInput('sp-pw', 'password', 'new-password'))}
          ${gateField('sp-pw2', 'Confirm new password', secretInput('sp-pw2', 'confirm', 'new-password'))}
          ${passwordRules('sp')}
          <button class="btn btn-primary auth-submit" type="submit" ${busy}>Save password</button>
        </form>`, { step: 'Account setup' });
    } else if (s === 'recovery') {
      html = authShell('Save your recovery codes', 'If you lose your phone, each of these codes lets you sign in once. Keep them somewhere safe, like a password manager or a printed copy. They won\u2019t be shown again.', `
        <div class="auth-recovery" id="auth-recovery-codes">${gateUi.recovery.map((c) => `<code>${esc(c)}</code>`).join('')}</div>
        <div class="auth-row">
          <button type="button" class="btn" data-action="auth-recovery-copy">Copy codes</button>
          <button type="button" class="btn" data-action="auth-recovery-download">Download .txt</button>
        </div>
        <label class="auth-check"><input type="checkbox" id="auth-recovery-saved"> I've saved my recovery codes</label>
        <button type="button" class="btn btn-primary auth-submit" data-action="auth-recovery-done">Continue to ${esc(state.settings.businessName || 'The Big Box Group')}</button>`);
    } else if (s === 'register') {
      html = registerHtml(busy);
    } else if (s === 'verify') {
      html = verifyHtml(busy);
    } else if (s === 'forgot') {
      html = authShell('Reset your password', 'Enter the mobile number, email or username for your account. If it has an email address, we\u2019ll send a 6-digit code.', `
        <form data-onsubmit="auth-forgot" novalidate>
          ${gateField('fg-id', 'Mobile, email or username', `<input id="fg-id" name="identifier" autocomplete="username" value="${esc(gateUi.identifier)}" required>`)}
          <button class="btn btn-primary auth-submit" type="submit" ${busy}>Send reset code</button>
        </form>
        <p class="auth-hint">No email on your account? Ask your administrator to reset your login.</p>
        <button type="button" class="btn btn-ghost auth-link" data-action="auth-back">Back to sign in</button>`);
    } else if (s === 'reset') {
      html = authShell('Choose a new password', 'Enter the 6-digit code from the email, then your new password.', `
        <form data-onsubmit="auth-reset" novalidate>
          ${gateField('rs-code', 'Code from the email', '<input id="rs-code" name="code" class="auth-code" inputmode="numeric" autocomplete="one-time-code" maxlength="7" required>')}
          ${gateField('rs-pw', 'New password', secretInput('rs-pw', 'password', 'new-password'))}
          ${gateField('rs-pw2', 'Confirm new password', secretInput('rs-pw2', 'confirm', 'new-password'))}
          ${passwordRules('rs')}
          <button class="btn btn-primary auth-submit" type="submit" ${busy}>Change password</button>
        </form>
        <button type="button" class="btn btn-ghost auth-link" data-action="auth-back">Back to sign in</button>`);
    } else {
      html = authShell('Sign in', 'Use your mobile number, email or username.', `
        <form data-onsubmit="auth-login" novalidate>
          ${gateField('lg-id', 'Mobile, email or username', `<input id="lg-id" name="identifier" autocomplete="username" autocapitalize="off" spellcheck="false" value="${esc(gateUi.identifier)}" required>`)}
          ${gateField('lg-secret', 'Password or PIN', secretInput('lg-secret', 'secret', 'current-password'))}
          <button class="btn btn-primary auth-submit" type="submit" ${busy}>${gateUi.busy ? 'Signing in…' : 'Sign in'}</button>
        </form>
        <div class="auth-row auth-row-split">
          <button type="button" class="btn btn-ghost auth-link" data-action="auth-forgot">Forgot password?</button>
          ${state.registrationAvailable ? '<button type="button" class="btn btn-ghost auth-link" data-action="auth-register">New driver? Register</button>' : ''}
        </div>
        ${document.getElementById('home') ? '<a class="btn btn-ghost auth-link" href="#" data-home-back>Back to the website</a>' : ''}`);
    }
    gate.innerHTML = html;
    Object.keys(kept).forEach((name) => { const i = gate.querySelector(`input[name="${name}"]`); if (i && kept[name]) i.value = kept[name]; });
    const form = gate.querySelector('form'); if (form) updatePasswordRules(form);
    const first = Array.from(gate.querySelectorAll('input:not([type=checkbox])')).find((i) => !i.value) || gate.querySelector('input:not([type=checkbox])');
    if (first && !gateUi.busy) { try { first.focus({ preventScroll: true }); } catch (e) { first.focus(); } }
  }

  function authFailed(r, fallback) {
    gateUi.busy = false;
    if (r && r.data && r.data.restart) { gateReset('login', { error: r.data.error || 'Please sign in again.', identifier: gateUi.identifier }); return renderGate(); }
    gateUi.error = (r && r.data && r.data.error) || fallback || 'Something went wrong. Please try again.';
    renderGate();
  }

  /** Next step after any sign-in call. */
  async function handleAuthResult(r) {
    gateUi.busy = false; gateUi.error = '';
    const d = r.data || {};
    if (!r.ok) return authFailed(r);
    if (d.choose) { gateUi.stage = 'choose'; gateUi.choose = d.choose; return renderGate(); }
    if (d.verify) { gateUi.stage = 'verify'; gateUi.ticket = d.ticket; gateUi.verifyEmail = d.email || ''; gateUi.secret = ''; return renderGate(); }
    if (d.mfa) {
      Object.assign(gateUi, { stage: 'mfa', message: '', ticket: d.ticket, name: d.name || gateUi.name || '', secret: '', via: d.via || 'totp', codeEmail: d.email || '', newEmail: !!d.newEmail, hasRecovery: d.via !== 'email' || !!d.recovery, useRecovery: false });
      return renderGate();
    }
    if (d.needEmail) { Object.assign(gateUi, { stage: 'need-email', ticket: d.ticket, name: d.name || gateUi.name || '', secret: '' }); return renderGate(); }
    if (d.setup) {
      gateUi.ticket = d.ticket; gateUi.needs = d.needs || []; gateUi.name = d.name || gateUi.name; gateUi.secret = '';
      gateUi.message = '';
      gateUi.stage = 'setup-password';
      return renderGate();
    }
    if (d.user) {
      gateUi.secret = '';
      if (d.recoveryCodes && d.recoveryCodes.length) { gateUi.stage = 'recovery'; gateUi.recovery = d.recoveryCodes; gateUi.pendingUser = d.user; return renderGate(); }
      return enterApp(d.user);
    }
    return authFailed(r);
  }

  async function enterApp(user) {
    state.session = sessionFromStaff(user);
    gateReset('login', { message: '' });
    await loadAll();
    document.getElementById('gate').innerHTML = '';
    document.getElementById('gate').classList.add('hidden');
    gateSubmitting = false;
    state.route = homeRoute(state.session.role);
    try { history.replaceState(null, '', location.pathname + location.search + '#' + state.route); } catch (e) { location.hash = state.route; }
    boot2();
    startIdleTimer();
  }

  // Automatic sign-out after inactivity (admin-type logins)
  const idle = { tick: null, last: Date.now(), lastPing: Date.now(), warned: false, minutes: 0 };
  function startIdleTimer() {
    stopIdleTimer();
    const m = state.session && state.session.idleMinutes;
    if (!m) return;
    idle.minutes = m; idle.last = Date.now(); idle.lastPing = Date.now(); idle.warned = false;
    idle.tick = setInterval(checkIdle, 10000);
  }
  window.__umaOnSessionEnded = () => { if (state.session) showLoginGate({ message: 'Your session has ended. Please sign in again.', logout: false }); };
  function stopIdleTimer() { if (idle.tick) clearInterval(idle.tick); idle.tick = null; idle.warned = false; }
  function noteActivity() {
    idle.last = Date.now();
    if (idle.warned) { idle.warned = false; const w = document.getElementById('idle-warning'); if (w) w.remove(); }
  }
  let activityThrottle = 0;
  ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach((ev) => document.addEventListener(ev, () => {
    const now = Date.now();
    if (now - activityThrottle > 2000) { activityThrottle = now; noteActivity(); }
  }, { passive: true, capture: true }));
  function checkIdle() {
    if (!state.session || !idle.minutes) return;
    const now = Date.now();
    const left = idle.minutes * 60000 - (now - idle.last);
    if (left <= 0) { showLoginGate({ message: `You were signed out after ${idle.minutes} minutes without activity, to keep your account safe.` }); return; }
    // Keep the server session alive while the person is active but not saving anything.
    if (idle.last > idle.lastPing && now - idle.lastPing > 4 * 60000) { idle.lastPing = now; fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store' }).catch(() => {}); }
    if (left <= 60000 && !idle.warned) {
      idle.warned = true;
      const div = document.createElement('div');
      div.id = 'idle-warning'; div.className = 'idle-warning'; div.setAttribute('role', 'alertdialog');
      div.innerHTML = '<strong>Still there?</strong><span>You\u2019ll be signed out in about a minute because of inactivity.</span><button type="button" class="btn btn-primary btn-sm" data-action="idle-stay">Stay signed in</button>';
      document.body.appendChild(div);
    }
  }

  // Driver registration, onboarding, document review, notifications
  const STATUS_LABELS = {
    registration_started: 'Registration Started', documents_pending: 'Documents Pending', registration_submitted: 'Registration Submitted',
    under_review: 'Under Review', info_required: 'Additional Information Required', rejected: 'Rejected', approved: 'Approved',
    suspended: 'Suspended', compliance_overdue: 'Expired / Compliance Overdue',
  };
  const statusText = (s) => STATUS_LABELS[s] || s || '';
  const statusPill = (s) => `<span class="st-pill st-${esc(s || 'approved')}">${esc(statusText(s || 'approved'))}</span>`;
  const WORKING = ['approved', 'compliance_overdue'];
  const STATE_CODES = ['NSW', 'VIC', 'QLD', 'WA', 'SA', 'TAS', 'ACT', 'NT'];
  const VEHICLE_TYPES = ['Car', 'Van', 'Ute', 'Truck', 'Motorbike', 'Bicycle', 'Other'];

  // Registration (sign-in screen)
  async function startRegistration() {
    const code = (location.hash.match(/^#register=([A-Za-z0-9]+)/) || [])[1] || '';
    const invite = (location.hash.match(/^#invite=([A-Za-z0-9]+)/) || [])[1] || '';
    gateReset('register', { message: '' });
    gateUi.reg = { loading: true, code, invite };
    renderGate();
    try {
      const r = await fetch('/api/register/options' + (invite ? `?invite=${encodeURIComponent(invite)}` : code ? `?code=${encodeURIComponent(code)}` : ''));
      gateUi.reg = Object.assign(await r.json(), { code, invite });
    } catch (e) { gateUi.reg = { open: false, companies: [], code, invite }; }
    renderGate();
  }
  function registerHtml(busy) {
    const reg = gateUi.reg || {};
    if (reg.loading) return authShell('Driver registration', 'Loading…', '');
    if (reg.inviteInvalid) return authShell('This sign-up link has expired', 'The link may be more than 30 days old, or it was cancelled. Ask the person who sent it for a new one.', `<button type="button" class="btn btn-ghost auth-link" data-action="auth-back">Back to sign in</button>`);
    if (!reg.open || !(reg.companies || []).length) {
      return authShell('Driver registration', 'Registration isn\u2019t open right now. If a company sent you a registration link, open that link instead.', `<button type="button" class="btn btn-ghost auth-link" data-action="auth-back">Back to sign in</button>`);
    }
    const one = reg.companies.length === 1;
    const pre = reg.prefill || {};
    return authShell('Register as a driver', `${reg.viaInvite && reg.invitedBy ? `${esc(reg.invitedBy)} invited you. ` : ''}Create your account, then complete your profile and upload your documents. ${one ? `You\u2019re joining <strong>${esc(reg.companies[0].name)}</strong>.` : ''}`, `
      <form data-onsubmit="auth-register" novalidate>
        ${one ? `<input type="hidden" name="companyId" value="${esc(reg.companies[0].id)}">` : gateField('rg-company', 'Company you\u2019re driving for', `<select id="rg-company" name="companyId" required><option value="">Choose…</option>${reg.companies.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('')}</select>`)}
        ${gateField('rg-name', 'Full name', `<input id="rg-name" name="name" autocomplete="name" value="${esc(pre.name || '')}" required>`)}
        ${gateField('rg-email', 'Email', `<input id="rg-email" name="email" type="email" autocomplete="email" value="${esc(pre.email || '')}" required>`, 'We\u2019ll send a code to check it\u2019s yours.')}
        ${gateField('rg-mobile', 'Mobile number', `<input id="rg-mobile" name="mobile" type="tel" inputmode="tel" autocomplete="tel" value="${esc(pre.mobile || '')}" required>`)}
        ${gateField('rg-pw', 'Password', secretInput('rg-pw', 'password', 'new-password'))}
        ${gateField('rg-pw2', 'Confirm password', secretInput('rg-pw2', 'confirm', 'new-password'))}
        ${passwordRules('rg')}
        <label class="auth-check"><input type="checkbox" name="consent" value="1"> I agree to my details and documents being securely stored and checked for driver onboarding.</label>
        <button class="btn btn-primary auth-submit" type="submit" ${busy}>Create account</button>
      </form>
      <button type="button" class="btn btn-ghost auth-link" data-action="auth-back">Already registered? Sign in</button>`, { step: 'Step 1 of 2 · Account' });
  }
  function verifyHtml(busy) {
    return authShell('Check your email', `We sent a 6-digit code to <strong>${esc(gateUi.verifyEmail || 'your email')}</strong>. Enter it to confirm your account.`, `
      <form data-onsubmit="auth-verify" novalidate>
        ${gateField('vf-code', '6-digit code', '<input id="vf-code" name="code" class="auth-code" inputmode="numeric" autocomplete="one-time-code" maxlength="7" required>')}
        <button class="btn btn-primary auth-submit" type="submit" ${busy}>Confirm and continue</button>
      </form>
      <button type="button" class="btn btn-ghost auth-link" data-action="auth-resend">Send a new code</button>
      <p class="auth-hint">Can\u2019t see it? Check your junk or spam folder.</p>`, { step: 'Step 2 of 2 · Confirm email' });
  }

  // Driver's own onboarding / profile page
  const onbUi = { step: '', busy: false };
  async function loadOnboarding() {
    if (!state.session || state.session.role !== 'driver') return null;
    try {
      const r = await fetch('/api/onboarding/me');
      if (r.ok) state.onb = await r.json();
    } catch (e) {}
    return state.onb;
  }
  function onbStatus() { return state.onb ? state.onb.status : 'approved'; }
  function driverCanWork() { return !state.session || state.session.role !== 'driver' || !state.onb || WORKING.includes(state.onb.status); }

  const ONB_STEPS = [
    ['personal', 'Personal details'], ['contact', 'Contact & address'], ['vehicle', 'Vehicle'], ['emergency', 'Emergency contact'], ['bank', 'Bank details'], ['documents', 'Documents'], ['review', 'Review & submit'],
  ];
  function stepDone(key, r) {
    if (['personal', 'contact', 'vehicle', 'emergency', 'bank'].includes(key)) return !r.profileMissing[key];
    if (key === 'documents') return !r.docsMissing.length && !r.docsRejected.length && !r.docsExpired.length;
    return false;
  }
  function statusBanner(p) {
    const s = p.status, d = p.driver || {};
    const map = {
      registration_started: ['info', 'Let\u2019s get you set up', 'Complete each section below, upload your documents, then submit your application.'],
      documents_pending: ['info', 'Almost there', 'Your details are done. Upload the documents still needed, then submit.'],
      registration_submitted: ['info', 'Application submitted', 'Thanks — your application is waiting for review. We\u2019ll let you know as soon as it\u2019s checked.'],
      under_review: ['info', 'Being reviewed', 'Your application is being checked now. You\u2019ll get a notification with the result.'],
      info_required: ['warn', 'More information needed', (d.infoRequest && d.infoRequest.message) || 'Please check the notes below, update your application and submit it again.'],
      rejected: ['bad', 'Application not approved', d.statusReason || 'Your application was not approved.'],
      approved: ['ok', 'You\u2019re approved', 'Keep your details and documents up to date. We\u2019ll remind you before anything expires.'],
      suspended: ['bad', 'Account suspended', d.statusReason || 'Your driver account is suspended. Contact your company for details.'],
      compliance_overdue: ['bad', 'A document has expired', 'Upload the current version of the highlighted document so you can keep working.'],
    };
    const [tone, title, text] = map[s] || ['info', statusText(s), ''];
    return `<div class="banner banner-${tone}" role="status"><strong>${esc(title)}</strong><span>${esc(text)}</span></div>`;
  }
  function field(label, input, hint) { return `<div class="field"><label class="field-label">${esc(label)}</label>${input}${hint ? `<p class="helptext">${hint}</p>` : ''}</div>`; }
  function opt(list, value, blank) { return (blank ? `<option value="">${esc(blank)}</option>` : '') + list.map((v) => `<option ${String(value || '') === v ? 'selected' : ''}>${esc(v)}</option>`).join(''); }

  function onbSectionForm(key, d, locked) {
    const dis = locked ? 'disabled' : '';
    const a = d.address || {}, v = d.vehicle || {}, e = d.emergencyContact || {};
    const body = {
      personal: `<div class="form-grid">
          ${field('First name', `<input name="firstName" value="${esc(d.firstName || '')}" autocomplete="given-name" ${dis}>`)}
          ${field('Last name', `<input name="lastName" value="${esc(d.lastName || '')}" autocomplete="family-name" ${dis}>`)}
          ${field('Date of birth', `<input name="dateOfBirth" type="date" value="${esc(d.dateOfBirth || '')}" autocomplete="bday" ${dis}>`)}
          ${field('Driver\u2019s licence number', `<input name="licenceNumber" value="${esc(d.licenceNumber || '')}" autocomplete="off" ${dis}>`)}
          ${field('Licence state', `<select name="licenceState" ${dis}>${opt(STATE_CODES, d.licenceState, 'Choose…')}</select>`)}
          ${field('ABN (if you have one)', `<input name="abn" value="${esc(d.abn || '')}" inputmode="numeric" ${dis}>`)}
        </div>`,
      contact: `<div class="form-grid">
          ${field('Mobile', `<input name="mobile" type="tel" value="${esc(d.mobile || '')}" autocomplete="tel" ${dis}>`)}
          ${field('Email', `<input name="email" type="email" value="${esc(d.email || '')}" autocomplete="email" ${dis}>`)}
        </div>
        <div class="form-grid">
          ${field('Street address', `<input name="line1" value="${esc(a.line1 || '')}" autocomplete="address-line1" ${dis}>`)}
          ${field('Unit / building (optional)', `<input name="line2" value="${esc(a.line2 || '')}" autocomplete="address-line2" ${dis}>`)}
          ${field('Suburb', `<input name="suburb" value="${esc(a.suburb || '')}" autocomplete="address-level2" ${dis}>`)}
          ${field('State', `<select name="state" ${dis}>${opt(STATE_CODES, a.state, 'Choose…')}</select>`)}
          ${field('Postcode', `<input name="postcode" value="${esc(a.postcode || '')}" inputmode="numeric" maxlength="4" autocomplete="postal-code" ${dis}>`)}
        </div>`,
      vehicle: `<div class="form-grid">
          ${field('Vehicle type', `<select name="type" ${dis}>${opt(VEHICLE_TYPES, v.type, 'Choose…')}</select>`)}
          ${field('Registration number', `<input name="rego" value="${esc(v.rego || '')}" autocomplete="off" ${dis}>`)}
          ${field('Registration state', `<select name="regoState" ${dis}>${opt(STATE_CODES, v.regoState, 'Choose…')}</select>`)}
          ${field('Make', `<input name="make" value="${esc(v.make || '')}" placeholder="e.g. Toyota" ${dis}>`)}
          ${field('Model', `<input name="model" value="${esc(v.model || '')}" placeholder="e.g. HiAce" ${dis}>`)}
          ${field('Year', `<input name="year" value="${esc(v.year || '')}" inputmode="numeric" maxlength="4" ${dis}>`)}
          ${field('Colour', `<input name="colour" value="${esc(v.colour || '')}" ${dis}>`)}
        </div>`,
      emergency: `<div class="form-grid">
          ${field('Contact name', `<input name="name" value="${esc(e.name || '')}" ${dis}>`)}
          ${field('Relationship', `<input name="relationship" value="${esc(e.relationship || '')}" placeholder="e.g. Partner, parent" ${dis}>`)}
          ${field('Phone', `<input name="phone" type="tel" value="${esc(e.phone || '')}" ${dis}>`)}
        </div>`,
    }[key];
    return `<form data-onsubmit="onb-save" data-section="${key}" class="onb-form">${body}
      ${locked ? '' : `<div class="form-actions"><button class="btn btn-primary" type="submit">Save and continue</button></div>`}</form>`;
  }

  function docExpiryText(doc) {
    if (!doc.expiryDate) return 'No expiry date';
    if (doc.daysToExpiry < 0) return `<span class="txt-bad">Expired ${esc(fmtDateHuman(doc.expiryDate))}</span>`;
    if (doc.daysToExpiry <= 30) return `<span class="txt-warn">Expires ${esc(fmtDateHuman(doc.expiryDate))} (${doc.daysToExpiry} day${doc.daysToExpiry === 1 ? '' : 's'})</span>`;
    return `Expires ${esc(fmtDateHuman(doc.expiryDate))}`;
  }
  const DOC_STATUS = { pending: 'Waiting for review', approved: 'Approved', rejected: 'Needs replacing', expired: 'Expired', replaced: 'Replaced' };
  function docBadge(doc) {
    const s = doc.expired && doc.status === 'approved' ? 'expired' : doc.status;
    return `<span class="doc-badge doc-${esc(s)}">${esc(DOC_STATUS[s] || s)}</span>`;
  }

  function onbDocumentsHtml(p, locked, forReviewer) {
    const docs = p.documents || [];
    return `<div class="doc-list">${p.documentTypes.map((t) => {
      const mine = docs.filter((d) => d.type === t.key && d.status !== 'replaced');
      const latest = mine[0];
      const older = mine.slice(1);
      return `<div class="doc-row ${latest ? '' : 'doc-missing'}">
        <div class="doc-main">
          <div class="doc-title">${esc(t.label)} ${t.required ? '<span class="req">Required</span>' : '<span class="muted">Optional</span>'}</div>
          ${t.help ? `<div class="helptext">${esc(t.help)}</div>` : ''}
          ${latest ? `<div class="doc-current">${docBadge(latest)} <span>${docExpiryText(latest)}</span> · <a href="/api/documents/${esc(latest.id)}/file" target="_blank" rel="noopener">View ${latest.mime === 'application/pdf' ? 'PDF' : 'photo'}</a> <span class="muted">· uploaded ${esc(fmtWhen(latest.uploadedAt))}</span></div>
            ${latest.status === 'rejected' && latest.rejectionReason ? `<div class="doc-reason">Reason: ${esc(latest.rejectionReason)}</div>` : ''}
            ${forReviewer && latest.status === 'pending' ? `<div class="doc-review-actions"><button class="btn btn-sm btn-primary" data-action="doc-approve" data-id="${esc(latest.id)}">Approve</button><button class="btn btn-sm btn-danger" data-action="doc-reject" data-id="${esc(latest.id)}">Reject</button></div>` : ''}
            ${forReviewer && latest.status === 'approved' && hasReviewPerm('documents.review') ? `<div class="doc-review-actions"><button class="btn btn-sm" data-action="doc-reject" data-id="${esc(latest.id)}">Reject this document</button></div>` : ''}
            ${older.filter((o) => o.status === 'approved' && !o.expired).map((o) => `<div class="helptext">Still valid until the new one is approved: approved document ${docExpiryText(o)} · <a href="/api/documents/${esc(o.id)}/file" target="_blank" rel="noopener">view</a></div>`).join('')}`
            : '<div class="doc-current"><span class="doc-badge doc-missing">Not uploaded</span></div>'}
        </div>
        ${locked ? '' : `<div class="doc-upload">
          <form data-onsubmit="doc-upload" data-type="${esc(t.key)}" data-driver="${forReviewer ? esc(p.driver.id) : ''}" class="doc-upload-form">
            ${t.expiry !== 'none' ? `<label class="mini-label">Expiry date${t.expiry === 'required' ? '' : ' (if any)'}<input type="date" name="expiry" min="${esc(p.today)}" ${t.expiry === 'required' ? 'required' : ''}></label>` : ''}
            <label class="btn btn-sm file-btn">${latest ? 'Upload new' : 'Choose file'}<input type="file" name="file" accept="application/pdf,image/*" data-onchange="doc-file-picked" hidden></label>
            <span class="file-name muted"></span>
            <button class="btn btn-sm btn-primary" type="submit">Upload</button>
          </form>
          ${!forReviewer && latest && latest.status === 'pending' ? `<button class="link-btn" data-action="doc-delete" data-id="${esc(latest.id)}">Remove</button>` : ''}
        </div>`}
      </div>`;
    }).join('')}</div>
    <p class="helptext">PDFs or photos up to 10 MB. Photos are resized automatically. Make sure every corner and all the writing can be read.</p>`;
  }

  function historyHtml(list) {
    if (!list || !list.length) return '<p class="helptext">Nothing yet.</p>';
    return `<ol class="timeline">${list.slice(0, 40).map((h) => `<li><span class="tl-when">${esc(fmtWhen(h.at))}</span><span class="tl-what">${esc(h.summary)}</span>${h.byName && h.byName !== 'System' ? `<span class="tl-who">${esc(h.byName)}</span>` : ''}</li>`).join('')}</ol>`;
  }

  function viewOnboarding() {
    const p = state.onb;
    if (!p) { loadOnboarding().then(() => { if (state.route === 'onboarding') renderView(); }); return '<div class="card"><p class="helptext">Loading your application…</p></div>'; }
    const r = p.readiness, s = p.status;
    const editableApp = ['registration_started', 'documents_pending', 'info_required'].includes(s);
    const approvedLike = ['approved', 'compliance_overdue', 'suspended'].includes(s);
    const lockedProfile = !(editableApp || approvedLike);
    const lockedDocs = !(editableApp || approvedLike) || s === 'rejected';
    if (!onbUi.step) onbUi.step = approvedLike ? 'documents' : (ONB_STEPS.find(([k]) => !stepDone(k, r)) || ONB_STEPS[ONB_STEPS.length - 1])[0];
    const steps = ONB_STEPS.filter(([k]) => !(approvedLike && k === 'review'));
    const stepper = `<nav class="stepper" aria-label="Application steps">${steps.map(([k, label], i) => `
      <button class="step ${onbUi.step === k ? 'active' : ''} ${stepDone(k, r) ? 'done' : ''}" data-action="onb-step" data-step="${k}">
        <span class="step-num">${stepDone(k, r) ? '✓' : i + 1}</span><span class="step-label">${esc(label)}</span></button>`).join('')}</nav>`;
    let section = '';
    const cur = onbUi.step;
    if (['personal', 'contact', 'vehicle', 'emergency'].includes(cur)) {
      const missing = r.profileMissing[cur];
      section = `<div class="card"><h2 class="card-title">${esc((ONB_STEPS.find(([k]) => k === cur) || [])[1])}</h2>${missing && !lockedProfile ? '<p class="helptext">Fill in every field to finish this section.</p>' : ''}${onbSectionForm(cur, p.driver, lockedProfile)}</div>`;
    } else if (cur === 'bank') {
      section = `<div class="card"><h2 class="card-title">Bank details</h2>${bankFormHtml(lockedProfile && !approvedLike)}</div>`;
    } else if (cur === 'documents') {
      section = `<div class="card"><h2 class="card-title">Documents</h2>${onbDocumentsHtml(p, lockedDocs, false)}</div>`;
    } else {
      const issues = [];
      Object.keys(r.profileMissing).forEach((k) => issues.push(`Finish <strong>${esc((ONB_STEPS.find(([x]) => x === k) || [])[1])}</strong>`));
      r.docsMissing.forEach((k) => issues.push(`Upload your <strong>${esc((p.documentTypes.find((t) => t.key === k) || {}).label || k)}</strong>`));
      r.docsRejected.forEach((k) => issues.push(`Replace your <strong>${esc((p.documentTypes.find((t) => t.key === k) || {}).label || k)}</strong> (rejected)`));
      r.docsExpired.forEach((k) => issues.push(`Replace your <strong>${esc((p.documentTypes.find((t) => t.key === k) || {}).label || k)}</strong> (expired)`));
      section = `<div class="card"><h2 class="card-title">Review &amp; submit</h2>
        ${issues.length ? `<p>Before you can submit:</p><ul class="todo">${issues.map((i) => `<li>${i}</li>`).join('')}</ul>` : '<p>Everything is filled in. Check your details, then submit your application for review.</p>'}
        ${editableApp ? `<button class="btn btn-primary" data-action="onb-submit" ${issues.length ? 'disabled' : ''}>Submit application</button>` : `<p class="helptext">Current status: ${statusPill(s)}</p>`}
      </div>`;
    }
    return `
      <div class="view-header"><div><h1>${approvedLike ? 'My Profile & Documents' : 'Driver Application'}</h1><div class="sub">${esc((p.companies || []).map((c) => c.name).join(', '))}</div></div><div>${statusPill(s)}</div></div>
      ${statusBanner(p)}
      ${!approvedLike ? `<div class="progress-wrap"><div class="progress-label"><span>Application progress</span><strong>${r.percent}%</strong></div><div class="progress" role="progressbar" aria-valuenow="${r.percent}" aria-valuemin="0" aria-valuemax="100"><span style="width:${r.percent}%"></span></div></div>` : ''}
      <div class="onb-layout">
        <div>${stepper}</div>
        <div class="onb-main">${section}
          <div class="card"><h3>History</h3>${historyHtml(p.history)}</div>
        </div>
      </div>`;
  }


  // Bank details (drivers in their application, labour on My pay slips). The
  // server keeps them encrypted and apart from the profile; the person only ever
  // sees the last 3 digits of their account number back.
  const bankUi = { data: null, loading: false, editing: false };
  async function loadMyBank(force) {
    if (bankUi.loading || (bankUi.data && !force)) return;
    bankUi.loading = true;
    try { const r = await fetch('/api/bank/me', { credentials: 'same-origin', cache: 'no-store' }); bankUi.data = r.ok ? await r.json() : { set: false }; }
    catch (e) { bankUi.data = { set: false }; }
    finally { bankUi.loading = false; }
    renderView();
  }
  function bankFormHtml(locked) {
    if (!bankUi.data) { loadMyBank(); return '<p class="helptext">Loading…</p>'; }
    const b = bankUi.data;
    const privacy = '<p class="helptext">Your pay goes into this account. Only the office\u2019s payments team and Main Admins can see these details. They\u2019re stored encrypted, and you\u2019ll get an email if they\u2019re ever changed.</p>';
    if (b.set && !bankUi.editing) {
      return `${privacy}
        <dl class="kv"><dt>Account name</dt><dd>${esc(b.accountName)}</dd><dt>BSB</dt><dd>${esc(b.bsb.length === 6 ? b.bsb.slice(0, 3) + '-' + b.bsb.slice(3) : b.bsb)}</dd><dt>Account number</dt><dd>${esc(b.account)}</dd></dl>
        ${locked ? '' : '<div class="modal-actions" style="justify-content:flex-start;"><button class="btn" data-action="bank-edit">Change bank details</button></div>'}`;
    }
    return `${privacy}
      <form data-onsubmit="bank-save" class="bank-form" autocomplete="off">
        <div class="form-grid">
          <div class="field" style="grid-column:1/-1;"><label class="field-label" for="bk-name">Account name</label><input id="bk-name" name="accountName" value="${esc(b.accountName || '')}" autocomplete="name" ${locked ? 'disabled' : ''} required></div>
          <div class="field"><label class="field-label" for="bk-bsb">BSB</label><input id="bk-bsb" name="bsb" inputmode="numeric" placeholder="062-000" maxlength="7" value="${b.set ? esc(b.bsb.slice(0, 3) + '-' + b.bsb.slice(3)) : ''}" ${locked ? 'disabled' : ''} required></div>
          <div class="field"><label class="field-label" for="bk-acc">Account number</label><input id="bk-acc" name="accountNumber" inputmode="numeric" maxlength="12" placeholder="${b.set ? 'Enter the full number again' : '12345678'}" ${locked ? 'disabled' : ''} required></div>
        </div>
        ${locked ? '' : `<div class="modal-actions" style="justify-content:flex-start;">${b.set ? '<button type="button" class="btn" data-action="bank-cancel">Cancel</button>' : ''}<button class="btn btn-primary" type="submit">Save bank details</button></div>`}
      </form>`;
  }

  // Reviewers: applications, driver review, documents
  const appsUi = { loaded: false, loading: false, drivers: [], tab: 'review', q: '', company: '' };
  function hasReviewPerm(p) {
    const s = state.session;
    if (!s) return false;
    if (s.role === 'admin' || s.role === 'manager') return true;
    return s.role === 'subadmin' && Array.isArray(s.permissions) && s.permissions.includes(p);
  }
  async function loadApplications(force) {
    if (appsUi.loading || (appsUi.loaded && !force)) return;
    appsUi.loading = true;
    try { const r = await fetch('/api/onboarding/applications'); const b = await r.json(); if (!r.ok) throw new Error(b.error); appsUi.drivers = b.drivers; appsUi.loaded = true; }
    catch (e) { toast(e.message || 'Could not load applications.', 'err'); }
    finally { appsUi.loading = false; }
    if (['applications', 'dashboard'].includes(state.route)) renderView();
  }
  const APP_TABS = [
    ['review', 'Needs review', ['registration_submitted', 'under_review']],
    ['info', 'Info requested', ['info_required']],
    ['progress', 'In progress', ['registration_started', 'documents_pending']],
    ['approved', 'Approved', ['approved']],
    ['overdue', 'Compliance overdue', ['compliance_overdue']],
    ['suspended', 'Suspended', ['suspended']],
    ['rejected', 'Rejected', ['rejected']],
    ['all', 'All drivers', null],
  ];
  function viewApplications() {
    if (!appsUi.loaded) { loadApplications(); return '<div class="view-header"><div><h1>Driver onboarding</h1></div></div><div class="card"><p class="helptext">Loading…</p></div>'; }
    const q = appsUi.q.trim().toLowerCase();
    const counts = {};
    APP_TABS.forEach(([id, , st]) => { counts[id] = appsUi.drivers.filter((d) => !st || st.includes(d.status)).length; });
    const tab = APP_TABS.find((t) => t[0] === appsUi.tab) || APP_TABS[0];
    const rows = appsUi.drivers.filter((d) => (!tab[2] || tab[2].includes(d.status)) && (!appsUi.company || d.companyIds.includes(appsUi.company)) && (!q || `${d.name} ${d.email} ${d.mobile} ${d.vehicle}`.toLowerCase().includes(q)))
      .sort((a, b) => String(a.submittedAt || a.registeredAt).localeCompare(String(b.submittedAt || b.registeredAt)));
    const companies = state.companies.filter((c) => (c.type || 'delivery') !== 'labour');
    return `
      <div class="view-header"><div><h1>Driver onboarding</h1><div class="sub">Applications, approvals and driver compliance</div></div>
        <div class="view-actions"><button class="btn" data-action="nav" data-route="documents">All documents</button></div></div>
      <div class="tabs" role="tablist">${APP_TABS.map(([id, label]) => `<button class="tab ${appsUi.tab === id ? 'active' : ''}" data-action="apps-tab" data-tab="${id}">${label} <span class="tab-count">${counts[id]}</span></button>`).join('')}</div>
      <div class="toolbar">
        <input type="search" class="search" placeholder="Search name, email, mobile or rego" value="${esc(appsUi.q)}" data-onchange="apps-search" aria-label="Search drivers">
        ${companies.length > 1 ? `<select data-onchange="apps-company" aria-label="Company"><option value="">All companies</option>${companies.map((c) => `<option value="${esc(c.id)}" ${appsUi.company === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>` : ''}
      </div>
      <div class="table-wrap"><table class="data"><thead><tr><th>Driver</th><th>Company</th><th>Status</th><th>Progress</th><th>Documents</th><th>Next expiry</th><th>Submitted</th><th></th></tr></thead><tbody>
      ${rows.length ? rows.map((d) => `<tr>
        <td><div class="cell-title">${esc(d.name)}</div><div class="cell-sub">${esc([d.email, d.mobile].filter(Boolean).join(' · '))}${d.vehicle ? `<br>${esc(d.vehicle)}` : ''}</div></td>
        <td class="cell-wrap">${esc(d.companyNames.join(', ') || '—')}</td>
        <td>${statusPill(d.status)}</td>
        <td><div class="mini-progress"><span style="width:${d.percent}%"></span></div><span class="muted">${d.percent}%</span></td>
        <td class="cell-wrap">${[d.docsPending ? `<span class="txt-info">${d.docsPending} to review</span>` : '', d.docsMissing ? `${d.docsMissing} missing` : '', d.docsRejected ? `<span class="txt-bad">${d.docsRejected} rejected</span>` : '', d.docsExpired ? `<span class="txt-bad">${d.docsExpired} expired</span>` : ''].filter(Boolean).join(' · ') || '<span class="txt-ok">Complete</span>'}</td>
        <td class="nowrap">${d.nextExpiry ? esc(fmtDateHuman(d.nextExpiry)) : '—'}</td>
        <td class="nowrap">${d.submittedAt ? esc(fmtWhen(d.submittedAt)) : '—'}</td>
        <td class="cell-actions"><button class="btn btn-sm" data-action="nav" data-route="driver-review/${esc(d.id)}">Open</button></td></tr>`).join('') : '<tr><td colspan="8"><div class="empty-state">No drivers here.</div></td></tr>'}
      </tbody></table></div>`;
  }

  const reviewUi = { id: '', packet: null, loading: false };
  async function loadReview(id) {
    reviewUi.loading = true; reviewUi.id = id;
    try { const r = await fetch('/api/onboarding/driver/' + encodeURIComponent(id)); const b = await r.json(); if (!r.ok) throw new Error(b.error); reviewUi.packet = b; }
    catch (e) { toast(e.message || 'Could not load this driver.', 'err'); reviewUi.packet = null; }
    finally { reviewUi.loading = false; }
    if (String(state.route).startsWith('driver-review')) renderView();
  }
  // Bank details on the driver's page: full numbers only for Main Admins with finance access.
  const reviewBank = { id: '', data: null, loading: false };
  function reviewBankHtml(id, d) {
    const finance = state.session && state.session.role === 'admin' && hasPerm('finance.view');
    if (!finance) return d.bankDetailsSet ? '<p>Added by the driver. Only Main Admins with finance access and the payments team can see them.</p>' : '<p class="txt-warn">Not added yet</p>';
    if (reviewBank.id !== id) {
      reviewBank.id = id; reviewBank.data = null; reviewBank.loading = true;
      fetch('/api/bank/driver/' + encodeURIComponent(id), { credentials: 'same-origin', cache: 'no-store' }).then((r) => r.json()).then((b) => { reviewBank.data = b; }).catch(() => { reviewBank.data = { set: false }; }).finally(() => { reviewBank.loading = false; if (String(state.route).startsWith('driver-review')) renderView(); });
      return '<p class="helptext">Loading…</p>';
    }
    const b = reviewBank.data;
    if (!b) return '<p class="helptext">Loading…</p>';
    if (!b.set) return '<p class="txt-warn">Not added yet</p>';
    return `<dl class="kv"><dt>Account name</dt><dd>${esc(b.accountName)}</dd><dt>BSB</dt><dd>${esc(b.bsb)}</dd><dt>Account</dt><dd>${esc(b.accountNumber)}</dd><dt>Last changed</dt><dd>${esc(fmtWhen(b.updatedAt))}${b.updatedBy ? ' by ' + esc(b.updatedBy) : ''}</dd></dl>`;
  }
  function viewDriverReview() {
    const id = String(state.route).split('/')[1] || '';
    if (!id) return viewApplications();
    if (reviewUi.id !== id || (!reviewUi.packet && !reviewUi.loading)) { if (!reviewUi.loading) loadReview(id); return '<div class="card"><p class="helptext">Loading driver…</p></div>'; }
    const p = reviewUi.packet;
    if (!p) return '<div class="card"><p>Driver not found.</p></div>';
    const d = p.driver, s = p.status, r = p.readiness;
    const a = d.address || {}, v = d.vehicle || {}, e = d.emergencyContact || {};
    const can = (perm) => hasReviewPerm(perm);
    const btn = (action, label, cls, perm, from) => (can(perm) && from.includes(s) ? `<button class="btn ${cls}" data-action="drv-action" data-act="${action}">${label}</button>` : '');
    const actions = [
      btn('start_review', 'Start review', '', 'onboarding.review', ['registration_submitted']),
      btn('approve', 'Approve driver', 'btn-primary', 'onboarding.approve', ['registration_submitted', 'under_review', 'info_required', 'compliance_overdue', 'rejected']),
      btn('request_info', 'Ask for more information', '', 'onboarding.review', ['registration_submitted', 'under_review', 'approved', 'compliance_overdue']),
      btn('reject', 'Reject', 'btn-danger', 'onboarding.approve', ['registration_submitted', 'under_review', 'info_required', 'documents_pending', 'registration_started']),
      btn('suspend', 'Suspend', 'btn-danger', 'onboarding.approve', ['approved', 'compliance_overdue']),
      btn('reinstate', 'Reinstate', 'btn-primary', 'onboarding.approve', ['suspended']),
    ].join('');
    const kv = (rows) => `<dl class="kv">${rows.filter((x) => x[1]).map(([k, val]) => `<dt>${esc(k)}</dt><dd>${esc(val)}</dd>`).join('')}</dl>`;
    return `
      <div class="view-header"><div><div class="crumbs"><button class="link-btn" data-action="nav" data-route="applications">Driver onboarding</button> /</div><h1>${esc(d.name || 'Driver')}</h1><div class="sub">${esc((p.companies || []).map((c) => c.name).join(', '))}${d.invitedBy ? ` (invited by ${esc(d.invitedBy)})` : d.selfRegistered ? ' (registered online)' : ''}</div></div><div>${statusPill(s)}</div></div>
      ${s === 'info_required' && d.infoRequest ? `<div class="banner banner-warn"><strong>Waiting for the driver</strong><span>${esc(d.infoRequest.message)} — asked by ${esc(d.infoRequest.by)} ${esc(fmtWhen(d.infoRequest.at))}</span></div>` : ''}
      ${['rejected', 'suspended'].includes(s) && d.statusReason ? `<div class="banner banner-bad"><strong>${esc(statusText(s))}</strong><span>${esc(d.statusReason)}</span></div>` : ''}
      ${actions ? `<div class="action-bar">${actions}${s !== 'approved' && !r.allRequiredApproved && can('onboarding.approve') ? '<span class="helptext">Approve every required document to approve the driver.</span>' : ''}</div>` : ''}
      <div class="grid-2">
        <div class="card"><h3>Personal</h3>${kv([['Name', `${d.firstName || ''} ${d.lastName || ''}`.trim() || d.name], ['Date of birth', d.dateOfBirth ? fmtDateHuman(d.dateOfBirth) : ''], ['Licence', [d.licenceNumber, d.licenceState].filter(Boolean).join(' · ')], ['ABN', d.abn]])}${r.profileMissing.personal ? '<p class="txt-warn">Not finished</p>' : ''}</div>
        <div class="card"><h3>Contact</h3>${kv([['Mobile', d.mobile], ['Email', d.email], ['Address', [a.line1, a.line2, a.suburb, a.state, a.postcode].filter(Boolean).join(', ')]])}${r.profileMissing.contact ? '<p class="txt-warn">Not finished</p>' : ''}</div>
        <div class="card"><h3>Vehicle</h3>${kv([['Type', v.type], ['Registration', [v.rego, v.regoState].filter(Boolean).join(' · ')], ['Make & model', [v.make, v.model].filter(Boolean).join(' ')], ['Year', v.year], ['Colour', v.colour]])}${r.profileMissing.vehicle ? '<p class="txt-warn">Not finished</p>' : ''}</div>
        <div class="card"><h3>Emergency contact</h3>${kv([['Name', e.name], ['Relationship', e.relationship], ['Phone', e.phone]])}${r.profileMissing.emergency ? '<p class="txt-warn">Not finished</p>' : ''}</div>
        <div class="card"><h3>Bank details</h3>${reviewBankHtml(id, d)}</div>
      </div>
      <div class="card" style="margin-top:16px;"><h3>Documents</h3>${onbDocumentsHtml(p, !(can('drivers.manage') || can('documents.review')), can('documents.review'))}</div>
      <div class="card" style="margin-top:16px;"><h3>History</h3>${historyHtml(p.history)}</div>`;
  }

  const docsUi = { loaded: false, loading: false, docs: [], status: 'attention', type: '', company: '', expiry: '', q: '', sort: 'expiry' };
  async function loadDocuments(force) {
    if (docsUi.loading || (docsUi.loaded && !force)) return;
    docsUi.loading = true;
    try { const r = await fetch('/api/documents'); const b = await r.json(); if (!r.ok) throw new Error(b.error); docsUi.docs = b.documents; docsUi.loaded = true; }
    catch (e) { toast(e.message || 'Could not load documents.', 'err'); }
    finally { docsUi.loading = false; }
    if (state.route === 'documents') renderView();
  }
  function viewDocuments() {
    if (!docsUi.loaded) { loadDocuments(); return '<div class="view-header"><div><h1>Documents</h1></div></div><div class="card"><p class="helptext">Loading…</p></div>'; }
    const q = docsUi.q.trim().toLowerCase();
    const types = [...new Map(docsUi.docs.map((d) => [d.type, d.label])).entries()];
    const inStatus = (d) => {
      if (docsUi.status === 'attention') return d.status === 'pending' || d.expired || (d.daysToExpiry !== null && d.daysToExpiry <= 30 && d.status === 'approved') || d.status === 'rejected';
      if (docsUi.status === 'expired') return d.expired;
      if (!docsUi.status) return true;
      return d.status === docsUi.status && !(docsUi.status === 'approved' && d.expired);
    };
    const inExpiry = (d) => !docsUi.expiry || (d.daysToExpiry !== null && d.daysToExpiry >= 0 && d.daysToExpiry <= Number(docsUi.expiry));
    let rows = docsUi.docs.filter((d) => inStatus(d) && inExpiry(d) && (!docsUi.type || d.type === docsUi.type) && (!docsUi.company || (d.companyIds || []).includes(docsUi.company)) && (!q || `${d.driverName} ${d.label} ${d.fileName}`.toLowerCase().includes(q)));
    rows = rows.sort((a, b) => docsUi.sort === 'driver' ? a.driverName.localeCompare(b.driverName) : docsUi.sort === 'uploaded' ? String(b.uploadedAt).localeCompare(String(a.uploadedAt)) : (a.daysToExpiry === null ? 1e9 : a.daysToExpiry) - (b.daysToExpiry === null ? 1e9 : b.daysToExpiry));
    const counts = { pending: 0, expired: 0, soon: 0, rejected: 0 };
    docsUi.docs.forEach((d) => { if (d.status === 'pending') counts.pending++; if (d.expired) counts.expired++; else if (d.status === 'approved' && d.daysToExpiry !== null && d.daysToExpiry <= 30) counts.soon++; if (d.status === 'rejected') counts.rejected++; });
    const sel = (name, value, options) => `<select data-onchange="docs-filter" data-field="${name}">${options.map(([v, l]) => `<option value="${esc(v)}" ${value === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
    return `
      <div class="view-header"><div><h1>Documents</h1><div class="sub">Every driver document, its review status and expiry</div></div></div>
      <div class="stat-row">
        <button class="stat-tile" data-action="docs-quick" data-status="pending"><span>Waiting for review</span><strong>${counts.pending}</strong></button>
        <button class="stat-tile tone-warn" data-action="docs-quick" data-status="soon"><span>Expiring in 30 days</span><strong>${counts.soon}</strong></button>
        <button class="stat-tile tone-bad" data-action="docs-quick" data-status="expired"><span>Expired</span><strong>${counts.expired}</strong></button>
        <button class="stat-tile" data-action="docs-quick" data-status="rejected"><span>Rejected</span><strong>${counts.rejected}</strong></button>
      </div>
      <div class="filter-bar">
        <label>Status ${sel('status', docsUi.status, [['attention', 'Needs attention'], ['pending', 'Waiting for review'], ['approved', 'Approved'], ['rejected', 'Rejected'], ['expired', 'Expired'], ['', 'All']])}</label>
        <label>Expiring within ${sel('expiry', docsUi.expiry, [['', 'Any time'], ['7', '7 days'], ['14', '14 days'], ['30', '30 days'], ['60', '60 days'], ['90', '90 days']])}</label>
        <label>Type ${sel('type', docsUi.type, [['', 'All types'], ...types])}</label>
        ${state.companies.length > 1 ? `<label>Company ${sel('company', docsUi.company, [['', 'All companies'], ...state.companies.filter((c) => (c.type || 'delivery') !== 'labour').map((c) => [c.id, c.name])])}</label>` : ''}
        <label>Sort ${sel('sort', docsUi.sort, [['expiry', 'Expiry (soonest first)'], ['uploaded', 'Newest uploads'], ['driver', 'Driver name']])}</label>
        <label class="grow">Search<input type="search" value="${esc(docsUi.q)}" data-onchange="docs-search" placeholder="Driver or document"></label>
      </div>
      <div class="table-wrap"><table class="data"><thead><tr><th>Driver</th><th>Document</th><th>Status</th><th>Expiry</th><th>Uploaded</th><th>Company</th><th></th></tr></thead><tbody>
        ${rows.length ? rows.map((d) => `<tr class="${d.expired ? 'row-alert' : ''}">
          <td><div class="cell-title">${esc(d.driverName)}</div><div class="cell-sub">${statusText(d.driverStatus)}</div></td>
          <td>${esc(d.label)}</td><td>${docBadge(d)}</td><td class="nowrap">${docExpiryText(d)}</td><td class="nowrap">${esc(fmtWhen(d.uploadedAt))}</td>
          <td class="cell-wrap">${esc((d.companyNames || []).join(', '))}</td>
          <td class="cell-actions"><a class="btn btn-sm" href="/api/documents/${esc(d.id)}/file" target="_blank" rel="noopener">View</a> <button class="btn btn-sm" data-action="nav" data-route="driver-review/${esc(d.driverId)}">Driver</button></td></tr>`).join('') : '<tr><td colspan="7"><div class="empty-state">No documents match.</div></td></tr>'}
      </tbody></table></div>`;
  }

  // Notifications
  const notifUi = { unread: 0, list: [], timer: null };
  async function refreshNotifications() {
    if (!state.session) return;
    try {
      const r = await fetch('/api/notifications?limit=30', { headers: { 'x-uma-background': '1' } });
      if (!r.ok) return;
      const b = await r.json();
      const grew = b.unread > notifUi.unread;
      notifUi.unread = b.unread; notifUi.list = b.notifications;
      document.querySelectorAll('.bell-count').forEach((el) => { el.textContent = b.unread > 99 ? '99+' : String(b.unread); el.hidden = !b.unread; });
      if (grew && state.session && state.session.role === 'driver') loadOnboarding().then(() => { if (state.route === 'onboarding') renderView(); });
    } catch (e) {}
  }
  function startNotifications() {
    if (notifUi.timer) clearInterval(notifUi.timer);
    notifUi.unread = 0;
    refreshNotifications();
    notifUi.timer = setInterval(refreshNotifications, 60000);
  }
  function bellButton(cls) {
    return `<button class="bell ${cls || ''}" data-action="notif-open" aria-label="Notifications"><svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 22a2.5 2.5 0 0 0 2.45-2h-4.9A2.5 2.5 0 0 0 12 22Zm7-6V11a7 7 0 0 0-5-6.71V3.5a2 2 0 1 0-4 0v.79A7 7 0 0 0 5 11v5l-2 2v1h18v-1Z" fill="currentColor"/></svg><span class="bell-count" ${notifUi.unread ? '' : 'hidden'}>${notifUi.unread}</span></button>`;
  }
  function notifPanel() {
    const list = notifUi.list;
    return `<div class="modal-head"><h3>Notifications</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      <div class="notif-actions"><button class="btn btn-sm" data-action="notif-read-all" ${notifUi.unread ? '' : 'disabled'}>Mark all as read</button><button class="btn btn-sm" data-action="nav" data-route="account">Email settings</button></div>
      <div class="notif-list">${list.length ? list.map((n) => `
        <button class="notif ${n.readAt ? '' : 'unread'} sev-${esc(n.severity)}" data-action="notif-go" data-id="${esc(n.id)}" data-link="${esc(n.link || '')}">
          <span class="notif-title">${esc(n.title)}</span><span class="notif-body">${esc(n.body)}</span><span class="notif-when">${esc(fmtWhen(n.at))}</span>
        </button>`).join('') : '<p class="helptext" style="padding:16px 0;">No notifications yet.</p>'}</div>`;
  }

  // Image downsizing before upload
  async function shrinkImage(file) {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size < 1.5 * 1024 * 1024) return file;
    try {
      const bmp = await createImageBitmap(file);
      const max = 2400, k = Math.min(1, max / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.88));
      return blob && blob.size < file.size ? new File([blob], file.name.replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' }) : file;
    } catch (e) { return file; }
  }

  async function postJson(path, body, method) {
    const r = await fetch(path, { method: method || 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
    const b = await r.json().catch(() => ({}));
    if (!r.ok) { const err = new Error(b.error || 'That did not work.'); err.body = b; throw err; }
    return b;
  }
  async function refreshAfterReview(driverId) {
    appsUi.loaded = false; docsUi.loaded = false;
    if (String(state.route).startsWith('driver-review')) await loadReview(driverId);
  }

  const ONB_ACTIONS = {
    'auth-resend': async () => {
      const r = await authCall('/api/register/resend', { ticket: gateUi.ticket });
      gateUi.message = r.ok ? 'A new code is on its way.' : ''; gateUi.error = r.ok ? '' : (r.data.error || 'Could not send a new code.'); renderGate();
    },
    'onb-step': (el) => { onbUi.step = el.dataset.step; renderView(); window.scrollTo({ top: 0, behavior: 'smooth' }); },
    'onb-submit': async () => {
      try { await postJson('/api/onboarding/me/submit'); toast('Application submitted. We\u2019ll let you know when it\u2019s reviewed.', 'ok'); }
      catch (e) { toast(e.message, 'err'); }
      await loadOnboarding(); onbUi.step = 'review'; renderSidebar(); renderView();
    },
    'doc-delete': async (el) => {
      if (!await confirmDialog('Remove this document? You can upload another one.', { okLabel: 'Remove', danger: true })) return;
      try { await postJson(`/api/documents/${encodeURIComponent(el.dataset.id)}/delete`); toast('Removed.', 'ok'); } catch (e) { toast(e.message, 'err'); }
      await loadOnboarding(); renderView();
    },
    'doc-approve': async (el) => {
      try { await postJson(`/api/documents/${encodeURIComponent(el.dataset.id)}/review`, { decision: 'approve' }); toast('Document approved.', 'ok'); }
      catch (e) { toast(e.message, 'err'); }
      await refreshAfterReview(reviewUi.id);
    },
    'doc-reject': (el) => openModal(`<div class="modal-head"><h3>Reject document</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      <form data-onsubmit="doc-reject" data-id="${esc(el.dataset.id)}">
        <div class="field"><label class="field-label">Reason (the driver will see this)</label><textarea name="reason" rows="3" required placeholder="e.g. The expiry date can\u2019t be read — please upload a clearer photo."></textarea></div>
        <div class="modal-actions"><button type="button" class="btn" data-action="modal-close">Cancel</button><button class="btn btn-danger" type="submit">Reject document</button></div>
      </form>`),
    'drv-action': (el) => {
      const act = el.dataset.act;
      const titles = { start_review: 'Start review', approve: 'Approve driver', request_info: 'Ask for more information', reject: 'Reject application', suspend: 'Suspend driver', reinstate: 'Reinstate driver' };
      const needsNote = ['request_info', 'reject', 'suspend'].includes(act);
      openModal(`<div class="modal-head"><h3>${esc(titles[act] || act)}</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
        <form data-onsubmit="drv-action" data-act="${esc(act)}">
          ${needsNote ? `<div class="field"><label class="field-label">${act === 'request_info' ? 'What do they need to do?' : 'Reason'} (the driver will see this)</label><textarea name="note" rows="3" required></textarea></div>` : `<p>${act === 'approve' ? 'The driver will be told they\u2019re approved and can start work.' : act === 'reinstate' ? 'The driver can work again (if their documents are valid).' : 'The driver will see that their application is being reviewed.'}</p>`}
          <div class="modal-actions"><button type="button" class="btn" data-action="modal-close">Cancel</button><button class="btn ${['reject', 'suspend'].includes(act) ? 'btn-danger' : 'btn-primary'}" type="submit">${esc(titles[act] || 'Confirm')}</button></div>
        </form>`);
    },
    'apps-tab': (el) => { appsUi.tab = el.dataset.tab; renderView(); },
    'docs-quick': (el) => {
      const s = el.dataset.status;
      if (s === 'soon') { docsUi.status = 'approved'; docsUi.expiry = '30'; } else { docsUi.status = s; docsUi.expiry = ''; }
      renderView();
    },
    'notif-open': async () => { await refreshNotifications(); openModal(notifPanel(), {}); },
    'notif-read-all': async () => { await postJson('/api/notifications/read', { all: true }); await refreshNotifications(); openModal(notifPanel(), {}); },
    'notif-go': async (el) => {
      postJson('/api/notifications/read', { ids: [el.dataset.id] }).then(refreshNotifications).catch(() => {});
      closeModal();
      const link = el.dataset.link;
      if (link) { if (link === 'onboarding') await loadOnboarding(); setRoute(link); }
    },
    'company-edit-contact': (el) => {
      const c = state.companies.find((x) => x.id === el.dataset.id);
      if (!c) return;
      openModal(`<div class="modal-head"><h3>${esc(c.name)}</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
        <form data-onsubmit="company-contact-save" data-id="${esc(c.id)}">
          <div class="form-grid">
            ${field('Contact person', `<input name="contactPerson" value="${esc(c.contactPerson || '')}">`)}
            ${field('Email', `<input name="email" type="email" value="${esc(c.email || '')}">`)}
            ${field('Phone', `<input name="phone" type="tel" value="${esc(c.phone || '')}">`)}
            ${field('Address', `<input name="address" value="${esc(c.address || c.siteAddress || '')}">`)}
          </div>
          <label class="check-row"><input type="checkbox" name="registrationOpen" value="1" ${c.registrationOpen ? 'checked' : ''}> Drivers can find this company on the public registration page</label>
          <div class="modal-actions"><button type="button" class="btn" data-action="modal-close">Cancel</button><button class="btn btn-primary" type="submit">Save</button></div>
        </form>`);
    },
    'company-registration-link': (el) => {
      const c = state.companies.find((x) => x.id === el.dataset.id);
      if (!c) return;
      const link = `${location.origin}/#register=${encodeURIComponent(c.joinCode || '')}`;
      openModal(`<div class="modal-head"><h3>Driver sign-up link for ${esc(c.name)}</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
        <p>Send this link to drivers joining ${esc(c.name)}. It works even when public registration is switched off for this company.</p>
        <div class="copy-box"><input readonly value="${esc(link)}" id="regLinkInput" aria-label="Registration link"><button class="btn" data-action="copy-input" data-for="regLinkInput">Copy</button></div>
        <div class="modal-actions"><button class="btn btn-primary" data-action="modal-close">Done</button></div>`);
    },
  };
  const ONB_SUBMITS = {
    'auth-register': async (form) => {
      const fd = new FormData(form);
      if (fd.get('password') !== fd.get('confirm')) { gateUi.error = 'The two passwords don\u2019t match.'; return renderGate(); }
      gateUi.busy = true; gateUi.error = ''; renderGate();
      const r = await authCall('/api/register', { companyId: fd.get('companyId'), joinCode: (gateUi.reg && gateUi.reg.viaCode) ? gateUi.reg.code : '', invite: (gateUi.reg && gateUi.reg.viaInvite) ? gateUi.reg.invite : '', name: fd.get('name'), email: fd.get('email'), mobile: fd.get('mobile'), password: fd.get('password'), consent: fd.get('consent') === '1' });
      if (!r.ok) return authFailed(r);
      gateUi.busy = false; gateUi.stage = 'verify'; gateUi.ticket = r.data.ticket; gateUi.verifyEmail = r.data.email; gateUi.message = ''; renderGate();
    },
    'auth-verify': async (form) => {
      const code = String(new FormData(form).get('code') || '').replace(/\s+/g, '');
      gateUi.busy = true; gateUi.error = ''; renderGate();
      const r = await authCall('/api/register/verify', { ticket: gateUi.ticket, code });
      if (!r.ok) return authFailed(r);
      try { if (location.hash) history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
      handleAuthResult(r);
    },
    'onb-save': async (form) => {
      const fd = new FormData(form);
      const section = form.dataset.section;
      const val = (k) => String(fd.get(k) || '').trim();
      const payload = {
        personal: () => ({ personal: { firstName: val('firstName'), lastName: val('lastName'), dateOfBirth: val('dateOfBirth'), licenceNumber: val('licenceNumber'), licenceState: val('licenceState'), abn: val('abn') } }),
        contact: () => ({ contact: { mobile: val('mobile'), email: val('email'), address: { line1: val('line1'), line2: val('line2'), suburb: val('suburb'), state: val('state'), postcode: val('postcode') } } }),
        vehicle: () => ({ vehicle: { vehicle: { type: val('type'), rego: val('rego'), regoState: val('regoState'), make: val('make'), model: val('model'), year: val('year'), colour: val('colour') } } }),
        emergency: () => ({ emergency: { emergencyContact: { name: val('name'), relationship: val('relationship'), phone: val('phone') } } }),
      }[section]();
      const reviewing = String(state.route).startsWith('driver-review');
      try {
        await postJson(reviewing ? `/api/onboarding/driver/${encodeURIComponent(reviewUi.id)}/profile` : '/api/onboarding/me', payload, 'PUT');
        toast('Saved.', 'ok');
        if (reviewing) { await refreshAfterReview(reviewUi.id); return; }
        await loadOnboarding();
        const idx = ONB_STEPS.findIndex(([k]) => k === section);
        if (!['approved', 'compliance_overdue', 'suspended'].includes(onbStatus())) onbUi.step = (ONB_STEPS.slice(idx + 1).find(([k]) => !stepDone(k, state.onb.readiness)) || ONB_STEPS[Math.min(idx + 1, ONB_STEPS.length - 1)])[0];
        renderSidebar(); renderView(); window.scrollTo({ top: 0, behavior: 'smooth' });
      } catch (e) { toast(e.message, 'err'); }
    },
    'doc-upload': async (form) => {
      const input = form.querySelector('input[type=file]');
      const file = input && input.files && input.files[0];
      if (!file) { toast('Choose a file first.', 'err'); return; }
      const expiry = form.querySelector('[name=expiry]');
      if (expiry && expiry.required && !expiry.value) { toast('Enter the expiry date.', 'err'); expiry.focus(); return; }
      const btn = form.querySelector('button[type=submit]'); btn.disabled = true; btn.textContent = 'Uploading…';
      try {
        const f = await shrinkImage(file);
        if (f.size > 10 * 1024 * 1024) throw new Error('That file is over 10 MB. Take a photo instead, or save the PDF smaller.');
        const q = new URLSearchParams({ type: form.dataset.type });
        if (expiry && expiry.value) q.set('expiry', expiry.value);
        if (form.dataset.driver) q.set('driverId', form.dataset.driver);
        const r = await fetch('/api/documents/upload?' + q.toString(), { method: 'POST', headers: { 'content-type': f.type || 'application/octet-stream', 'x-file-name': encodeURIComponent(f.name) }, body: f });
        const b = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(b.error || 'Upload failed.');
        toast('Uploaded. It will be checked soon.', 'ok');
        if (form.dataset.driver) await refreshAfterReview(form.dataset.driver); else { await loadOnboarding(); renderView(); }
      } catch (e) { toast(e.message, 'err'); btn.disabled = false; btn.textContent = 'Upload'; }
    },
    'company-contact-save': async (form) => {
      const fd = new FormData(form);
      try {
        await state.db.doc('companies/' + form.dataset.id).update({ contactPerson: String(fd.get('contactPerson') || ''), email: String(fd.get('email') || ''), phone: String(fd.get('phone') || ''), address: String(fd.get('address') || ''), registrationOpen: fd.get('registrationOpen') === '1' });
        await loadCompanies(); closeModal(); toast('Saved.', 'ok'); renderView();
      } catch (e) { toast(e.message, 'err'); }
    },
    'doc-reject': async (form) => {
      try { await postJson(`/api/documents/${encodeURIComponent(form.dataset.id)}/review`, { decision: 'reject', reason: new FormData(form).get('reason') }); closeModal(); toast('Document rejected. The driver has been told.', 'ok'); }
      catch (e) { toast(e.message, 'err'); return; }
      await refreshAfterReview(reviewUi.id);
    },
    'drv-action': async (form) => {
      try { await postJson(`/api/onboarding/driver/${encodeURIComponent(reviewUi.id)}/action`, { action: form.dataset.act, note: new FormData(form).get('note') || '' }); closeModal(); toast('Done. The driver has been told.', 'ok'); }
      catch (e) { toast(e.message, 'err'); return; }
      await refreshAfterReview(reviewUi.id);
    },
  };
  const ONB_CHANGES = {
    'doc-file-picked': (el) => { const span = el.closest('form').querySelector('.file-name'); if (span) span.textContent = el.files && el.files[0] ? el.files[0].name : ''; },
    'apps-search': (el) => { appsUi.q = el.value; renderView(); },
    'apps-company': (el) => { appsUi.company = el.value; renderView(); },
    'docs-filter': (el) => { docsUi[el.dataset.field] = el.value; renderView(); },
    'docs-search': (el) => { docsUi.q = el.value; renderView(); },
  };

  // Users & Access, Activity Log, My Account
  const usersUi = { loaded: false, loading: false, users: [], tab: 'all', q: '' };
  const SUBADMIN_PERMS = {
    'drivers.view': 'See drivers in their companies',
    'drivers.manage': 'Add and edit drivers',
    'onboarding.review': 'Review driver applications and ask for more information',
    'onboarding.approve': 'Approve, reject or suspend drivers',
    'documents.review': 'Approve or reject driver documents',
    'records.manage': 'Daily entry, records and driver submissions',
    'logins.manage': 'Create driver app logins',
    'companies.edit': 'Edit their companies\u2019 contact details',
    'reports.view': 'See reports and export them',
  };
  const SUBADMIN_DEFAULT = Object.keys(SUBADMIN_PERMS).filter((p) => p !== 'companies.edit');
  const ADMIN_PERMS = {
    'users.manage': 'Create and change user accounts and access',
    'settings.manage': 'Change business settings',
    'finance.view': 'See bank details, invoices and pay rates',
  };
  const ELEVATED = ['admin', 'subadmin', 'subcontractor', 'manager', 'staff', 'payments', 'support'];

  async function loadUsers(force) {
    if (usersUi.loading || (usersUi.loaded && !force)) return;
    usersUi.loading = true;
    try { usersUi.users = await state.db.authUsers(); usersUi.loaded = true; }
    catch (e) { toast(e.message, 'err'); }
    finally { usersUi.loading = false; }
    if (state.route === 'users') renderView();
  }

  function fmtWhen(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d)) return '—';
    return d.toLocaleString('en-AU', { day: 'numeric', month: 'short', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric', hour: 'numeric', minute: '2-digit' });
  }
  const ROLE_ORDER = ['admin', 'subadmin', 'subcontractor', 'manager', 'staff', 'payments', 'support', 'driver', 'labour'];
  function roleRank(r) { const i = ROLE_ORDER.indexOf(r); return i < 0 ? 99 : i; }
  function roleBadge(role) { return `<span class="role-badge role-${esc(role)}">${esc(roleLabel(role))}</span>`; }
  function companyNames(ids) {
    const names = (ids || []).map((id) => (state.companies.find((c) => c.id === id) || {}).name).filter(Boolean);
    return names.length ? names.map((n) => esc(n)).join(', ') : '<span class="muted">No companies yet</span>';
  }

  function viewUsers() {
    if (!usersUi.loaded) { loadUsers(); return `<div class="view-header"><div><h1>Users and access</h1></div></div><div class="card"><p class="helptext">Loading users…</p></div>`; }
    const counts = {};
    usersUi.users.forEach((u) => { counts[u.role] = (counts[u.role] || 0) + 1; });
    const tabs = [['all', 'All'], ['admin', 'Main Admins'], ['subadmin', 'Admins'], ['subcontractor', 'Sub-contractors'], ['manager', 'Managers'], ['staff', 'Staff'], ['payments', 'Payments'], ['support', 'Customer service'], ['driver', 'Drivers'], ['labour', 'Labour']];
    const q = usersUi.q.trim().toLowerCase();
    const rows = usersUi.users
      .filter((u) => usersUi.tab === 'all' || u.role === usersUi.tab)
      .filter((u) => !q || `${u.name} ${u.email || ''} ${u.username || ''} ${u.mobile || ''} ${u.subcontractorName || ''}`.toLowerCase().includes(q))
      .sort((a, b) => roleRank(a.role) - roleRank(b.role) || String(a.name).localeCompare(String(b.name)));
    const sec = (u) => {
      const s = u.security || {};
      const bits = [];
      if (ELEVATED.includes(u.role)) bits.push(s.mfa ? '<span class="status-dot ok">2FA on</span>' : '<span class="status-dot warn">2FA not set up</span>');
      else bits.push(s.password ? '<span class="status-dot ok">Password</span>' : s.pin ? '<span class="status-dot">PIN</span>' : '<span class="status-dot warn">No sign-in</span>');
      if (s.locked) bits.push('<span class="status-dot bad">Locked</span>');
      return bits.join(' ');
    };
    const access = (u) => {
      if (u.role === 'subcontractor') return `${u.subcontractorName ? `<strong>${esc(u.subcontractorName)}</strong><br>` : ''}${companyNames(u.companyIds)}<br><span class="muted">View only</span>`;
      if (u.role === 'payments') return 'Payment sheets shared with them';
      if (u.role === 'support') return 'Hiring calls';
      if (u.role === 'subadmin') return `${u.subcontractorName ? `<strong>${esc(u.subcontractorName)}</strong><br>` : ''}${companyNames(u.companyIds)}`;
      if (u.role === 'staff') return esc(staffPageList(u.pages).map((id) => (NAV.find((n) => n.id === id) || {}).label || id).join(', ') || 'No pages');
      if (u.role === 'admin') { const p = Array.isArray(u.adminPermissions) ? u.adminPermissions : Object.keys(ADMIN_PERMS); return p.length === Object.keys(ADMIN_PERMS).length ? 'Full access' : esc(p.map((k) => ADMIN_PERMS[k]).join('; ')); }
      if (u.role === 'manager') return 'All companies (no change history)';
      if (u.role === 'driver') return esc((state.drivers.find((d) => d.id === u.driverId) || {}).name || 'Driver app');
      return 'Labour app';
    };
    const body = rows.length ? rows.map((u) => `
      <tr class="${u.active === false ? 'row-muted' : ''}">
        <td><div class="cell-title">${esc(u.name)}${state.session && u.id === state.session.staffId ? ' <span class="muted">(you)</span>' : ''}</div><div class="cell-sub">${esc([u.email, u.username ? '@' + u.username : '', u.mobile].filter(Boolean).join(' · '))}</div></td>
        <td>${roleBadge(u.role)}</td>
        <td class="cell-wrap">${access(u)}</td>
        <td>${sec(u)}</td>
        <td class="tnum">${fmtWhen(u.security && u.security.lastLoginAt)}</td>
        <td>${u.active === false ? '<span class="pill pill-cancelled">Inactive</span>' : '<span class="pill pill-paid">Active</span>'}</td>
        <td class="cell-actions"><button class="btn btn-sm" data-action="user-edit" data-id="${esc(u.id)}">Manage</button></td>
      </tr>`).join('') : `<tr><td colspan="7"><div class="empty-state">No users match.</div></td></tr>`;
    return `
      <div class="view-header">
        <div><h1>Users and access</h1><div class="sub">Who can sign in, what they can see, and how their account is protected</div></div>
        <div class="view-actions"><button class="btn btn-primary" data-action="user-add">Add user</button></div>
      </div>
      <div class="tabs" role="tablist">${tabs.map(([id, label]) => `<button role="tab" class="tab ${usersUi.tab === id ? 'active' : ''}" data-action="users-tab" data-tab="${id}">${label}${id === 'all' ? '' : ` <span class="tab-count">${counts[id] || 0}</span>`}</button>`).join('')}</div>
      <div class="toolbar"><input type="search" class="search" placeholder="Search name, email, username or mobile" value="${esc(usersUi.q)}" data-onchange="users-search" aria-label="Search users"></div>
      <div class="table-wrap"><table class="data"><thead><tr><th>Name</th><th>Role</th><th>Access</th><th>Sign-in</th><th>Last sign-in</th><th>Status</th><th></th></tr></thead><tbody>${body}</tbody></table></div>
      <p class="helptext" style="margin-top:12px;">Main Admins, Admins, Sub-contractors, Managers, Staff and Payments sign in with a password and a 6-digit code. Drivers and Labour use the app logins set up on the Drivers and Labour pages.</p>`;
  }

  function userForm(u) {
    const isNew = !u;
    u = u || { role: 'subadmin', active: true, permissions: SUBADMIN_DEFAULT, companyIds: [] };
    const role = u.role;
    const perms = Array.isArray(u.permissions) ? u.permissions : SUBADMIN_DEFAULT;
    const aperms = Array.isArray(u.adminPermissions) ? u.adminPermissions : Object.keys(ADMIN_PERMS);
    const pages = staffPageList(u.pages);
    const companies = state.companies.filter((c) => c.active !== false || (u.companyIds || []).includes(c.id));
    const portal = role === 'driver' || role === 'labour';
    return `
      <form data-onsubmit="user-save" data-id="${isNew ? '' : esc(u.id)}" class="user-form">
        <div class="form-grid">
          <div class="field"><label class="field-label">Full name</label><input name="name" value="${esc(u.name || '')}" required></div>
          <div class="field"><label class="field-label">Mobile</label><input name="mobile" type="tel" value="${esc(u.mobile || '')}"></div>
          <div class="field"><label class="field-label">Email</label><input name="email" type="email" value="${esc(u.email || '')}" ${portal ? '' : 'placeholder="Used for the setup link and password resets"'}></div>
          <div class="field"><label class="field-label">Username <span class="muted">(optional)</span></label><input name="username" value="${esc(u.username || '')}" autocomplete="off" pattern="[A-Za-z0-9._-]{3,40}"></div>
        </div>
        ${portal ? `<input type="hidden" name="role" value="${role}"><p class="helptext">${roleLabel(role)} logins are linked to their ${role === 'driver' ? 'driver' : 'labour'} record. Change their access on the ${role === 'driver' ? 'Drivers' : 'Labour'} page.</p>` : `
        <div class="field"><label class="field-label">Role</label>
          ${choiceGroup('role', ['admin', 'subadmin', 'subcontractor', 'manager', 'staff', 'payments', 'support'], role, ['Main Admin', 'Admin', 'Sub-contractor', 'Manager', 'Staff', 'Payments', 'Customer service'])}
        </div>
        <div class="role-panel" data-role-panel="subadmin subcontractor" ${role === 'subadmin' || role === 'subcontractor' ? '' : 'hidden'}>
          <div class="field"><label class="field-label">Business name</label><input name="subcontractorName" value="${esc(u.subcontractorName || '')}" placeholder="e.g. BrownBox Logistics"></div>
          <div class="field"><label class="field-label">Companies they work for</label>
            ${companies.length ? `<div class="check-grid">${companies.map((c) => `<label class="check-row"><input type="checkbox" name="companyIds" value="${esc(c.id)}" ${(u.companyIds || []).includes(c.id) ? 'checked' : ''}> ${esc(c.name)}</label>`).join('')}</div>` : '<p class="helptext">Add companies first (Companies page).</p>'}
            <p class="helptext">They will only ever see these companies and their drivers, documents and records. This is enforced by the server.</p></div>
          <div class="field" data-role-panel="subadmin" ${role === 'subadmin' ? '' : 'hidden'}><label class="field-label">What they can do</label>
            <div class="check-list">${Object.entries(SUBADMIN_PERMS).map(([k, label]) => `<label class="check-row"><input type="checkbox" name="permissions" value="${k}" ${perms.includes(k) ? 'checked' : ''}> ${esc(label)}</label>`).join('')}</div></div>
          <p class="helptext" data-role-panel="subcontractor" ${role === 'subcontractor' ? '' : 'hidden'}>A Sub-contractor can look at these companies' drivers, documents, daily records and driver pay. They can't change anything, and never see what you charge.</p>
        </div>
        <div class="role-panel" data-role-panel="admin" ${role === 'admin' ? '' : 'hidden'}>
          <div class="field"><label class="field-label">Main Admin permissions</label>
            <div class="check-list">${Object.entries(ADMIN_PERMS).map(([k, label]) => `<label class="check-row"><input type="checkbox" name="adminPermissions" value="${k}" ${aperms.includes(k) ? 'checked' : ''}> ${esc(label)}</label>`).join('')}</div>
            <p class="helptext">Every Main Admin can see all companies, drivers and activity.</p></div>
        </div>
        <div class="role-panel" data-role-panel="staff" ${role === 'staff' ? '' : 'hidden'}>
          <div class="field"><label class="field-label">Pages this Staff login can use</label>
            <div class="check-grid">${STAFF_PAGES.map((id) => { const n = NAV.find((x) => x.id === id); return `<label class="check-row"><input type="checkbox" name="pages" value="${id}" ${pages.includes(id) ? 'checked' : ''}> ${esc(n ? n.label : id)}</label>`; }).join('')}</div></div>
        </div>
        <div class="role-panel" data-role-panel="manager" ${role === 'manager' ? '' : 'hidden'}><p class="helptext">Managers can see and manage all companies, drivers and records, but not logins, settings or the change history.</p></div>
        <div class="role-panel" data-role-panel="payments" ${role === 'payments' ? '' : 'hidden'}><p class="helptext">The payments team only sees the payment sheets a Main Admin or Admin shares with them. They can download each one as Excel and mark lines paid. Nothing else in the app is visible to them.</p></div>
        <div class="role-panel" data-role-panel="support" ${role === 'support' ? '' : 'hidden'}><p class="helptext">Customer service logs every call with people looking for driver or labour work: their number, what they were told, the state and city, and notes. They only see Hiring calls. Main Admins see every call.</p></div>`}
        ${isNew ? '<p class="helptext">After saving you\u2019ll get a secure setup link. The person opens it to choose a password; after that a sign-in code is emailed to them each time.</p>' : ''}
        <div class="modal-actions"><button type="button" class="btn" data-action="modal-close">Cancel</button><button class="btn btn-primary" type="submit">${isNew ? 'Create user' : 'Save changes'}</button></div>
      </form>`;
  }

  function userManagePanel(u) {
    const me = state.session && u.id === state.session.staffId;
    const s = u.security || {};
    return `
      <div class="manage-strip">
        <div><span class="muted">Sign-in code</span><strong>${s.mfa === 'app' ? 'Authenticator app' : s.email ? 'By email' : 'Email needed at next sign-in'}</strong></div>
        <div><span class="muted">Sign-in</span><strong>${s.password ? 'Password' : s.pin ? 'PIN' : 'Not set up'}</strong></div>
        <div><span class="muted">Last sign-in</span><strong>${fmtWhen(s.lastLoginAt)}</strong></div>
        <div><span class="muted">Status</span><strong>${s.locked ? 'Locked (too many attempts)' : u.active === false ? 'Inactive' : 'Active'}</strong></div>
      </div>
      <div class="manage-actions">
        <button class="btn btn-sm" data-action="user-invite" data-id="${esc(u.id)}">${s.password ? 'Send password setup link' : 'Send setup link'}</button>
        ${s.mfa === 'app' && !me ? `<button class="btn btn-sm" data-action="user-reset-2fa" data-id="${esc(u.id)}">Switch them to email codes</button>` : ''}
        ${s.locked ? `<button class="btn btn-sm" data-action="user-unlock" data-id="${esc(u.id)}">Unlock</button>` : ''}
        ${!me ? `<button class="btn btn-sm" data-action="user-signout" data-id="${esc(u.id)}">Sign out of all devices</button>` : ''}
        ${!me ? (u.active === false ? `<button class="btn btn-sm" data-action="user-active" data-active="1" data-id="${esc(u.id)}">Reactivate</button>` : `<button class="btn btn-sm btn-danger" data-action="user-active" data-active="0" data-id="${esc(u.id)}">Deactivate</button>`) : ''}
        ${!me ? `<button class="btn btn-sm btn-danger" data-action="user-delete" data-id="${esc(u.id)}">Delete</button>` : ''}
      </div>`;
  }

  function showSetupLink(name, res) {
    openModal(`
      <div class="modal-head"><h3>Setup link for ${esc(name)}</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      <p>${res.emailed ? 'We emailed this link to them. You can also send it yourself:' : 'Send this link to them (for example by text message). It works once, for 3 days:'}</p>
      <div class="copy-box"><input readonly value="${esc(res.link)}" id="setupLinkInput" aria-label="Setup link"><button class="btn" data-action="copy-input" data-for="setupLinkInput">Copy</button></div>
      <p class="helptext">Anyone with this link can set the password for this account, so only send it to the right person.</p>
      <div class="modal-actions"><button class="btn btn-primary" data-action="modal-close">Done</button></div>`);
  }

  async function userApi(path) {
    const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || 'That did not work.');
    return body;
  }

  // Activity log
  const activityUi = { from: '', to: '', action: '', entity: '', actor: '', companyId: '', q: '', entries: null, total: 0, loading: false, open: null };
  const ACTIVITY_ACTIONS = { create: 'Added', update: 'Changed', delete: 'Deleted', login: 'Signed in', logout: 'Signed out', login_failed: 'Failed sign-in', account_locked: 'Account locked', mfa_failed: 'Wrong 2FA code', mfa_enabled: '2FA turned on', mfa_reset: '2FA reset', password_changed: 'Password changed', password_reset: 'Password reset', password_set: 'Password set', invite_sent: 'Setup link sent', unlocked: 'Unlocked', signed_out: 'Signed out of devices', recovery_code_used: 'Recovery code used', approve: 'Approved', reject: 'Rejected', request_info: 'More info requested', suspend: 'Suspended', submit: 'Submitted', upload: 'Uploaded', data_update: 'System update' };
  async function loadActivity() {
    activityUi.loading = true;
    const p = new URLSearchParams();
    ['from', 'to', 'action', 'entity', 'actor', 'companyId', 'q'].forEach((k) => { if (activityUi[k]) p.set(k, activityUi[k]); });
    try {
      const r = await fetch('/api/activity?' + p.toString());
      const body = await r.json();
      if (!r.ok) throw new Error(body.error || 'Could not load the activity log.');
      activityUi.entries = body.entries; activityUi.total = body.total; activityUi.from = body.from; activityUi.to = body.to;
    } catch (e) { toast(e.message, 'err'); activityUi.entries = activityUi.entries || []; }
    finally { activityUi.loading = false; }
    if (state.route === 'activity') renderView();
  }


  // Pay run: everyone's pay for the chosen dates (all companies, or one), one card
  // per person with their bank details. The payments team pays them, then marks
  // them done; that marks the records and labour logs paid.
  const payRunUi = { range: 'last-week', from: '', to: '', companyId: '', tab: 'unpaid', data: null, key: '', loading: false, open: new Set(), q: '', requests: null, reqLoading: false, showDoneReq: false, appliedReq: '' };
  function payRunDates() {
    const today = new Date(); const mon = startOfWeek(today);
    const add = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
    if (payRunUi.range === 'this-week') return { from: toDateStr(mon), to: toDateStr(add(mon, 6)) };
    if (payRunUi.range === 'this-month') return { from: toDateStr(new Date(today.getFullYear(), today.getMonth(), 1)), to: toDateStr(new Date(today.getFullYear(), today.getMonth() + 1, 0)) };
    if (payRunUi.range === 'last-month') return { from: toDateStr(new Date(today.getFullYear(), today.getMonth() - 1, 1)), to: toDateStr(new Date(today.getFullYear(), today.getMonth(), 0)) };
    if (payRunUi.range === 'custom') return { from: payRunUi.from || toDateStr(add(mon, -7)), to: payRunUi.to || toDateStr(add(mon, -1)) };
    return { from: toDateStr(add(mon, -7)), to: toDateStr(add(mon, -1)) };
  }
  async function loadPayRun(force) {
    const { from, to } = payRunDates();
    const key = `${from}|${to}|${payRunUi.companyId}`;
    if (payRunUi.loading || (!force && payRunUi.key === key && payRunUi.data)) return;
    payRunUi.loading = true; payRunUi.key = key;
    try {
      const r = await fetch(`/api/pay-run?from=${from}&to=${to}${payRunUi.companyId ? '&companyId=' + encodeURIComponent(payRunUi.companyId) : ''}`, { credentials: 'same-origin', cache: 'no-store' });
      const d = await r.json(); if (!r.ok) throw new Error(d.error || 'Could not load the pay run.');
      payRunUi.data = d;
    } catch (e) { toast(e.message, 'err'); payRunUi.data = payRunUi.data || { people: [], companies: [], total: 0, paid: 0, unpaid: 0 }; }
    finally { payRunUi.loading = false; }
    if (state.route === 'pay-run') renderView();
  }
  function viewPayRun() {
    const { from, to } = payRunDates();
    // A link from the "pay to send" email: #pay-run/<id> opens that pay.
    const reqId = String(state.route || '').split('/')[1] || '';
    if (reqId && payRunUi.requests && payRunUi.appliedReq !== reqId) {
      const rq = payRunUi.requests.find((x) => x.id === reqId);
      if (rq) { payRunUi.appliedReq = reqId; payRunUi.range = 'custom'; payRunUi.from = rq.from; payRunUi.to = rq.to; payRunUi.companyId = rq.companyId || ''; payRunUi.tab = 'unpaid'; return viewPayRun(); }
    }
    if (!payRunUi.requests && !payRunUi.reqLoading) loadPayRequests();
    if (!payRunUi.data || payRunUi.key !== `${from}|${to}|${payRunUi.companyId}`) { loadPayRun(); if (!payRunUi.data) return `<div class="view-header"><div><h1>Pay run</h1></div></div><div class="card"><p class="helptext">Loading\u2026</p></div>`; }
    const d = payRunUi.data;
    const toPay = d.people.filter((p) => p.unpaid > 0.004).length;
    const pct = d.total > 0 ? Math.round((d.paid / d.total) * 100) : 0;
    const ranges = [['last-week', 'Last week'], ['this-week', 'This week'], ['last-month', 'Last month'], ['this-month', 'This month'], ['custom', 'Choose dates']];
    const tab = (k, label, n) => `<button class="tab ${payRunUi.tab === k ? 'active' : ''}" data-action="payrun-tab" data-tab="${k}">${label} <span class="tab-count">${n}</span></button>`;
    const coName_ = payRunUi.companyId ? ((d.companies || []).find((c) => c.id === payRunUi.companyId) || {}).name || 'One company' : 'All companies';
    const noBank = d.people.filter((p) => p.unpaid > 0.004 && !p.bank).length;
    return `
      <div class="view-header">
        <div><h1>Pay run</h1><div class="sub">${d.canMark === false ? 'Check the pay for your companies, then send it to the payments team.' : 'Pay each person from their bank details, then mark them as done. They get an email when you do.'}</div></div>
        <div class="view-actions">
          <button class="btn" data-action="payrun-excel" ${d.people.length ? '' : 'disabled'}>Download Excel</button>
          ${d.canSend ? `<button class="btn btn-primary" data-action="payrun-send" ${d.people.length ? '' : 'disabled'}>Send to payments team</button>` : ''}
        </div>
      </div>
      ${payRequestsHtml(d)}
      <section class="pr-hero" aria-label="Pay summary">
        <div class="pr-hero-period">
          <button type="button" class="pr-step" data-action="payrun-step" data-dir="-1" aria-label="Earlier dates">\u2039</button>
          <div><div class="pr-hero-label">${esc(coName_)}</div><div class="pr-hero-dates">${pdfDate(from)} \u2013 ${pdfDate(to)}</div></div>
          <button type="button" class="pr-step" data-action="payrun-step" data-dir="1" aria-label="Later dates">\u203a</button>
        </div>
        <div class="pr-hero-main">
          <div class="pr-hero-label">Still to pay</div>
          <div class="pr-hero-big">${fmtMoney(d.unpaid)}</div>
          <div class="pr-hero-sub">${toPay} ${toPay === 1 ? 'person' : 'people'} waiting${noBank ? ` \u00b7 <span class="pr-warn">${noBank} without bank details</span>` : ''}</div>
        </div>
        <div class="pr-hero-progress">
          <div class="pr-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-label="Paid so far"><span style="width:${pct}%"></span></div>
          <div class="pr-hero-figs"><span><strong>${fmtMoney(d.paid)}</strong> paid</span><span><strong>${fmtMoney(d.total)}</strong> total, ${d.people.length} ${d.people.length === 1 ? 'person' : 'people'}</span></div>
        </div>
      </section>
      <div class="payrun-filters">
        <div class="seg">${ranges.map(([k, l]) => `<button type="button" aria-pressed="${payRunUi.range === k}" data-action="payrun-range" data-range="${k}">${l}</button>`).join('')}</div>
        <select data-onchange="payrun-company" aria-label="Company"><option value="">All companies</option>${(d.companies || []).map((c) => `<option value="${esc(c.id)}" ${payRunUi.companyId === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>
        <input type="search" class="pr-search" placeholder="Find a person" value="${esc(payRunUi.q || '')}" data-payrun-search aria-label="Find a person">
      </div>
      ${payRunUi.range === 'custom' ? `<div class="field-row" style="margin:0 0 14px;max-width:460px;"><div class="field"><label class="field-label" for="pr-from">From</label><input id="pr-from" type="date" value="${from}" data-onchange="payrun-date" data-field="from"></div><div class="field"><label class="field-label" for="pr-to">To</label><input id="pr-to" type="date" value="${to}" data-onchange="payrun-date" data-field="to"></div></div>` : ''}
      <div class="tabs" role="tablist">${tab('unpaid', 'To pay', toPay)}${tab('done', 'Done', d.people.length - toPay)}${tab('all', 'Everyone', d.people.length)}</div>
      <div id="pr-list">${payRunListHtml()}</div>
      ${payRunUi.loading ? '<p class="helptext">Updating\u2026</p>' : ''}`;
  }
  function payRunListHtml() {
    const d = payRunUi.data; const q = String(payRunUi.q || '').trim().toLowerCase();
    const people = d.people.filter((p) => (payRunUi.tab === 'all' || (payRunUi.tab === 'done' ? p.unpaid <= 0.004 : p.unpaid > 0.004)) && (!q || p.name.toLowerCase().includes(q) || (p.companies || []).join(' ').toLowerCase().includes(q)));
    if (!people.length) return `<div class="pr-empty">${d.people.length ? (q ? 'Nobody by that name here.' : payRunUi.tab === 'unpaid' ? '<strong>Everyone is paid</strong><span>Nothing left to pay for these dates.</span>' : 'Nobody here yet.') : '<strong>No pay for these dates</strong><span>Try other dates or another company.</span>'}</div>`;
    const canMark = d.canMark !== false;
    const copyBtn = (text, label) => `<button type="button" class="pr-copy" data-action="copy-text" data-text="${esc(text)}" aria-label="Copy ${esc(label)}" title="Copy ${esc(label)}"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg></button>`;
    const initials = (n) => String(n).split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
    const dayName = (ds) => new Date(ds + 'T00:00:00').toLocaleDateString('en-AU', { weekday: 'short' });
    const card = (p) => {
      const open = payRunUi.open.has(p.key);
      const done = p.unpaid <= 0.004;
      const unpaidIds = p.lines.filter((l) => !l.paid).map((l) => l.id);
      const b = p.bank;
      // pay per day, so the payments team sees the week at a glance
      const byDay = {}; for (const l of p.lines) { byDay[l.date] = byDay[l.date] || { amt: 0, paid: true }; byDay[l.date].amt += Number(l.amount) || 0; if (!l.paid) byDay[l.date].paid = false; }
      const days = Object.keys(byDay).sort();
      const shown = days.slice(0, 7);
      const strip = shown.map((ds) => `<span class="pr-day ${byDay[ds].paid ? 'is-paid' : ''}" title="${esc(pdfDate(ds))}"><span class="pr-day-name">${dayName(ds)} ${Number(ds.slice(8))}</span><span class="pr-day-amt">${fmtMoney(byDay[ds].amt).replace('.00', '')}</span></span>`).join('') + (days.length > 7 ? `<span class="pr-day pr-day-more">+${days.length - 7} days</span>` : '');
      const lines = p.lines.map((l) => `<tr class="${l.paid ? 'row-muted' : ''}"><td class="nowrap">${pdfDate(l.date)}</td><td class="cell-wrap">${esc(l.companyName || '')}<div class="cell-sub">${esc([l.detail, l.kind === 'labour' ? `${(Number(l.qty) || 0).toFixed(2)} hours` : l.qty ? `${l.qty} parcels` : ''].filter(Boolean).join(' \u00b7 '))}</div></td><td class="num"><strong>${fmtMoney(l.amount)}</strong><div class="cell-sub">${l.paid ? '<span class="pill pill-paid">Done</span>' : '<span class="pill pill-pending">To pay</span>'}</div></td>${canMark ? `<td class="cell-actions"><button class="btn btn-sm" data-action="payrun-mark" data-ids="${esc(l.id)}" data-paid="${l.paid ? '0' : '1'}">${l.paid ? 'Undo' : 'Done'}</button></td>` : ''}</tr>`).join('');
      return `<article class="pr-person ${done ? 'is-done' : ''} ${b ? '' : 'no-bank'}">
        <div class="pr-person-top">
          <div class="pr-avatar ${p.kind === 'labour' ? 'is-labour' : ''}" aria-hidden="true">${done ? '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>' : esc(initials(p.name))}</div>
          <div class="pr-who">
            <div class="pr-name">${esc(p.name)} <span class="role-badge">${p.kind === 'labour' ? 'Labour' : 'Driver'}</span></div>
            <div class="cell-sub">${esc(p.companies.join(', '))} \u00b7 ${p.lines.length} ${p.kind === 'labour' ? 'shift' : 'job'}${p.lines.length === 1 ? '' : 's'}</div>
          </div>
          <div class="pr-amount">
            <div class="pr-amount-label">${done ? 'Paid' : 'To pay'}</div>
            <div class="pr-amount-big">${fmtMoney(done ? p.total : p.unpaid)}</div>
            ${!done && p.paid > 0 ? `<div class="cell-sub">${fmtMoney(p.paid)} of ${fmtMoney(p.total)} paid</div>` : ''}
          </div>
        </div>
        <div class="pr-person-mid">
          ${b ? `<div class="pr-bank">
              <div class="pr-bank-item pr-bank-name"><span class="pr-bank-label">Account name</span><span class="pr-bank-val">${esc(b.accountName)}</span>${copyBtn(b.accountName, 'account name')}</div>
              <div class="pr-bank-item"><span class="pr-bank-label">BSB</span><span class="pr-bank-val">${esc(b.bsb)}</span>${copyBtn(String(b.bsb).replace('-', ''), 'BSB')}</div>
              <div class="pr-bank-item"><span class="pr-bank-label">Account</span><span class="pr-bank-val">${esc(b.accountNumber)}</span>${d.bankVisible ? copyBtn(b.accountNumber, 'account number') : ''}</div>
              ${!done && d.bankVisible ? `<div class="pr-bank-item pr-bank-amt"><span class="pr-bank-label">Amount</span><span class="pr-bank-val">${fmtMoney(p.unpaid)}</span>${copyBtn(Number(p.unpaid).toFixed(2), 'amount')}</div>` : ''}
            </div>` : `<div class="pr-bank pr-bank-missing"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 8v5M12 16.5v.5"/><circle cx="12" cy="12" r="9"/></svg><span><strong>No bank details yet.</strong> Ask ${esc(p.name.split(' ')[0])} to add them in the app before paying.</span></div>`}
          <div class="pr-days" aria-label="Pay by day">${strip}</div>
        </div>
        <div class="pr-person-foot">
          <button type="button" class="link-btn" data-action="payrun-toggle" data-key="${esc(p.key)}" aria-expanded="${open}">${open ? 'Hide' : 'Show'} ${p.lines.length} line${p.lines.length === 1 ? '' : 's'}</button>
          ${canMark ? (unpaidIds.length ? `<button class="btn btn-primary" data-action="payrun-mark" data-ids="${esc(unpaidIds.join(','))}" data-paid="1">Mark ${fmtMoney(p.unpaid)} as paid</button>` : `<span class="pr-done-note">Paid</span><button class="btn btn-sm btn-ghost" data-action="payrun-mark" data-ids="${esc(p.lines.map((l) => l.id).join(','))}" data-paid="0">Undo</button>`) : ''}
        </div>
        ${open ? `<div class="table-wrap pr-lines"><table class="data mypay-table"><thead><tr><th>Date</th><th>Company and work</th><th class="num">Pay</th>${canMark ? '<th></th>' : ''}</tr></thead><tbody>${lines}</tbody></table></div>` : ''}
      </article>`;
    };
    return people.map(card).join('');
  }
  function payRequestsHtml(d) {
    const list = (payRunUi.requests || []).filter((r) => !r.done || payRunUi.showDoneReq);
    const doneN = (payRunUi.requests || []).filter((r) => r.done).length;
    if (!list.length && !doneN) return '';
    const mine = d.canSend;
    return `<section class="pr-sent">
      <div class="pr-sent-head"><h2>${mine ? 'Sent to the payments team' : 'Pay sent to you'}</h2>${doneN ? `<button type="button" class="link-btn" data-action="payrun-req-done">${payRunUi.showDoneReq ? 'Hide finished' : `Show finished (${doneN})`}</button>` : ''}</div>
      <div class="pr-sent-list">${list.map((r) => {
        const active = payRunUi.range === 'custom' && payRunUi.from === r.from && payRunUi.to === r.to && (payRunUi.companyId || '') === (r.companyId || '');
        const pct = r.total > 0 ? Math.round((r.paid / r.total) * 100) : 0;
        return `<div class="pr-sent-card ${r.done ? 'is-done' : ''} ${active ? 'is-active' : ''}">
          <button type="button" class="pr-sent-open" data-action="payrun-req-open" data-id="${esc(r.id)}">
            <span class="pr-sent-co">${esc(r.companyName)}</span>
            <span class="pr-sent-dates">${pdfDate(r.from)} \u2013 ${pdfDate(r.to)}</span>
            <span class="pr-sent-amt">${r.done ? 'All paid' : `${fmtMoney(r.unpaid)} to pay`}</span>
            <span class="pr-bar pr-bar-sm"><span style="width:${pct}%"></span></span>
            <span class="pr-sent-meta">${r.people} ${r.people === 1 ? 'person' : 'people'} \u00b7 sent by ${esc(r.sentBy || '')} ${esc(timeAgoShort(r.sentAt))}${r.note ? `<span class="pr-sent-note">\u201c${esc(r.note)}\u201d</span>` : ''}</span>
          </button>
          ${mine ? `<button type="button" class="pr-sent-x" data-action="payrun-req-remove" data-id="${esc(r.id)}" aria-label="Remove from the list" title="Remove from the list">\u2715</button>` : ''}
        </div>`;
      }).join('')}</div>
    </section>`;
  }
  function timeAgoShort(iso) {
    const s = (Date.now() - new Date(iso).getTime()) / 1000;
    if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    const d = new Date(iso); return `on ${pdfDate(toDateStr(d))}`;
  }
  async function loadPayRequests() {
    payRunUi.reqLoading = true;
    try { const r = await fetch('/api/pay-run/requests', { credentials: 'same-origin', cache: 'no-store' }); const d = await r.json(); payRunUi.requests = r.ok ? d.requests : []; }
    catch { payRunUi.requests = []; }
    finally { payRunUi.reqLoading = false; }
    if (String(state.route || '').split('/')[0] === 'pay-run') renderView();
  }
  function payRunSendModal() {
    const d = payRunUi.data; const { from, to } = payRunDates();
    const team = d.paymentsTeam || [];
    const mustPick = !payRunUi.companyId && !isAdmin();
    const coName_ = payRunUi.companyId ? ((d.companies || []).find((c) => c.id === payRunUi.companyId) || {}).name : 'All companies';
    const toPay = d.people.filter((p) => p.unpaid > 0.004).length;
    openModal(`
      <div class="modal-head"><h3>Send pay to the payments team</h3><button data-action="modal-close" aria-label="Close">\u2715</button></div>
      ${team.length ? `<form data-onsubmit="payrun-send" novalidate>
        <div class="pr-send-summary">
          <div><span class="pr-bank-label">Company</span><strong>${esc(coName_)}</strong></div>
          <div><span class="pr-bank-label">Dates</span><strong>${pdfDate(from)} \u2013 ${pdfDate(to)}</strong></div>
          <div><span class="pr-bank-label">To pay</span><strong>${fmtMoney(d.unpaid)}</strong><span class="cell-sub">${toPay} ${toPay === 1 ? 'person' : 'people'}</span></div>
        </div>
        ${mustPick ? '<div class="banner banner-warn"><strong>Choose one of your companies first</strong><span>Pick it in the company list on the Pay run, then press Send again.</span></div>' : ''}
        <fieldset class="field" style="border:0;padding:0;margin:14px 0;"><legend class="field-label">Send to</legend>
          <div class="hc-checks">${team.map((p) => `<label><input type="checkbox" name="sendTo" value="${esc(p.id)}" checked> ${esc(p.name)}${p.hasEmail ? '' : ' <span class="muted">(no email, sees it in the app)</span>'}</label>`).join('')}</div>
        </fieldset>
        <div class="field"><label class="field-label" for="pr-note">Note <span class="muted">(optional)</span></label><textarea id="pr-note" name="note" rows="3" placeholder="Anything the payments team should know, like who to pay first"></textarea></div>
        <p class="helptext">They get an email with the totals and a link. It also shows at the top of their Pay run, with each person\u2019s bank details and weekly totals, until everyone is marked paid.</p>
        <div class="modal-actions"><button type="button" class="btn" data-action="modal-close">Cancel</button><button type="submit" class="btn btn-primary" ${mustPick ? 'disabled' : ''}>Send to payments team</button></div>
      </form>` : `<p class="helptext">There\u2019s no Payments login yet. Add one in Users and access (choose \u201cPayments\u201d), then send the pay to them.</p>
        <div class="modal-actions"><button type="button" class="btn" data-action="modal-close">Close</button>${isAdmin() ? '<button type="button" class="btn btn-primary" data-action="nav" data-route="users">Open Users and access</button>' : ''}</div>`}`);
  }
  document.addEventListener('input', (e) => {
    const t = e.target;
    if (t && t.matches && t.matches('[data-payrun-search]')) { payRunUi.q = t.value; const el = document.getElementById('pr-list'); if (el) el.innerHTML = payRunListHtml(); }
  });
  // "Weekly pay" sheet for the payments team: one row per person per week, with
  // what they earned each day, the week's total, what's already paid and what's
  // left, and a summary of the whole period at the top. Used by the Pay run and
  // Payment sheet downloads.
  function weeklyPaySheet(wb, people, opts) {
    const money = '"$"#,##0.00';
    const navy = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF131F3C' } };
    const soft = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F3F7' } };
    const orange = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFDEBDD' } };
    const r2 = (n) => Math.round(n * 100) / 100;
    const ddmm = (d) => `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;
    const withBank = !!opts.bank && people.some((p) => p.bank);
    const anyLabour = people.some((p) => p.kind === 'labour'), anyDriver = people.some((p) => p.kind !== 'labour');
    // person + week rows
    const rows = new Map();
    for (const p of people) for (const l of p.lines) {
      const [y, m, d] = l.date.split('-').map(Number);
      const day = new Date(y, m - 1, d); const mon = startOfWeek(day); const wk = toDateStr(mon);
      const key = `${wk}|${p.key || p.name}`;
      if (!rows.has(key)) rows.set(key, { wk, mon, p, days: [0, 0, 0, 0, 0, 0, 0], n: 0, qty: 0, total: 0, paid: 0 });
      const r = rows.get(key);
      r.days[(day.getDay() + 6) % 7] += Number(l.amount) || 0;
      r.n++; r.qty += Number(l.qty) || 0; r.total += Number(l.amount) || 0; if (l.paid) r.paid += Number(l.amount) || 0;
    }
    const list = [...rows.values()].sort((a, b) => a.wk.localeCompare(b.wk) || a.p.name.localeCompare(b.p.name));
    const weeks = [...new Set(list.map((r) => r.wk))];
    const total = r2(list.reduce((t, r) => t + r.total, 0)), paid = r2(list.reduce((t, r) => t + r.paid, 0));

    const ws = wb.addWorksheet('Weekly pay', { properties: { tabColor: { argb: 'FFE8641E' } } });
    const cols = [{ width: 26 }, { width: 9 }, { width: 17 }, ...Array(7).fill({ width: 11 }), { width: 8 }, { width: 10 }, { width: 13 }, { width: 13 }, { width: 13 }];
    if (withBank) cols.push({ width: 24 }, { width: 10 }, { width: 15 });
    ws.columns = cols;
    ws.addRow([`${state.settings.businessName || 'The Big Box Group'}: ${opts.title}`]).font = { bold: true, size: 14, color: { argb: 'FF131F3C' } };
    ws.addRow([opts.sub]).font = { color: { argb: 'FF555555' } };
    ws.addRow([]);
    // overall summary
    const sumHead = ws.addRow(['Summary']); sumHead.font = { bold: true, size: 12 };
    const people_n = new Set(list.map((r) => r.p.key || r.p.name)).size;
    const sumRows = [
      ['People paid', people_n], ['Weeks', weeks.length], ['Jobs and shifts', list.reduce((t, r) => t + r.n, 0)],
      ['Total pay', total], ['Already paid', paid], ['Still to pay', r2(total - paid)],
    ];
    for (const [label, v] of sumRows) {
      const r = ws.addRow([label, '', v]); r.getCell(1).font = { bold: true };
      if (typeof v === 'number' && /pay|paid/i.test(label)) r.getCell(3).numFmt = money;
      if (label === 'Still to pay') { r.getCell(3).font = { bold: true, color: { argb: 'FFC2410C' } }; }
      r.getCell(3).alignment = { horizontal: 'right' };
    }
    if (weeks.length > 1) {
      ws.addRow([]);
      const wh = ws.addRow(['Week', '', 'People', 'Total pay', 'Paid', 'Still to pay']); wh.eachCell((c) => { c.font = { bold: true }; c.fill = soft; });
      for (const wk of weeks) {
        const inWk = list.filter((r) => r.wk === wk); const mon = inWk[0].mon; const sun = new Date(mon); sun.setDate(sun.getDate() + 6);
        const t = r2(inWk.reduce((a, r) => a + r.total, 0)), pd = r2(inWk.reduce((a, r) => a + r.paid, 0));
        const r = ws.addRow([`${ddmm(mon)} to ${ddmm(sun)}/${sun.getFullYear()}`, '', inWk.length, t, pd, r2(t - pd)]);
        [4, 5, 6].forEach((i) => { r.getCell(i).numFmt = money; });
      }
    }
    ws.addRow([]);
    // the detail table
    const qtyLabel = anyLabour && anyDriver ? 'Parcels / hours' : anyLabour ? 'Hours' : 'Parcels';
    const head = ['Name', 'Type', 'Week', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun', anyLabour && !anyDriver ? 'Shifts' : 'Jobs', qtyLabel, 'Week pay', 'Paid', 'Still to pay'];
    if (withBank) head.push('Account name', 'BSB', 'Account number');
    const hr = ws.addRow(head); hr.eachCell((c) => { c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = navy; c.alignment = { vertical: 'middle', wrapText: true }; });
    const firstData = ws.rowCount + 1;
    let lastWk = null;
    const subtotal = (wk) => {
      const inWk = list.filter((r) => r.wk === wk);
      const days = [0, 1, 2, 3, 4, 5, 6].map((i) => r2(inWk.reduce((a, r) => a + r.days[i], 0)));
      const t = r2(inWk.reduce((a, r) => a + r.total, 0)), pd = r2(inWk.reduce((a, r) => a + r.paid, 0));
      const r = ws.addRow(['Week total', '', '', ...days, inWk.reduce((a, x) => a + x.n, 0), r2(inWk.reduce((a, x) => a + x.qty, 0)), t, pd, r2(t - pd)]);
      r.eachCell((c) => { c.font = { bold: true }; c.fill = orange; });
      for (let i = 4; i <= 10; i++) r.getCell(i).numFmt = money;
      [13, 14, 15].forEach((i) => { r.getCell(i).numFmt = money; });
    };
    for (const row of list) {
      if (lastWk && lastWk !== row.wk && weeks.length > 1) subtotal(lastWk);
      lastWk = row.wk;
      const sun = new Date(row.mon); sun.setDate(sun.getDate() + 6);
      const b = row.p.bank;
      const vals = [row.p.name, row.p.kind === 'labour' ? 'Labour' : 'Driver', `${ddmm(row.mon)} to ${ddmm(sun)}`, ...row.days.map((v) => (v ? r2(v) : null)), row.n, r2(row.qty), r2(row.total), r2(row.paid), r2(row.total - row.paid)];
      if (withBank) vals.push(b ? b.accountName : 'No bank details yet', b ? b.bsb : '', b ? b.accountNumber : '');
      const r = ws.addRow(vals);
      for (let i = 4; i <= 10; i++) r.getCell(i).numFmt = money;
      [13, 14, 15].forEach((i) => { r.getCell(i).numFmt = money; });
      r.getCell(13).font = { bold: true };
      if (withBank) r.getCell(18).numFmt = '@';
      if (withBank && !b) r.getCell(16).font = { italic: true, color: { argb: 'FFB45309' } };
    }
    const lastData = ws.rowCount;
    if (lastWk && weeks.length > 1) subtotal(lastWk);
    const g = ws.addRow(['Total for all weeks', '', '', ...[0, 1, 2, 3, 4, 5, 6].map((i) => r2(list.reduce((a, r) => a + r.days[i], 0))), list.reduce((a, r) => a + r.n, 0), r2(list.reduce((a, r) => a + r.qty, 0)), total, paid, r2(total - paid)]);
    g.eachCell((c) => { c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = navy; });
    for (let i = 4; i <= 10; i++) g.getCell(i).numFmt = money;
    [13, 14, 15].forEach((i) => { g.getCell(i).numFmt = money; });
    if (!list.length) ws.addRow(['No pay for these dates.']);
    ws.views = [{ state: 'frozen', xSplit: 1, ySplit: firstData - 1 }];
    if (list.length) ws.autoFilter = { from: { row: firstData - 1, column: 1 }, to: { row: lastData, column: head.length } };
    ws.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
    return ws;
  }
  function paidEmailNote(r) {
    if (!r || !r.changed) return '';
    const missed = (r.noEmail || []);
    return r.emailed ? ` Confirmation emailed to ${r.emailed} ${r.emailed === 1 ? 'person' : 'people'}${missed.length ? `; no email for ${missed.slice(0, 3).join(', ')}${missed.length > 3 ? ' and others' : ''}` : ''}.` : missed.length ? ` No email on file for ${missed.slice(0, 3).join(', ')}${missed.length > 3 ? ' and others' : ''}, so no confirmation was sent.` : '';
  }
  async function payRunExcel() {
    const d = payRunUi.data; const { from, to } = payRunDates();
    const ExcelJS = await excelLib();
    const wb = new ExcelJS.Workbook(); wb.creator = state.settings.businessName || 'The Big Box Group';
    const head = (row) => row.eachCell((c) => { c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF131F3C' } }; });
    const prCompany = payRunUi.companyId ? ((d.companies || []).find((c) => c.id === payRunUi.companyId) || {}).name || '' : 'All companies';
    weeklyPaySheet(wb, d.people, { title: `weekly pay, ${pdfDate(from)} to ${pdfDate(to)}`, sub: `${prCompany}. Downloaded ${new Date().toLocaleString('en-AU')}.`, bank: true });
    const ws = wb.addWorksheet('Pay run');
    ws.columns = [{ width: 26 }, { width: 10 }, { width: 26 }, { width: 10 }, { width: 14 }, { width: 8 }, { width: 13 }, { width: 13 }, { width: 10 }];
    ws.addRow([`${state.settings.businessName || 'The Big Box Group'}: pay run ${pdfDate(from)} to ${pdfDate(to)}`]).font = { bold: true, size: 13 };
    ws.addRow([payRunUi.companyId ? ((d.companies || []).find((c) => c.id === payRunUi.companyId) || {}).name || '' : 'All companies']);
    ws.addRow([]);
    head(ws.addRow(['Name', 'Type', 'Account name', 'BSB', 'Account number', 'Lines', 'Total pay', 'To pay', 'Status']));
    for (const p of d.people) {
      const r = ws.addRow([p.name, p.kind === 'labour' ? 'Labour' : 'Driver', p.bank ? p.bank.accountName : '', p.bank ? p.bank.bsb : '', p.bank ? p.bank.accountNumber : '', p.lines.length, p.total, p.unpaid, p.unpaid > 0.004 ? 'To pay' : 'Done']);
      r.getCell(5).numFmt = '@'; r.getCell(7).numFmt = r.getCell(8).numFmt = '"$"#,##0.00';
    }
    const t = ws.addRow(['Total', '', '', '', '', '', d.total, d.unpaid, '']); t.font = { bold: true }; t.getCell(7).numFmt = t.getCell(8).numFmt = '"$"#,##0.00';
    const ws2 = wb.addWorksheet('Lines');
    ws2.columns = [{ width: 13 }, { width: 26 }, { width: 22 }, { width: 22 }, { width: 10 }, { width: 12 }, { width: 10 }];
    head(ws2.addRow(['Date', 'Name', 'Company', 'Details', 'Parcels/Hours', 'Pay', 'Status']));
    for (const p of d.people) for (const l of p.lines) {
      const [y, m, dd] = l.date.split('-').map(Number);
      const r = ws2.addRow([new Date(Date.UTC(y, m - 1, dd)), p.name, l.companyName || '', l.detail || '', l.qty == null ? null : l.qty, l.amount, l.paid ? 'Done' : 'To pay']);
      r.getCell(1).numFmt = 'dd/mm/yyyy'; r.getCell(6).numFmt = '"$"#,##0.00';
    }
    const buf = await wb.xlsx.writeBuffer();
    await downloadBlobInBrowser(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `Pay-run-${from}-to-${to}.xlsx`);
  }

  // Payment sheets: a Main Admin or Admin shares one company's pay for a date
  // range with the payments team, who download it as Excel and mark lines paid.
  // The server works out the lines (routes-payments.ts), so they're always current.
  const psUi = { list: null, canShare: false, people: [], loading: false, open: null, sheet: null, tab: 'unpaid', picked: new Set() };
  async function psFetch(path, body) {
    const r = await fetch(path, body === undefined ? { credentials: 'same-origin', cache: 'no-store' }
      : { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-requested-with': 'uma' }, body: JSON.stringify(body) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'That did not work. Please try again.');
    return data;
  }
  async function loadPaymentSheets() {
    psUi.loading = true;
    try { const d = await psFetch('/api/payment-sheets'); psUi.list = d.sheets; psUi.canShare = d.canShare; psUi.people = d.paymentsUsers || []; }
    catch (e) { toast(e.message, 'err'); psUi.list = psUi.list || []; }
    finally { psUi.loading = false; }
    if (state.route === 'payment-sheets') renderView();
  }
  async function loadPaymentSheet(id) {
    try { psUi.sheet = await psFetch('/api/payment-sheets/' + encodeURIComponent(id)); }
    catch (e) { toast(e.message, 'err'); psUi.open = null; psUi.sheet = null; }
    if (state.route === 'payment-sheets') renderView();
  }
  const psDate = (d) => pdfDate(d);
  const psRange = (sh) => sh.from === sh.to ? psDate(sh.from) : `${psDate(sh.from)} to ${psDate(sh.to)}`;
  function viewPaymentSheets() {
    if (psUi.open) return viewPaymentSheet();
    if (psUi.list === null) { if (!psUi.loading) loadPaymentSheets(); return `<div class="view-header"><div><h1>Payment sheets</h1></div></div><div class="card"><p class="helptext">Loading…</p></div>`; }
    const payTeam = state.session && state.session.role === 'payments';
    const rows = psUi.list.map((sh) => `
      <tr>
        <td><div class="cell-title">${esc(sh.title)}</div><div class="cell-sub">${esc(sh.companyName)} · ${psRange(sh)}</div></td>
        <td class="num">${sh.count}</td>
        <td class="num">${fmtMoney(sh.total)}</td>
        <td class="num">${sh.unpaid > 0 ? `<strong>${fmtMoney(sh.unpaid)}</strong>` : '<span class="pill pill-paid">All paid</span>'}</td>
        ${payTeam ? `<td>${esc(sh.createdBy || '')}</td>` : `<td class="cell-wrap">${esc((sh.sharedNames || []).join(', '))}</td>`}
        <td class="cell-actions"><button class="btn btn-sm" data-action="ps-open" data-id="${esc(sh.id)}">Open</button></td>
      </tr>`).join('');
    const empty = payTeam ? 'No payment sheets have been shared with you yet. When a Main Admin or Admin shares one, it shows here and you get an email.'
      : 'No payment sheets yet. Share one with your payments team: pick a company and the dates, and they can download it as Excel and mark lines paid.';
    return `
      <div class="view-header">
        <div><h1>Payment sheets</h1><div class="sub">${payTeam ? 'Pay owed for the companies and dates shared with you. Download the Excel, then mark lines paid as you pay them.' : 'Share what you owe for a company and dates with your payments team.'}</div></div>
        <div class="view-actions">${psUi.canShare ? '<button class="btn btn-primary" data-action="ps-new">Share a payment sheet</button>' : ''}</div>
      </div>
      ${psUi.list.length ? `<div class="table-wrap"><table class="data"><thead><tr><th>Sheet</th><th class="num">Lines</th><th class="num">Total</th><th class="num">Still to pay</th><th>${payTeam ? 'Shared by' : 'Shared with'}</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
        : `<div class="card"><p class="helptext">${empty}</p></div>`}`;
  }
  function viewPaymentSheet() {
    const sh = psUi.sheet;
    if (!sh || sh.id !== psUi.open) { loadPaymentSheet(psUi.open); return `<div class="view-header"><div><h1>Payment sheet</h1></div></div><div class="card"><p class="helptext">Loading…</p></div>`; }
    const labour = sh.kind === 'labour';
    const lines = sh.lines.filter((l) => psUi.tab === 'all' || (psUi.tab === 'paid' ? l.paid : !l.paid));
    const unpaidCount = sh.lines.filter((l) => !l.paid).length;
    const picked = lines.filter((l) => psUi.picked.has(l.id));
    const pickedTotal = picked.reduce((t, l) => t + l.amount, 0);
    const tab = (k, label, n) => `<button class="tab ${psUi.tab === k ? 'active' : ''}" data-action="ps-tab" data-tab="${k}">${label} <span class="tab-count">${n}</span></button>`;
    const body = lines.map((l) => `
      <tr class="${l.paid ? 'row-muted' : ''}">
        <td><input type="checkbox" data-action="ps-pick" data-id="${esc(l.id)}" ${psUi.picked.has(l.id) ? 'checked' : ''} aria-label="Select ${esc(l.name)} ${esc(l.date)}"></td>
        <td class="nowrap">${psDate(l.date)}</td>
        <td><div class="cell-title">${esc(l.name)}</div>${l.detail ? `<div class="cell-sub">${esc(l.detail)}</div>` : ''}</td>
        <td class="num">${l.qty == null ? '' : esc(String(l.qty))}</td>
        <td class="num"><strong>${fmtMoney(l.amount)}</strong></td>
        <td>${l.paid ? `<span class="pill pill-paid">Paid</span><div class="cell-sub">${esc([l.paidBy, l.paidAt ? fmtWhen(l.paidAt) : ''].filter(Boolean).join(', '))}</div>` : '<span class="pill pill-pending">To pay</span>'}</td>
        <td class="cell-actions"><button class="btn btn-sm" data-action="ps-mark" data-ids="${esc(l.id)}" data-paid="${l.paid ? '0' : '1'}">${l.paid ? 'Undo' : 'Mark paid'}</button></td>
      </tr>`).join('');
    const byPerson = {};
    sh.lines.forEach((l) => { const k = l.name || 'Unnamed'; byPerson[k] = byPerson[k] || { total: 0, unpaid: 0, n: 0 }; byPerson[k].total += l.amount; byPerson[k].n++; if (!l.paid) byPerson[k].unpaid += l.amount; });
    return `
      <div class="view-header">
        <div><div class="crumbs"><button class="link-btn" data-action="ps-back">Payment sheets</button> /</div><h1>${esc(sh.title)}</h1>
          <div class="sub">${esc(sh.companyName)} · ${psRange(sh)} · shared by ${esc(sh.createdBy || '')}${sh.sharedNames && sh.sharedNames.length && psUi.canShare ? ` with ${esc(sh.sharedNames.join(', '))}` : ''}</div></div>
        <div class="view-actions">
          <button class="btn btn-primary" data-action="ps-excel">Download Excel</button>
          ${psUi.canShare ? '<button class="btn btn-ghost" data-action="ps-delete">Remove</button>' : ''}
        </div>
      </div>
      ${sh.note ? `<div class="card" style="margin-bottom:14px;"><p style="margin:0;white-space:pre-wrap;">${esc(sh.note)}</p></div>` : ''}
      <div class="grid-stats" style="margin-bottom:16px;">
        <div class="stat-tile"><div class="stat-label">Total pay</div><div class="stat-value">${fmtMoney(sh.total)}</div><div class="stat-sub">${sh.count} line${sh.count === 1 ? '' : 's'}, ${Object.keys(byPerson).length} ${labour ? 'worker' : 'driver'}${Object.keys(byPerson).length === 1 ? '' : 's'}</div></div>
        <div class="stat-tile accent"><div class="stat-label">Still to pay</div><div class="stat-value">${fmtMoney(sh.unpaid)}</div><div class="stat-sub">${unpaidCount} line${unpaidCount === 1 ? '' : 's'}</div></div>
        <div class="stat-tile"><div class="stat-label">Paid</div><div class="stat-value">${fmtMoney(sh.paid)}</div></div>
      </div>
      <div class="tabs" role="tablist">${tab('unpaid', 'To pay', unpaidCount)}${tab('paid', 'Paid', sh.lines.length - unpaidCount)}${tab('all', 'All', sh.lines.length)}</div>
      ${picked.length ? `<div class="action-bar"><span><strong>${picked.length}</strong> selected · ${fmtMoney(pickedTotal)}</span>
        <button class="btn btn-sm btn-primary" data-action="ps-mark" data-ids="${esc(picked.map((l) => l.id).join(','))}" data-paid="1">Mark selected paid</button>
        <button class="btn btn-sm" data-action="ps-mark" data-ids="${esc(picked.map((l) => l.id).join(','))}" data-paid="0">Mark not paid</button>
        <button class="btn btn-sm btn-ghost" data-action="ps-pick-none">Clear</button></div>` : ''}
      ${lines.length ? `<div class="table-wrap"><table class="data"><thead><tr><th><input type="checkbox" data-action="ps-pick-all" ${picked.length === lines.length ? 'checked' : ''} aria-label="Select all"></th><th>Date</th><th>${labour ? 'Worker' : 'Driver'}</th><th class="num">${labour ? 'Hours' : 'Parcels'}</th><th class="num">Pay</th><th>Status</th><th></th></tr></thead><tbody>${body}</tbody></table></div>`
        : `<div class="card"><p class="helptext">${!sh.lines.length ? `There are no ${labour ? 'approved labour hours' : 'records'} for ${esc(sh.companyName)} between ${psRange(sh)} yet. Lines appear here as soon as they're entered.` : psUi.tab === 'unpaid' ? 'Everything on this sheet has been paid.' : 'Nothing here.'}</p></div>`}`;
  }
  function psShareForm() {
    const companies = state.companies.filter((c) => c.active !== false).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    const mon = startOfWeek(new Date()); const lastMon = new Date(mon); lastMon.setDate(mon.getDate() - 7); const lastSun = new Date(mon); lastSun.setDate(mon.getDate() - 1);
    const sun = new Date(mon); sun.setDate(mon.getDate() + 6);
    const people = psUi.people;
    return `<div class="modal-head"><h3>Share a payment sheet</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      <form data-onsubmit="ps-share" class="ps-form">
        <div class="field"><label class="field-label" for="ps-company">Company</label>
          <select id="ps-company" name="companyId" required><option value="">Choose a company</option>${companies.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}${c.type === 'labour' ? ' (labour)' : ''}</option>`).join('')}</select></div>
        <div class="field"><span class="field-label">Dates</span>
          <div class="seg" style="margin-bottom:10px;">
            <button type="button" data-action="ps-quick" data-from="${toDateStr(lastMon)}" data-to="${toDateStr(lastSun)}" aria-pressed="true">Last week</button>
            <button type="button" data-action="ps-quick" data-from="${toDateStr(mon)}" data-to="${toDateStr(sun)}" aria-pressed="false">This week</button>
            <button type="button" data-action="ps-quick" data-from="" data-to="" aria-pressed="false">Choose dates</button>
          </div>
          <div class="field-row"><div class="field"><label class="field-label" for="ps-from">From</label><input id="ps-from" type="date" name="from" value="${toDateStr(lastMon)}" required></div>
          <div class="field"><label class="field-label" for="ps-to">To</label><input id="ps-to" type="date" name="to" value="${toDateStr(lastSun)}" required></div></div></div>
        <div class="ps-preview" id="psPreview" role="status"></div>
        <div class="field"><label class="field-label" for="ps-title">Name <span class="muted">(optional)</span></label><input id="ps-title" name="title" placeholder="e.g. EWE week 1 pay"></div>
        <div class="field"><label class="field-label" for="ps-note">Note for the payments team <span class="muted">(optional)</span></label><textarea id="ps-note" name="note" rows="2"></textarea></div>
        <div class="field"><span class="field-label">Share with</span>
          ${people.length ? `<div class="check-list">${people.map((p) => `<label class="check-row"><input type="checkbox" name="sharedWith" value="${esc(p.id)}" checked> ${esc(p.name)}${p.email ? ` <span class="muted">${esc(p.email)}</span>` : ''}</label>`).join('')}</div>
            <p class="helptext">They get an email, and the sheet shows on their Payment sheets page.</p>`
          : `<p class="helptext">There are no Payments logins yet. ${state.session && state.session.role === 'admin' ? 'Add one on Users and access (choose the Payments role), then come back here.' : 'Ask a Main Admin to add a Payments login for your payments team.'}</p>`}</div>
        <div class="modal-actions"><button type="button" class="btn" data-action="modal-close">Cancel</button><button class="btn btn-primary" type="submit" ${people.length ? '' : 'disabled'}>Share sheet</button></div>
      </form>`;
  }
  // What a sheet for this company and these dates will contain (same rules as the server).
  function psPreviewData(companyId, from, to) {
    const co = state.companies.find((c) => c.id === companyId);
    if (!co || !from || !to) return null;
    let lines = [];
    if (co.type === 'labour') lines = state.labourLogs.filter((g) => (g.companyId === co.id || (!g.companyId && sameCompany(g, co))) && g.status === 'Approved' && g.date >= from && g.date <= to).map((g) => ({ date: g.date, amount: Number(g.payAmount) || 0 }));
    else lines = allRecordsFlat().filter((r) => sameCompany(r, co) && r.status !== 'Cancelled' && r.date >= from && r.date <= to).map((r) => ({ date: r.date, amount: finalPay(r), paid: r.status === 'Paid' }));
    const dates = co.type === 'labour' ? state.labourLogs.filter((g) => g.companyId === co.id && g.status === 'Approved').map((g) => g.date) : allRecordsFlat().filter((r) => sameCompany(r, co) && r.status !== 'Cancelled').map((r) => r.date);
    dates.sort();
    return { co, count: lines.length, total: lines.reduce((t, l) => t + l.amount, 0), first: dates[0], last: dates[dates.length - 1] };
  }
  function psUpdatePreview(form) {
    const box = form.querySelector('#psPreview'); if (!box) return;
    const d = psPreviewData(form.companyId.value, form.from.value, form.to.value);
    const btn = form.querySelector('button[type=submit]');
    if (!d) { box.className = 'ps-preview'; box.textContent = ''; return; }
    if (d.count) {
      box.className = 'ps-preview ok';
      box.innerHTML = `<strong>${d.count} line${d.count === 1 ? '' : 's'}, ${fmtMoney(d.total)} of ${d.co.type === 'labour' ? 'worker' : 'driver'} pay</strong> for ${esc(d.co.name)} on these dates.`;
    } else {
      box.className = 'ps-preview warn';
      box.innerHTML = `<strong>Nothing to pay for ${esc(d.co.name)} on these dates.</strong> ${d.last ? `Its ${d.co.type === 'labour' ? 'approved hours run' : 'records run'} from ${pdfDate(d.first)} to ${pdfDate(d.last)}. Pick dates in that range.` : `There are no ${d.co.type === 'labour' ? 'approved labour hours' : 'daily records'} for it yet.`}`;
    }
    if (btn && psUi.people.length) btn.disabled = !d.count;
  }
  async function psDownloadExcel(sh) {
    const ExcelJS = await excelLib();
    const labour = sh.kind === 'labour';
    const wb = new ExcelJS.Workbook(); wb.creator = state.settings.businessName || 'The Big Box Group';
    const byName = new Map();
    const banks = new Map((sh.people || []).map((p) => [coName(p.name), p.bank]));
    for (const l of sh.lines) { const k = l.name || 'Unnamed'; if (!byName.has(k)) byName.set(k, { name: k, kind: labour ? 'labour' : 'driver', bank: banks.get(coName(k)) || null, lines: [] }); byName.get(k).lines.push(l); }
    weeklyPaySheet(wb, [...byName.values()], { title: `${sh.title}, weekly pay`, sub: `${sh.companyName}, ${psRange(sh)}. Downloaded ${new Date().toLocaleString('en-AU')}.`, bank: !!sh.people });
    const ws = wb.addWorksheet('Payments');
    ws.columns = [{ width: 13 }, { width: 26 }, { width: 24 }, { width: 10 }, { width: 13 }, { width: 10 }, { width: 18 }, { width: 18 }];
    ws.addRow([`${state.settings.businessName || 'The Big Box Group'}: ${sh.title}`]).font = { bold: true, size: 13 };
    ws.addRow([`${sh.companyName}, ${psRange(sh)}. Downloaded ${new Date().toLocaleString('en-AU')}.`]).font = { color: { argb: 'FF555555' } };
    if (sh.note) ws.addRow([sh.note]).font = { italic: true, color: { argb: 'FF555555' } };
    ws.addRow([]);
    const head = ws.addRow(['Date', labour ? 'Worker' : 'Driver', 'Details', labour ? 'Hours' : 'Parcels', 'Pay', 'Status', 'Paid on', 'Paid by']);
    head.eachCell((c) => { c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF131F3C' } }; });
    const first = ws.rowCount + 1;
    for (const l of sh.lines) {
      const [y, m, d] = l.date.split('-').map(Number);
      const row = ws.addRow([new Date(Date.UTC(y, m - 1, d)), l.name, l.detail, l.qty == null ? null : l.qty, l.amount, l.paid ? 'Paid' : 'To pay', l.paidAt ? new Date(l.paidAt).toLocaleDateString('en-AU') : '', l.paidBy || '']);
      row.getCell(1).numFmt = 'dd/mm/yyyy'; row.getCell(5).numFmt = '"$"#,##0.00';
    }
    const last = ws.rowCount;
    const tot = ws.addRow(['', 'Total', '', '', sh.lines.length ? { formula: `SUM(E${first}:E${last})`, result: sh.total } : 0]);
    const due = ws.addRow(['', 'Still to pay', '', '', sh.lines.length ? { formula: `SUMIF(F${first}:F${last},"To pay",E${first}:E${last})`, result: sh.unpaid } : 0]);
    [tot, due].forEach((r) => { r.font = { bold: true }; r.getCell(5).numFmt = '"$"#,##0.00'; });
    ws.views = [{ state: 'frozen', ySplit: first - 1 }];
    if (sh.lines.length) ws.autoFilter = { from: { row: first - 1, column: 1 }, to: { row: last, column: 8 } };
    const ws2 = wb.addWorksheet(labour ? 'By worker' : 'By driver');
    ws2.columns = [{ width: 28 }, { width: 10 }, { width: 14 }, { width: 14 }];
    const h2 = ws2.addRow([labour ? 'Worker' : 'Driver', 'Lines', 'Total pay', 'Still to pay']);
    h2.eachCell((c) => { c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF131F3C' } }; });
    const people = {};
    sh.lines.forEach((l) => { const k = l.name || 'Unnamed'; people[k] = people[k] || { n: 0, t: 0, u: 0 }; people[k].n++; people[k].t += l.amount; if (!l.paid) people[k].u += l.amount; });
    Object.keys(people).sort().forEach((k) => { const r = ws2.addRow([k, people[k].n, Math.round(people[k].t * 100) / 100, Math.round(people[k].u * 100) / 100]); r.getCell(3).numFmt = r.getCell(4).numFmt = '"$"#,##0.00'; });
    const buf = await wb.xlsx.writeBuffer();
    const safe = (x) => String(x || '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
    await downloadBlobInBrowser(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `Payments-${safe(sh.companyName)}-${sh.from}-to-${sh.to}.xlsx`);
  }

  // Website enquiries: "Hire a labourer", "Register for work" and newsletter
  // sign-ups sent from the public home page. Each is also emailed to the office.
  const enqUi = { rows: null, loading: false, kind: '', open: '' };
  async function loadEnquiries() {
    enqUi.loading = true;
    try {
      const r = await fetch('/api/public/enquiries', { credentials: 'same-origin' });
      const body = await r.json();
      if (!r.ok) throw new Error(body.error || 'Could not load website enquiries.');
      enqUi.rows = body.enquiries;
    } catch (e) { toast(e.message, 'err'); enqUi.rows = enqUi.rows || []; }
    finally { enqUi.loading = false; }
    if (state.route === 'enquiries') renderView();
  }
  async function enquiryUpdate(body) {
    const r = await fetch('/api/public/enquiries', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-requested-with': 'uma' }, body: JSON.stringify(body) });
    if (!r.ok) { const b = await r.json().catch(() => ({})); throw new Error(b.error || 'That did not work.'); }
  }
  const ENQ_LABELS = { name: 'Name', phone: 'Phone', email: 'Email', location: 'Location', service: 'Service', time: 'Time', date: 'Date', note: 'Note',
    firstName: 'First name', lastName: 'Last name', street: 'Street address', street2: 'Address line 2', suburb: 'Suburb', state: 'State', postcode: 'Postcode', country: 'Country',
    mobile: 'Mobile', alternate: 'Alternate', emergency: 'Emergency contact', hours: 'Availability (hours)', workRights: 'Work rights', role: 'Work wanted' };
  function enquiryWho(e) { const f = e.fields || {}; return e.kind === 'job' ? `${f.firstName || ''} ${f.lastName || ''}`.trim() : e.kind === 'hire' ? f.name : f.email; }
  function viewEnquiries() {
    if (enqUi.rows === null) { if (!enqUi.loading) loadEnquiries(); return `<div class="view-header"><div><h1>Website enquiries</h1></div></div><div class="card"><p class="helptext">Loading…</p></div>`; }
    const rows = enqUi.rows.filter((e) => !enqUi.kind || e.kind === enqUi.kind);
    const unread = enqUi.rows.filter((e) => !e.read).length;
    const tab = (k, label) => `<button type="button" aria-pressed="${enqUi.kind === k}" data-action="enq-kind" data-kind="${k}">${label}</button>`;
    const body = rows.map((e) => {
      const f = e.fields || {};
      const open = enqUi.open === e.id;
      const contact = [f.phone || f.mobile, f.email].filter(Boolean).map(esc).join(' · ');
      const what = e.kind === 'hire' ? esc(f.service || '') + (f.location ? ` in ${esc(f.location)}` : '') : e.kind === 'job' ? esc([f.role || 'Any work', f.suburb, f.workRights].filter(Boolean).join(', ')) : 'Newsletter';
      return `<tr class="${e.read ? '' : 'row-unread'}">
        <td class="nowrap">${fmtWhen(e.at)}${e.emailed ? '' : '<div class="cell-sub"><span class="status-dot warn">Email not sent</span></div>'}</td>
        <td><span class="pill ${e.kind === 'hire' ? 'pill-paid' : e.kind === 'job' ? 'pill-pending' : ''}">${e.kind === 'hire' ? 'Hire request' : e.kind === 'job' ? 'Job application' : 'Newsletter'}</span></td>
        <td><div class="cell-title">${esc(enquiryWho(e) || '')}</div><div class="cell-sub">${contact}</div></td>
        <td class="cell-wrap">${what}${open ? `<dl class="kv enq-detail">${Object.keys(f).filter((k) => f[k]).map((k) => `<dt>${esc(ENQ_LABELS[k] || k)}</dt><dd style="white-space:pre-wrap;">${esc(f[k])}</dd>`).join('')}</dl>` : ''}</td>
        <td class="nowrap"><button class="btn btn-sm" data-action="enq-open" data-id="${esc(e.id)}">${open ? 'Hide' : 'Open'}</button> <button class="btn btn-sm btn-ghost" data-action="enq-delete" data-id="${esc(e.id)}">Delete</button></td>
      </tr>`;
    }).join('');
    return `
      <div class="view-header">
        <div><h1>Website enquiries</h1><div class="sub">Sent from the forms on your home page${unread ? ` · ${unread} new` : ''}. Each one is also emailed to the office.</div></div>
        <div class="view-actions"><button class="btn" data-action="enq-refresh">Refresh</button></div>
      </div>
      <div class="seg" style="margin-bottom:14px;">${tab('', 'All')}${tab('hire', 'Hire requests')}${tab('job', 'Job applications')}${tab('newsletter', 'Newsletter')}</div>
      <div>${rows.length ? `<div class="table-wrap"><table class="data enq-table"><thead><tr><th>When</th><th>Type</th><th>From</th><th>Details</th><th></th></tr></thead><tbody>${body}</tbody></table></div>` : '<div class="card"><p class="helptext">Nothing here yet. Enquiries from the website will show up here.</p></div>'}</div>`;
  }
  const ENQ_ACTIONS = {
    'enq-refresh': () => { enqUi.rows = null; renderView(); },
    'enq-kind': (el) => { enqUi.kind = el.dataset.kind || ''; renderView(); },
    'enq-open': async (el) => {
      const id = el.dataset.id; enqUi.open = enqUi.open === id ? '' : id;
      const row = enqUi.rows.find((r) => r.id === id);
      if (row && !row.read && enqUi.open) { row.read = true; enquiryUpdate({ id, read: true }).catch(() => {}); }
      renderView();
    },
    'enq-delete': async (el) => {
      if (!await confirmDialog('Delete this enquiry? It can\u2019t be brought back.', { okLabel: 'Delete', danger: true })) return;
      try { await enquiryUpdate({ id: el.dataset.id, delete: true }); enqUi.rows = enqUi.rows.filter((r) => r.id !== el.dataset.id); toast('Enquiry deleted.', 'ok'); renderView(); }
      catch (e) { toast(e.message, 'err'); }
    },
  };

  function viewActivity() {
    if (activityUi.entries === null) { if (!activityUi.loading) loadActivity(); return `<div class="view-header"><div><h1>Activity log</h1></div></div><div class="card"><p class="helptext">Loading activity…</p></div>`; }
    const people = state.staff.filter((s) => ELEVATED.includes(s.role) || s.role === 'driver');
    const rows = activityUi.entries.map((e) => `
      <tr class="${/failed|locked/.test(e.action) ? 'row-alert' : ''}">
        <td class="tnum nowrap">${fmtWhen(e.at)}</td>
        <td><div class="cell-title">${esc(e.actorName)}</div><div class="cell-sub">${esc(roleLabel(e.actorRole) || '')}</div></td>
        <td><span class="act-tag act-${esc(e.action)}">${esc(ACTIVITY_ACTIONS[e.action] || e.action)}</span></td>
        <td class="cell-wrap">${esc(e.summary)}${e.changes && e.changes.length ? ` <button class="link-btn" data-action="activity-open" data-id="${esc(e.id)}">${activityUi.open === e.id ? 'Hide' : 'Details'}</button>` : ''}
          ${activityUi.open === e.id ? `<table class="mini-diff"><tr><th>Field</th><th>Before</th><th>After</th></tr>${e.changes.map((c) => `<tr><td>${esc(c.field)}</td><td>${esc(c.from == null ? '—' : typeof c.from === 'string' ? c.from : JSON.stringify(c.from))}</td><td>${esc(c.to == null ? '—' : typeof c.to === 'string' ? c.to : JSON.stringify(c.to))}</td></tr>`).join('')}</table>` : ''}</td>
        <td class="muted nowrap">${esc(e.ip || '')}</td>
      </tr>`).join('');
    return `
      <div class="view-header">
        <div><h1>Activity log</h1><div class="sub">Every sign-in, change, approval and document update — who did it and when</div></div>
        <div class="view-actions"><button class="btn" data-action="activity-export">Export CSV</button></div>
      </div>
      <form class="filter-bar" data-onsubmit="activity-filter">
        <label>From<input type="date" name="from" value="${esc(activityUi.from)}"></label>
        <label>To<input type="date" name="to" value="${esc(activityUi.to)}"></label>
        <label>Type<select name="action"><option value="">All types</option>${Object.entries(ACTIVITY_ACTIONS).map(([k, v]) => `<option value="${k}" ${activityUi.action === k ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select></label>
        <label>Person<select name="actor"><option value="">Anyone</option>${people.map((s) => `<option value="${esc(s.id)}" ${activityUi.actor === s.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select></label>
        ${state.companies.length ? `<label>Company<select name="companyId"><option value="">All</option>${state.companies.map((c) => `<option value="${esc(c.id)}" ${activityUi.companyId === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>` : ''}
        <label class="grow">Search<input type="search" name="q" value="${esc(activityUi.q)}" placeholder="Name, driver, document…"></label>
        <button class="btn btn-primary" type="submit">Apply</button>
      </form>
      <p class="helptext">${activityUi.total} ${activityUi.total === 1 ? 'entry' : 'entries'}${activityUi.total > activityUi.entries.length ? ` (showing the newest ${activityUi.entries.length})` : ''}</p>
      <div class="table-wrap"><table class="data"><thead><tr><th>When</th><th>Who</th><th>What</th><th>Details</th><th>From IP</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="5"><div class="empty-state">Nothing recorded for these filters.</div></td></tr>'}</tbody></table></div>`;
  }

  // My account
  function viewAccount() {
    const s = state.session || {};
    const elevated = ELEVATED.includes(s.role);
    return `
      <div class="view-header"><div><h1>My account</h1><div class="sub">Your details and sign-in security</div></div></div>
      <div class="grid-2">
        <div class="card">
          <h3>Your details</h3>
          <dl class="kv">
            <dt>Name</dt><dd>${esc(s.name || '')}</dd>
            <dt>Role</dt><dd>${roleBadge(s.kind || s.role)}${s.subcontractorName ? ` · ${esc(s.subcontractorName)}` : ''}</dd>
            ${s.email ? `<dt>Email</dt><dd>${esc(s.email)}</dd>` : ''}
            ${s.username ? `<dt>Username</dt><dd>@${esc(s.username)}</dd>` : ''}
            ${s.mobile ? `<dt>Mobile</dt><dd>${esc(s.mobile)}</dd>` : ''}
            ${s.role === 'subadmin' ? `<dt>Companies</dt><dd>${companyNames(s.companyIds)}</dd>` : ''}
          </dl>
          <p class="helptext">To change these details, ask a Main Admin.</p>
        </div>
        <div class="card">
          <h3>Security</h3>
          <dl class="kv">
            <dt>Password</dt><dd>${s.hasPassword ? 'Set' : 'Not set (you sign in with a PIN)'}</dd>
            <dt>Sign-in code</dt><dd><span class="status-dot ok">${s.mfaMethod === 'totp' ? 'Authenticator app' : `Emailed${s.email ? ' to ' + esc(s.email) : ''}`}</span></dd>
            <dt>Recovery codes</dt><dd>${s.recoveryCodesLeft ? `${s.recoveryCodesLeft} unused` : 'None yet'}</dd>
            ${s.idleMinutes ? `<dt>Auto sign-out</dt><dd>After ${s.idleMinutes} minutes without activity</dd>` : ''}
          </dl>
          <div class="manage-actions">
            ${s.hasPassword ? `<button class="btn btn-sm" data-action="account-mfa-switch">${s.mfaMethod === 'totp' ? 'Get codes by email instead' : 'Use an authenticator app instead'}</button>
            <button class="btn btn-sm" data-action="account-recovery-open">Make recovery codes</button>` : ''}
            <button class="btn btn-sm" data-action="switch-user">Sign out</button>
          </div>
          <p class="helptext" style="margin-top:10px;">Recovery codes let you sign in once each if you can't get your sign-in code. Keep them somewhere safe.</p>
        </div>
      </div>
      <div class="card" style="margin-top:16px;max-width:560px;">
        <h3>${s.hasPassword ? 'Change password' : 'Set a password'}</h3>
        <form data-onsubmit="account-password" autocomplete="off">
          <div class="field"><label class="field-label">${s.hasPassword ? 'Current password' : 'Current PIN'}</label><input name="current" type="password" autocomplete="current-password" required></div>
          <div class="field"><label class="field-label">New password</label><input name="password" type="password" autocomplete="new-password" required></div>
          <div class="field"><label class="field-label">Confirm new password</label><input name="confirm" type="password" autocomplete="new-password" required></div>
          <p class="helptext">At least 10 characters, using three of: lower-case letters, capitals, numbers and symbols. Changing it signs you out on your other devices.</p>
          <div class="modal-actions" style="justify-content:flex-start;"><button class="btn btn-primary" type="submit">${s.hasPassword ? 'Change password' : 'Set password'}</button></div>
        </form>
      </div>
      ${notificationPrefsCard()}`;
  }

  // Sign-in codes: emailed (default) or an authenticator app.
  const mfaSwitch = { secret: '', otpauth: '' };
  function passwordPrompt(title, intro, submit, label) {
    openModal(`<div class="modal-head"><h3>${title}</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      <p class="helptext" style="margin-bottom:12px;">${intro}</p>
      <form data-onsubmit="${submit}"><div class="field"><label class="field-label">Your password</label><input name="password" type="password" autocomplete="current-password" required></div>
      <div class="modal-actions"><button type="button" class="btn" data-action="modal-close">Cancel</button><button class="btn btn-primary" type="submit">${label}</button></div></form>`);
  }
  function showRecoveryCodes(codes, title) {
    openModal(`<div class="modal-head"><h3>${title || 'Your recovery codes'}</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      <p>Each code signs you in once if you can't get your sign-in code. Save them now, they won't be shown again. Any older codes stop working.</p>
      <div class="auth-recovery">${codes.map((c) => `<code>${esc(c)}</code>`).join('')}</div>
      <div class="modal-actions"><button class="btn btn-primary" data-action="account-codes-saved">I've saved them</button></div>`);
  }
  async function refreshMe() {
    try { const r = await fetch('/api/auth/me', { credentials: 'same-origin' }); if (r.ok) Object.assign(state.session, sessionFromStaff((await r.json()).user)); } catch (e) {}
  }

  const USER_ACTIONS = {
    'account-mfa-switch': () => {
      if (state.session.mfaMethod === 'totp') passwordPrompt('Get codes by email', `Sign-in codes will be emailed to ${esc(state.session.email || 'your email')} instead of coming from the app.`, 'account-totp-off', 'Switch to email');
      else passwordPrompt('Use an authenticator app', 'Instead of an email, you’ll enter the code shown in an app like Google Authenticator or Microsoft Authenticator. Enter your password to start.', 'account-totp-start', 'Continue');
    },
    'account-recovery-open': () => passwordPrompt('Make recovery codes', 'You’ll get 10 new codes. Any you made before stop working.', 'account-recovery', 'Make codes'),
    'account-codes-saved': () => { closeModal(); refreshMe().then(renderView); },
    'users-tab': (el) => { usersUi.tab = el.dataset.tab; renderView(); },
    'user-add': () => openModal(`<div class="modal-head"><h3>Add user</h3><button data-action="modal-close" aria-label="Close">✕</button></div>${userForm(null)}`, { wide: true }),
    'user-edit': (el) => {
      const u = usersUi.users.find((x) => x.id === el.dataset.id);
      if (!u) return;
      openModal(`<div class="modal-head"><h3>${esc(u.name)} <span class="muted">${esc(roleLabel(u.role))}</span></h3><button data-action="modal-close" aria-label="Close">✕</button></div>${userManagePanel(u)}<hr class="sep">${userForm(u)}`, { wide: true });
    },
    'user-invite': async (el) => {
      const u = usersUi.users.find((x) => x.id === el.dataset.id);
      try { showSetupLink(u ? u.name : 'this user', await userApi(`/api/users/${encodeURIComponent(el.dataset.id)}/invite`)); }
      catch (e) { toast(e.message, 'err'); }
    },
    'user-reset-2fa': async (el) => {
      if (!await confirmDialog('Turn off their authenticator app? Their sign-in codes will be emailed to them instead, and they\u2019ll be signed out everywhere.', { okLabel: 'Switch to email codes', danger: true })) return;
      try { await userApi(`/api/users/${encodeURIComponent(el.dataset.id)}/reset-2fa`); toast('Done. Their sign-in codes will be emailed now.', 'ok'); closeModal(); loadUsers(true); }
      catch (e) { toast(e.message, 'err'); }
    },
    'user-unlock': async (el) => {
      try { await userApi(`/api/users/${encodeURIComponent(el.dataset.id)}/unlock`); toast('Login unlocked.', 'ok'); closeModal(); loadUsers(true); }
      catch (e) { toast(e.message, 'err'); }
    },
    'user-signout': async (el) => {
      try { await userApi(`/api/users/${encodeURIComponent(el.dataset.id)}/sessions`); toast('Signed out of all devices.', 'ok'); }
      catch (e) { toast(e.message, 'err'); }
    },
    'user-active': async (el) => {
      const active = el.dataset.active === '1';
      if (!active && !await confirmDialog('Deactivate this user? They will be signed out and can\u2019t sign in until reactivated.', { okLabel: 'Deactivate', danger: true })) return;
      try { await state.db.doc('staff/' + el.dataset.id).update({ active }); toast(active ? 'User reactivated.' : 'User deactivated.', 'ok'); closeModal(); await loadStaff(); loadUsers(true); }
      catch (e) { toast(e.message, 'err'); }
    },
    'user-delete': async (el) => {
      const u = usersUi.users.find((x) => x.id === el.dataset.id);
      if (!await confirmDialog(`Delete ${u ? u.name : 'this user'}'s login? This can\u2019t be undone. Their past activity stays in the log.`, { okLabel: 'Delete login', danger: true })) return;
      try { await state.db.doc('staff/' + el.dataset.id).delete(); toast('Login deleted.', 'ok'); closeModal(); await loadStaff(); loadUsers(true); }
      catch (e) { toast(e.message, 'err'); }
    },
    'copy-input': async (el) => {
      const input = document.getElementById(el.dataset.for);
      if (!input) return;
      try { await navigator.clipboard.writeText(input.value); toast('Copied.', 'ok'); } catch (e) { input.select(); toast('Press Ctrl+C (or long-press) to copy.', 'ok'); }
    },
    'activity-open': (el) => { activityUi.open = activityUi.open === el.dataset.id ? null : el.dataset.id; renderView(); },
    'activity-export': () => {
      const rows = [['When', 'Who', 'Role', 'Type', 'Details', 'IP']].concat((activityUi.entries || []).map((e) => [e.at, e.actorName, roleLabel(e.actorRole), ACTIVITY_ACTIONS[e.action] || e.action, e.summary, e.ip || '']));
      const csv = rows.map((r) => r.map((v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`).join(',')).join('\r\n');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv' }));
      a.download = `activity-${activityUi.from}-to-${activityUi.to}.csv`;
      document.body.appendChild(a); a.click(); a.remove();
    },
  };
  const USER_SUBMITS = {
    'user-save': async (form) => {
      const fd = new FormData(form);
      const id = form.dataset.id;
      const role = String(fd.get('role') || 'staff');
      const data = {
        name: String(fd.get('name') || '').trim(), mobile: normalizeMobile(fd.get('mobile') || ''), email: String(fd.get('email') || '').trim().toLowerCase(),
        username: String(fd.get('username') || '').trim().toLowerCase(), role,
      };
      if (!data.name) { toast('Enter their name.', 'err'); return; }
      if (!data.email && !data.mobile && !data.username) { toast('Add an email, mobile or username so they can sign in.', 'err'); return; }
      if (role === 'subadmin' || role === 'subcontractor') {
        data.companyIds = fd.getAll('companyIds').map(String);
        if (role === 'subadmin') data.permissions = fd.getAll('permissions').map(String);
        data.subcontractorName = String(fd.get('subcontractorName') || '').trim();
        if (!data.companyIds.length) { toast('Tick at least one company.', 'err'); return; }
      }
      if (role === 'admin') data.adminPermissions = fd.getAll('adminPermissions').map(String);
      if (role === 'staff') data.pages = fd.getAll('pages').map(String);
      try {
        if (id) {
          await state.db.doc('staff/' + id).update(data);
          toast('Saved.', 'ok'); closeModal();
        } else {
          data.active = true; data.createdAt = new Date().toISOString();
          const ref = await state.db.collection('staff').add(data);
          closeModal();
          showSetupLink(data.name, await userApi(`/api/users/${encodeURIComponent(ref.id)}/invite`));
        }
        await loadStaff(); loadUsers(true);
      } catch (e) { toast(e.message, 'err'); }
    },
    'activity-filter': (form) => {
      const fd = new FormData(form);
      ['from', 'to', 'action', 'actor', 'companyId', 'q'].forEach((k) => { activityUi[k] = String(fd.get(k) || ''); });
      activityUi.entries = activityUi.entries || [];
      loadActivity();
    },
    'account-password': async (form) => {
      const fd = new FormData(form);
      if (fd.get('password') !== fd.get('confirm')) { toast('The two new passwords don\u2019t match.', 'err'); return; }
      const r = await authCall('/api/auth/password', { current: fd.get('current'), password: fd.get('password') });
      if (!r.ok) { toast(r.data.error || 'Could not change the password.', 'err'); return; }
      state.session.hasPassword = true; form.reset(); toast('Password changed. Other devices have been signed out.', 'ok'); renderView();
    },
    'account-recovery': async (form) => {
      const r = await authCall('/api/auth/recovery-codes', { password: new FormData(form).get('password') });
      if (!r.ok) { toast(r.data.error || 'That did not work.', 'err'); return; }
      showRecoveryCodes(r.data.recoveryCodes, 'Your new recovery codes');
    },
    'account-totp-start': async (form) => {
      const r = await authCall('/api/auth/totp/start', { password: new FormData(form).get('password') });
      if (!r.ok) { toast(r.data.error || 'That did not work.', 'err'); return; }
      mfaSwitch.secret = r.data.secret; mfaSwitch.otpauth = r.data.otpauth;
      try { await loadScriptOnce('vendor/qrcode.js'); } catch (e) {}
      let qr = '';
      try { if (window.qrcode) { const q = window.qrcode(0, 'M'); q.addData(mfaSwitch.otpauth); q.make(); qr = q.createSvgTag({ cellSize: 5, margin: 2, scalable: true }); } } catch (e) { qr = ''; }
      openModal(`<div class="modal-head"><h3>Set up your authenticator app</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
        <ol class="auth-steps">
          <li><strong>Open an authenticator app</strong><span>Google Authenticator, Microsoft Authenticator or similar (free).</span></li>
          <li><strong>Scan this code</strong><div class="auth-qr">${qr || ''}</div>
            <details class="auth-manual"><summary>Can't scan? Enter this key instead</summary><code class="auth-key">${esc(mfaSwitch.secret.replace(/(.{4})/g, '$1 ').trim())}</code></details></li>
          <li><strong>Enter the 6-digit code the app shows</strong>
            <form data-onsubmit="account-totp-confirm"><div class="field"><input name="code" class="auth-code" autocomplete="one-time-code" inputmode="numeric" maxlength="7" placeholder="123 456" required aria-label="6-digit code"></div>
            <div class="modal-actions"><button type="button" class="btn" data-action="modal-close">Cancel</button><button class="btn btn-primary" type="submit">Turn on</button></div></form></li>
        </ol>`);
    },
    'account-totp-confirm': async (form) => {
      const r = await authCall('/api/auth/totp/confirm', { code: String(new FormData(form).get('code') || '').replace(/\s+/g, '') });
      if (!r.ok) { toast(r.data.error || 'That code is not right.', 'err'); return; }
      state.session.mfaMethod = 'totp';
      showRecoveryCodes(r.data.recoveryCodes, 'App set up. Save your recovery codes');
    },
    'account-totp-off': async (form) => {
      const r = await authCall('/api/auth/totp/off', { password: new FormData(form).get('password') });
      if (!r.ok) { toast(r.data.error || 'That did not work.', 'err'); return; }
      state.session.mfaMethod = 'email'; closeModal(); toast('Sign-in codes will be emailed to you now.', 'ok'); renderView();
    },
  };
  const USER_CHANGES = {
    'users-search': (el) => { usersUi.q = el.value; renderView(); },
  };

  // Show the options for the chosen role in the user form.
  document.addEventListener('change', (e) => {
    const f = e.target && e.target.closest && e.target.closest('.user-form');
    if (!f || e.target.name !== 'role') return;
    f.querySelectorAll('[data-role-panel]').forEach((p) => { p.hidden = !p.dataset.rolePanel.split(' ').includes(e.target.value); });
  });

  // View router
  const VIEWS = {
    users: viewUsers, activity: viewActivity, account: viewAccount, enquiries: viewEnquiries, 'payment-sheets': viewPaymentSheets, 'pay-run': viewPayRun, 'hiring-calls': viewHiringCalls,
    onboarding: viewOnboarding, applications: viewApplications, documents: viewDocuments, 'driver-review': viewDriverReview,
    dashboard: viewDashboard, entry: viewEntry, records: viewRecords, drivers: viewDrivers, companies: viewCompanies,
    summary: viewSummary, export: viewExport, settings: viewSettings,
    labour: () => viewLabour(),
    'rate-cards': () => viewRateCards(),
    'labour-shifts': () => viewLabourShifts(),
    'my-payslips': () => viewMyPaySlips(),
    'labour-log': () => viewLabourLog(), 'labour-my-shifts': () => viewLabourMyShifts(), 'labour-my-history': () => viewLabourMyHistory(), 'labour-logs': () => viewLabourLogs(),
    invoices: () => viewInvoices(),
    'driver-submissions': () => viewDriverSubmissions(), 'driver-submit': () => viewDriverSubmit(), 'driver-my-history': () => viewDriverMyHistory(),
    'driver-route': () => viewDriverRoute(), routes: () => viewRoutesAdmin(), 'live-map': () => viewLiveMap(), 'driver-invites': () => viewDriverInvites(),
    'delivery-blocks': () => viewDeliveryBlocks(),
  };
  // Route planner (Spoke-style)
  // A driver uploads the day's run sheet (.xlsx or .csv). Rows are grouped by
  // address into stops, looked up with Google via /api/route/geocode (cached
  // server-side), put into a short driving order in the browser (nearest
  // neighbour + 2-opt on straight-line distance), and saved as a 'routes' doc.
  // The driver works through the stops and ticks Delivered / Failed; the
  // counts pre-fill their daily submission. Admin/Manager see every route.
  const routeUi = { draft: null, busy: '', adminDate: '', viewId: null, showAll: false, reorder: false, photo: null };

  // Keep an unfinished route through a refresh
  // The run sheet being matched and the label photos being read live in the
  // page, so they are also kept on this phone (IndexedDB, per login, today
  // only) and brought back after a refresh or if the browser is closed.
  const DRAFT_DB = 'uma-drafts';
  let draftDbPromise = null;
  function draftDb() {
    if (!draftDbPromise) draftDbPromise = new Promise((resolve, reject) => {
      const r = indexedDB.open(DRAFT_DB, 1);
      r.onupgradeneeded = () => r.result.createObjectStore('d');
      r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error);
    });
    return draftDbPromise;
  }
  async function draftStore(key, value) {
    const db = await draftDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('d', 'readwrite');
      if (value == null) tx.objectStore('d').delete(key); else tx.objectStore('d').put(value, key);
      tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
    });
  }
  async function draftLoad(key) {
    const db = await draftDb();
    return new Promise((resolve, reject) => {
      const rq = db.transaction('d', 'readonly').objectStore('d').get(key);
      rq.onsuccess = () => resolve(rq.result || null); rq.onerror = () => reject(rq.error);
    });
  }
  const routeDraftKey = () => 'route:' + ((state.session && state.session.staffId) || 'anon');
  let routeDraftTimer = 0, routeDraftReady = false;
  function saveRouteDraftSoon() {
    if (!routeDraftReady || !state.session || typeof indexedDB === 'undefined') return;
    clearTimeout(routeDraftTimer);
    routeDraftTimer = setTimeout(() => {
      const ph = routeUi.photo;
      const keep = routeUi.draft || (ph && ph.items.length);
      const data = keep ? {
        date: todayStr(), savedAt: Date.now(), draft: routeUi.draft,
        photo: ph ? { target: ph.target, items: ph.items.map((it) => ({ id: it.id, thumb: it.thumb, status: it.status, labels: it.labels, error: it.error || '', tiles: it.tiles || null })) } : null,
      } : null;
      draftStore(routeDraftKey(), data).catch(() => {});
    }, 300);
  }
  async function restoreRouteDraft() {
    routeDraftReady = true;
    if (!state.session || typeof indexedDB === 'undefined') return false;
    try {
      const d = await draftLoad(routeDraftKey());
      if (!d) return false;
      if (d.date !== todayStr()) { draftStore(routeDraftKey(), null).catch(() => {}); return false; }
      let any = false;
      if (!routeUi.draft && d.draft) { routeUi.draft = d.draft; any = true; }
      if (!routeUi.photo && d.photo && d.photo.items && d.photo.items.length) {
        routeUi.photo = d.photo;
        // Photos that were being read when the page closed are read again.
        routeUi.photo.items.forEach((it) => {
          if (['reading', 'checking', 'queued'].includes(it.status)) {
            if (it.labels && it.labels.length) { it.status = 'done'; delete it.tiles; } // already read (was only double-checking)
            else if (it.tiles && it.tiles.length) { it.status = 'queued'; it.error = ''; }
            else { it.status = 'error'; it.error = 'Interrupted — please add this photo again.'; }
          }
        });
        any = true;
        setTimeout(() => runPhotoQueue(), 0);
      }
      return any;
    } catch (e) { return false; }
  }
  const ROUTE_FIELDS = [
    ['address', 'Street address', /^(delivery |receiver |consignee |customer |recipient )?(street )?(address|addr)( ?line ?1)?$|^street$|address 1|address line 1|delivery address/],
    ['suburb', 'Suburb / city', /suburb|city|town|locality/],
    ['state', 'State', /^state$|^st$|province|region/],
    ['postcode', 'Postcode', /post ?code|zip|^pc$|pcode/],
    ['name', 'Recipient name', /recipient|consignee|receiver|customer|^name$|full name|contact name/],
    ['phone', 'Phone', /phone|mobile|^tel|contact (no|number)/],
    ['ref', 'Parcel / tracking no.', /tracking|consignment|connote|con note|parcel ?(id|no|number)|barcode|article|reference|^ref|order (no|id|number)|label/],
    ['parcels', 'Number of parcels', /^(qty|quantity|pieces|pcs|parcels|items|item count|count)$/],
    ['notes', 'Delivery notes', /note|instruction|comment|remark|special/],
    ['email', 'Email', /e-?mail/],
    ['earliest', 'Earliest arrival', /earliest|window ?(start|from)|time ?from|from time|ready ?time|open(ing)? time/],
    ['latest', 'Latest arrival', /latest|window ?(end|to)|time ?to|to time|deadline|clos(e|ing) time/],
    ['timeAtStop', 'Time at stop (min)', /time at stop|service ?time|stop duration|^duration$/],
    ['stopType', 'Stop type', /stop ?type|^type$|delivery ?\/ ?pick ?up|job ?type/],
  ];
  const PKG_SIZES = ['Small', 'Medium', 'Large'];
  const PKG_TYPES = ['Box', 'Bag', 'Letter'];
  const PKG_POSITIONS = ['Front', 'Middle', 'Back'];
  const PKG_SIDES = ['Left', 'Right'];
  const PKG_SURFACES = ['Floor', 'Shelf'];
  const STOP_COLOURS = [['', 'Auto'], ['#2f6fd6', 'Blue'], ['#1f7a52', 'Green'], ['#d97a1e', 'Orange'], ['#c0392b', 'Red'], ['#7b4bc4', 'Purple'], ['#14919b', 'Teal'], ['#c2417f', 'Pink']];
  // Run-sheet times come as "9:00", "09:00", "9am", "0900" or Excel time values.
  function parseClock(v) {
    const t = String(v || '').trim().toLowerCase();
    if (!t) return '';
    const m = t.match(/^(\d{1,2})(?::|\.)?(\d{2})?\s*(am|pm)?$/);
    if (!m) return '';
    let h = Number(m[1]); const min = Number(m[2] || 0);
    if (m[3] === 'pm' && h < 12) h += 12;
    if (m[3] === 'am' && h === 12) h = 0;
    if (!m[2] && !m[3] && t.length === 4) { h = Number(t.slice(0, 2)); }
    if (h > 23 || min > 59) return '';
    return String(h).padStart(2, '0') + ':' + String(min).padStart(2, '0');
  }
  const clockSec = (hhmm) => { if (!hhmm) return null; const [h, m] = String(hhmm).split(':').map(Number); return Number.isFinite(h) ? h * 3600 + (m || 0) * 60 : null; };
  const stopServiceSec = (s) => (s && s.serviceMin != null && s.serviceMin !== '' ? Math.max(0, Number(s.serviceMin)) * 60 : STOP_SERVICE_SEC);
  const fmtWindow = (s) => (s.windowStart || s.windowEnd ? `${s.windowStart ? fmtClock(new Date(2000, 0, 1, ...s.windowStart.split(':').map(Number))) : 'Anytime'}–${s.windowEnd ? fmtClock(new Date(2000, 0, 1, ...s.windowEnd.split(':').map(Number))) : 'Anytime'}` : '');
  const FAIL_REASONS = ['Nobody home', 'Address not found', 'No safe place', 'Access issue', 'Refused', 'Damaged', 'Other'];

  async function loadRoutes() {
    const q = await state.db.collection('routes').get();
    state.routes = q.docs.map((d) => Object.assign({ id: d.id }, d.data()));
    state.routes.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  }
  function todaysRoute(driverId) {
    const today = todayStr();
    return (state.routes || []).find((r) => r.driverId === driverId && r.date === today && r.status !== 'archived') || null;
  }
  function routeCounts(route) {
    const stops = (route && route.stops) || [];
    const parcels = (s) => Number(s.parcels) || 1;
    return {
      stops: stops.length,
      done: stops.filter((s) => s.status !== 'pending').length,
      delivered: stops.filter((s) => s.status === 'delivered' && s.stopType !== 'pickup').reduce((n, s) => n + parcels(s), 0),
      pickedUp: stops.filter((s) => s.status === 'delivered' && s.stopType === 'pickup').reduce((n, s) => n + parcels(s), 0),
      failed: stops.filter((s) => s.status === 'failed').reduce((n, s) => n + parcels(s), 0),
      parcels: stops.reduce((n, s) => n + parcels(s), 0),
    };
  }

  // Reading the run sheet
  function parseCsv(text) {
    const rows = []; let row = []; let cell = ''; let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quoted) {
        if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
        else if (ch === '"') quoted = false;
        else cell += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ',' || ch === '\t' || ch === ';') { row.push(cell); cell = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(cell); rows.push(row); row = []; cell = '';
      } else cell += ch;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    return rows;
  }
  function cellText(v) {
    if (v == null) return '';
    if (typeof v === 'object') {
      if (v.richText) return v.richText.map((t) => t.text).join('');
      if (v.text != null) return String(v.text);
      if (v.result != null) return String(v.result);
    }
    if (v instanceof Date) {
      // Excel stores times-of-day as dates on 30 Dec 1899.
      if (v.getUTCFullYear() < 1901) return String(v.getUTCHours()).padStart(2, '0') + ':' + String(v.getUTCMinutes()).padStart(2, '0');
      return v.toISOString().slice(0, 10);
    }
    return String(v);
  }
  // PDF run sheets (read on the phone with Mozilla's pdf.js)
  async function pdfLib() {
    await loadScriptOnce('vendor/pdfjs/pdf.min.js');
    const lib = window.pdfjsLib;
    if (!lib) throw new Error('The PDF reader could not load. Check your connection and try again.');
    lib.GlobalWorkerOptions.workerSrc = new URL('vendor/pdfjs/pdf.worker.min.js', location.href).href;
    return lib;
  }
  const PDF_MAX_PAGES = 30;
  // Text lines of each page, each line split into cells where there's a gap.
  async function pdfLines(doc) {
    const out = [];
    for (let pn = 1; pn <= Math.min(doc.numPages, PDF_MAX_PAGES); pn++) {
      const page = await doc.getPage(pn);
      const tc = await page.getTextContent();
      const items = tc.items.filter((it) => it.str && it.str.trim()).map((it) => ({ x: it.transform[4], y: it.transform[5], w: it.width || 0, h: Math.abs(it.transform[3]) || 10, s: it.str }));
      items.sort((a, b) => b.y - a.y || a.x - b.x);
      const lines = [];
      items.forEach((it) => {
        const ln = lines.find((l) => Math.abs(l.y - it.y) <= Math.max(2, it.h * 0.35));
        if (ln) ln.items.push(it); else lines.push({ y: it.y, items: [it] });
      });
      lines.sort((a, b) => b.y - a.y).forEach((l) => {
        l.items.sort((a, b) => a.x - b.x);
        const cells = [];
        l.items.forEach((it) => {
          const last = cells[cells.length - 1];
          if (last && it.x - last.end < Math.max(6, it.h * 0.9)) { last.s += (it.x - last.end > it.h * 0.15 ? ' ' : '') + it.s; last.end = it.x + it.w; }
          else cells.push({ x: it.x, end: it.x + it.w, s: it.s });
        });
        out.push({ page: pn, cells: cells.map((c) => ({ x: c.x, end: c.end, s: c.s.replace(/\s+/g, ' ').trim() })).filter((c) => c.s) });
      });
    }
    return out;
  }
  // A table with an "Address" heading becomes rows like a spreadsheet;
  // otherwise addresses are picked out line by line.
  function pdfToRows(lines) {
    const isHeader = (l) => l.cells.length >= 2 && l.cells.some((c) => ROUTE_FIELDS[0][2].test(c.s.toLowerCase().replace(/[^a-z ]/g, '').trim()));
    const hIdx = lines.findIndex(isHeader);
    if (hIdx < 0) return null;
    const header = lines[hIdx].cells;
    // Headings may be centred while entries are left-aligned: put each entry in
    // the column whose heading is nearest to it (by its left edge or its centre).
    const cols = header.map((c) => ({ x: c.x, mid: (c.x + c.end) / 2 }));
    const colOf = (cell) => {
      const mid = (cell.x + (cell.end || cell.x)) / 2;
      let k = 0, best = Infinity;
      cols.forEach((c, i) => { const d = Math.min(Math.abs(mid - c.mid), Math.abs(cell.x - c.x)); if (d < best) { best = d; k = i; } });
      return k;
    };
    const rows = [header.map((c) => c.s)];
    lines.slice(hIdx + 1).forEach((l) => {
      if (isHeader(l)) return; // repeated header on the next page
      const row = new Array(cols.length).fill('');
      l.cells.forEach((c) => { const k = colOf(c); row[k] = row[k] ? row[k] + ' ' + c.s : c.s; });
      if (!row.some(Boolean)) return;
      const prev = rows[rows.length - 1];
      // A line with nothing in the first column continues the row above (wrapped address).
      if (rows.length > 1 && !row[0] && prev) row.forEach((v, k) => { if (v) prev[k] = prev[k] ? prev[k] + ' ' + v : v; });
      else rows.push(row);
    });
    return rows.length > 1 ? rows : null;
  }
  async function readPdfRunSheet(file) {
    const lib = await pdfLib();
    const doc = await lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false }).promise;
    const lines = await pdfLines(doc);
    const textChars = lines.reduce((t, l) => t + l.cells.reduce((u, c) => u + c.s.length, 0), 0);
    if (textChars < 30) {
      // Scanned or photo PDF: turn each page into a picture for the label reader.
      const pages = [];
      for (let pn = 1; pn <= Math.min(doc.numPages, PDF_MAX_PAGES); pn++) {
        const page = await doc.getPage(pn);
        const vp = page.getViewport({ scale: Math.min(2.5, 1600 / page.getViewport({ scale: 1 }).width) });
        const c = document.createElement('canvas'); c.width = Math.round(vp.width); c.height = Math.round(vp.height);
        await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
        pages.push(await new Promise((res) => c.toBlob((b) => res(new File([b], `page-${pn}.jpg`, { type: 'image/jpeg' })), 'image/jpeg', 0.85)));
      }
      return { scannedPages: pages };
    }
    const rows = pdfToRows(lines);
    if (rows) return { rows };
    const labels = parseOcrText(lines.map((l) => l.cells.map((c) => c.s).join('  ')).join('\n'));
    if (!labels.length) throw new Error('No addresses found in this PDF. If it is a scan, try photos of the pages instead.');
    return { labels };
  }
  async function readRunSheet(file) {
    const name = file.name || 'run sheet';
    let rows;
    if (/\.pdf$/i.test(name) || file.type === 'application/pdf') {
      const r = await readPdfRunSheet(file);
      if (r.scannedPages) return { scannedPages: r.scannedPages, fileName: name };
      if (r.labels) {
        return { fileName: name, headers: ['Address', 'Suburb', 'State', 'Postcode', 'Recipient', 'Phone', 'Tracking', 'Notes'],
          rows: r.labels.map((l) => [l.address, l.suburb, l.state, l.postcode, l.name, l.phone, l.tracking, labelNotes(l)]),
          map: Object.assign(Object.fromEntries(ROUTE_FIELDS.map(([k]) => [k, -1])), { address: 0, suburb: 1, state: 2, postcode: 3, name: 4, phone: 5, ref: 6, notes: 7 }), fixedMap: true };
      }
      rows = r.rows;
    } else if (/\.csv$|\.txt$/i.test(name)) {
      rows = parseCsv(await file.text());
    } else if (/\.xlsx$/i.test(name)) {
      await excelLib();
      const wb = new window.ExcelJS.Workbook();
      await wb.xlsx.load(await file.arrayBuffer());
      const ws = wb.worksheets.find((w) => w.actualRowCount > 1) || wb.worksheets[0];
      if (!ws) throw new Error('This Excel file has no sheets.');
      rows = [];
      ws.eachRow({ includeEmpty: false }, (r) => {
        const vals = []; for (let c = 1; c <= r.cellCount; c++) vals.push(cellText(r.getCell(c).value));
        rows.push(vals);
      });
    } else if (/\.xls$/i.test(name)) {
      throw new Error('This is an old .xls file. Open it in Excel and "Save As" .xlsx (or CSV), then upload that.');
    } else {
      throw new Error('Upload an Excel (.xlsx), CSV or PDF file.');
    }
    rows = rows.map((r) => r.map((c) => String(c || '').trim())).filter((r) => r.some(Boolean));
    if (rows.length < 2) throw new Error('No delivery rows found in this file.');
    // Header row: the first row (within the top 10) that looks like column names.
    let headerIdx = 0, best = -1;
    rows.slice(0, 10).forEach((r, i) => {
      const score = r.filter((c) => ROUTE_FIELDS.some(([, , re]) => re.test(c.toLowerCase()))).length;
      if (score > best) { best = score; headerIdx = i; }
    });
    const headers = rows[headerIdx].map((h, i) => h || `Column ${i + 1}`);
    const body = rows.slice(headerIdx + 1).filter((r) => r.some(Boolean));
    const map = {};
    ROUTE_FIELDS.forEach(([key, , re]) => {
      const idx = headers.findIndex((h, i) => re.test(h.toLowerCase()) && !Object.values(map).includes(i));
      map[key] = idx;
    });
    if (map.address < 0) {
      // Fall back to the column that most often looks like a street address.
      let bestCol = -1, bestHits = 0;
      headers.forEach((_, i) => {
        const hits = body.slice(0, 30).filter((r) => /\d+[a-z]?\s+\w+.*\b(st|street|rd|road|ave|avenue|dr|drive|cres|ct|court|pl|place|pde|hwy|way|ln|lane|cl|close|blvd|tce|terrace)\b/i.test(r[i] || '')).length;
        if (hits > bestHits) { bestHits = hits; bestCol = i; }
      });
      map.address = bestCol;
    }
    return { fileName: name, headers, rows: body, map };
  }
  function draftStops(draft) {
    const m = draft.map; const get = (r, k) => (m[k] >= 0 ? String(r[m[k]] || '').trim() : '');
    const byAddr = new Map();
    draft.rows.forEach((r) => {
      const street = get(r, 'address');
      if (!street) return;
      const parts = [street];
      ['suburb', 'state', 'postcode'].forEach((k) => { const v = get(r, k); if (v && !street.toLowerCase().includes(v.toLowerCase())) parts.push(v); });
      const full = parts.join(', ');
      const key = full.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      const qty = Math.max(1, parseInt(get(r, 'parcels'), 10) || 1);
      const existing = byAddr.get(key);
      if (existing) {
        existing.parcels += qty;
        const ref = get(r, 'ref'); if (ref && !existing.refs.includes(ref)) existing.refs.push(ref);
        const note = get(r, 'notes'); if (note && !existing.notes.includes(note)) existing.notes = existing.notes ? existing.notes + ' · ' + note : note;
        const nm = get(r, 'name'); if (nm && !existing.name.toLowerCase().includes(nm.toLowerCase())) existing.name = existing.name ? existing.name + ', ' + nm : nm;
      } else {
        const svc = parseInt(get(r, 'timeAtStop'), 10);
        byAddr.set(key, { address: full, name: get(r, 'name'), phone: get(r, 'phone'), email: get(r, 'email'), refs: get(r, 'ref') ? [get(r, 'ref')] : [], parcels: qty, notes: get(r, 'notes'),
          windowStart: parseClock(get(r, 'earliest')), windowEnd: parseClock(get(r, 'latest')), serviceMin: Number.isFinite(svc) ? svc : null,
          stopType: /pick/i.test(get(r, 'stopType')) ? 'pickup' : 'delivery', placement: 'auto',
          parts: { street, suburb: get(r, 'suburb'), state: get(r, 'state'), postcode: get(r, 'postcode') } });
      }
    });
    return [...byAddr.values()];
  }

  // Ordering the stops
  // Costs come from real driving times (free OSRM routing service, called
  // from the phone) when available, otherwise from straight-line distance.
  // The solver builds several starting orders (nearest-neighbour, then
  // randomised variants) and improves each with 2-opt (reverse a stretch) and
  // Or-opt (move a run of 1–3 stops elsewhere), keeping the best.
  const OSRM_URL = 'https://router.project-osrm.org';
  const OSRM_MAX_POINTS = 100;          // public server limit per request
  const STOP_SERVICE_SEC = 120;         // time at each door, used for arrival times
  function kmBetween(a, b) {
    const R = 6371, toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  const straightMetres = (a, b) => kmBetween(a, b) * 1300;       // ×1.3 ≈ road distance
  const straightSeconds = (a, b) => (straightMetres(a, b) / 1000 / 35) * 3600; // ≈35 km/h suburban
  async function fetchJsonWithTimeout(url, ms) {
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), ms) : null;
    try {
      const res = await fetch(url, ctl ? { signal: ctl.signal } : {});
      if (!res.ok) return null;
      return await res.json();
    } catch (e) { return null; } finally { if (timer) clearTimeout(timer); }
  }
  const osrmCoords = (pts) => pts.map((p) => `${Number(p.lng).toFixed(6)},${Number(p.lat).toFixed(6)}`).join(';');
  // Driving-time matrix. Up to 100 points is one request; bigger routes are
  // fetched in 50×50 blocks (each request ≤ 100 points, as the free server
  // allows), one block at a time to stay polite.
  async function costMatrix(points, onProgress) {
    const n = points.length;
    const fallback = () => ({ dur: points.map((a) => points.map((b) => straightSeconds(a, b))), dist: points.map((a) => points.map((b) => straightMetres(a, b))), source: 'straight' });
    if (n < 2) return fallback();
    const dur = points.map(() => new Array(n).fill(null)), dist = points.map(() => new Array(n).fill(null));
    const BLOCK = n <= OSRM_MAX_POINTS ? n : 50;
    const blocks = []; for (let i = 0; i < n; i += BLOCK) blocks.push([...Array(Math.min(BLOCK, n - i)).keys()].map((k) => i + k));
    const jobs = []; blocks.forEach((src) => blocks.forEach((dst) => jobs.push([src, dst])));
    for (let jIdx = 0; jIdx < jobs.length; jIdx++) {
      const [src, dst] = jobs[jIdx];
      const ids = n <= OSRM_MAX_POINTS ? src : [...new Set(src.concat(dst))];
      const pos = new Map(ids.map((id, k) => [id, k]));
      const q = n <= OSRM_MAX_POINTS ? '' : `&sources=${src.map((i) => pos.get(i)).join(';')}&destinations=${dst.map((i) => pos.get(i)).join(';')}`;
      if (jIdx > 0) await new Promise((r) => setTimeout(r, 1000));
      const j = await fetchJsonWithTimeout(`${OSRM_URL}/table/v1/driving/${osrmCoords(ids.map((i) => points[i]))}?annotations=duration,distance${q}`, 20000);
      if (!j || j.code !== 'Ok' || !Array.isArray(j.durations) || j.durations.length !== src.length || j.durations.some((row) => !Array.isArray(row) || row.length !== dst.length)) return fallback();
      src.forEach((si, a) => dst.forEach((di, b) => {
        const v = j.durations[a][b]; dur[si][di] = v == null ? straightSeconds(points[si], points[di]) : v;
        const m = Array.isArray(j.distances) && j.distances[a] ? j.distances[a][b] : null; dist[si][di] = m == null ? straightMetres(points[si], points[di]) : m;
      }));
      if (onProgress && jobs.length > 1) onProgress(jIdx + 1, jobs.length);
    }
    return { dur, dist, source: 'roads' };
  }
  // Route solver
  // Iterated local search on the real (one-way-aware) driving-time matrix:
  //   1. several nearest-neighbour starts,
  //   2. local search with exact asymmetric 2-opt (segment reversal costed
  //      in both directions), Or-opt (move 1–3 stops, either direction) and
  //      stop swaps,
  //   3. then, for a time budget, "kick" the best route (double-bridge:
  //      cut it in four and rejoin in a new order) and re-run local search,
  //      keeping any improvement.
  // The start (node 0) is fixed. For one-way routes a free "end" node is
  // added so every route is a closed loop internally.
  // These functions are self-contained so they can also run in a Web Worker.
  function rsBuild(C, n, ret) {
    const N = ret ? n + 1 : n + 2, E = ret ? -1 : n + 1, BIG = 1e9;
    const D = new Array(N);
    for (let i = 0; i < N; i++) {
      D[i] = new Float64Array(N);
      for (let j = 0; j < N; j++) {
        if (i === j) D[i][j] = 0;
        else if (E < 0) D[i][j] = C[i][j];
        else if (i === E) D[i][j] = j === 0 ? 0 : BIG;   // end → start only
        else if (j === 0) D[i][j] = BIG;                 // nothing else returns to start
        else if (j === E) D[i][j] = i === 0 ? BIG : 0;   // finish anywhere, for free
        else D[i][j] = C[i][j];
      }
    }
    return { D, N, E };
  }
  function rsCost(D, t) { let c = 0; for (let i = 0; i < t.length; i++) c += D[t[i]][t[(i + 1) % t.length]]; return c; }
  function rsLocal(D, t) {
    const N = t.length; if (N < 4) return t;
    const F = new Float64Array(N), B = new Float64Array(N);
    const prefix = () => { F[0] = 0; B[0] = 0; for (let p = 1; p < N; p++) { F[p] = F[p - 1] + D[t[p - 1]][t[p]]; B[p] = B[p - 1] + D[t[p]][t[p - 1]]; } };
    let improved = true, guard = 0;
    while (improved && guard++ < 400) {
      improved = false; prefix();
      // 2-opt: reverse t[i..k] (positions 1..N-1; node at position 0 stays)
      for (let i = 1; i < N - 1 && !improved; i++) {
        const a = t[i - 1];
        for (let k = i + 1; k < N; k++) {
          const b = t[i], c = t[k], d = t[(k + 1) % N];
          const delta = D[a][c] + D[b][d] - D[a][b] - D[c][d] + (B[k] - B[i]) - (F[k] - F[i]);
          if (delta < -1e-7) {
            for (let x = i, y = k; x < y; x++, y--) { const tmp = t[x]; t[x] = t[y]; t[y] = tmp; }
            improved = true; break;
          }
        }
      }
      if (improved) continue;
      // Or-opt: move a run of L stops to another place, forward or reversed
      for (let L = 1; L <= 3 && !improved; L++) {
        for (let i = 1; i + L - 1 < N && !improved; i++) {
          const e = i + L - 1, p = t[i - 1], f = t[i], l = t[e], q = t[(e + 1) % N];
          const inner = F[e] - F[i], innerRev = B[e] - B[i];
          const gain = D[p][f] + D[l][q] - D[p][q];
          for (let j = 0; j < N; j++) {
            if (j >= i - 1 && j <= e) continue;
            const x = t[j], y = t[(j + 1) % N];
            if (y === f) continue;
            const fwd = D[x][f] + D[l][y] - D[x][y];
            const rev = D[x][l] + D[f][y] - D[x][y] + (innerRev - inner);
            const best = Math.min(fwd, rev);
            if (best - gain < -1e-7) {
              const seg = t.splice(i, L); if (rev < fwd) seg.reverse();
              const at = j > e ? j - L : j;
              t.splice(at + 1, 0, ...seg);
              improved = true; break;
            }
          }
        }
      }
      if (improved) continue;
      // Swap two stops
      for (let i = 1; i < N - 1 && !improved; i++) {
        for (let k = i + 2; k < N; k++) {
          const a = t[i - 1], b = t[i], c = t[i + 1], x = t[k - 1], y = t[k], z = t[(k + 1) % N];
          const before = D[a][b] + D[b][c] + D[x][y] + D[y][z];
          const after = D[a][y] + D[y][c] + D[x][b] + D[b][z];
          if (after - before < -1e-7) { t[i] = y; t[k] = b; improved = true; break; }
        }
      }
    }
    return t;
  }
  function rsRandom(seed) {
    return () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
  }
  function rsNearest(D, N, rand, pickFrom, E) {
    const used = new Uint8Array(N); used[0] = 1; const t = [0];
    for (let k = 1; k < N; k++) {
      const last = t[t.length - 1]; const cand = [];
      for (let j = 1; j < N; j++) if (!used[j] && (j !== E || k === N - 1)) cand.push(j);
      cand.sort((p, q) => D[last][p] - D[last][q]);
      const pick = cand[Math.floor(rand() * Math.min(pickFrom, cand.length))];
      t.push(pick); used[pick] = 1;
    }
    return t;
  }
  function rsKick(t, rand) {
    // double-bridge on positions 1..N-1 (keeps node 0 first)
    const N = t.length; if (N < 8) return t.slice();
    const cuts = []; while (cuts.length < 3) { const c = 1 + Math.floor(rand() * (N - 2)) + 1; if (!cuts.includes(c)) cuts.push(c); }
    cuts.sort((a, b) => a - b);
    const [p, q, r] = cuts;
    return t.slice(0, p).concat(t.slice(q, r), t.slice(p, q), t.slice(r));
  }
  // Returns the visiting order as indices into the n stops (matrix nodes 1..n).
  function rsSolve(C, n, ret, budgetMs) {
    if (n <= 1) return n ? [0] : [];
    const { D, N, E } = rsBuild(C, n, ret);
    const rand = rsRandom(n * 7919 + 17);
    const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const t0 = now();
    let best = null, bestCost = Infinity;
    const starts = n > 150 ? 3 : 6;
    for (let s = 0; s < starts; s++) {
      const t = rsLocal(D, rsNearest(D, N, rand, s === 0 ? 1 : 3, E));
      const c = rsCost(D, t);
      if (c < bestCost) { best = t; bestCost = c; }
    }
    let cur = best.slice(), curCost = bestCost, iters = 0;
    const budget = budgetMs != null ? budgetMs : (n <= 25 ? 500 : n <= 80 ? 1500 : 2500);
    while (now() - t0 < budget && N >= 8) {
      const cand = rsLocal(D, rsKick(cur, rand));
      const c = rsCost(D, cand); iters++;
      if (c < curCost - 1e-7) { cur = cand; curCost = c; if (c < bestCost - 1e-7) { best = cand.slice(); bestCost = c; } }
      else if (iters % 60 === 0) { cur = best.slice(); curCost = bestCost; }
    }
    // rotate so node 0 is first, drop the virtual end node
    const at = best.indexOf(0);
    const loop = best.slice(at).concat(best.slice(0, at));
    return loop.filter((v) => v !== 0 && v <= n).map((v) => v - 1);
  }

  // Runs rsSolve in a background Web Worker so the screen stays responsive
  // while the search runs; falls back to the page if workers aren't available.
  const RS_FUNCS = [rsBuild, rsCost, rsLocal, rsRandom, rsNearest, rsKick, rsSolve];
  let rsWorkerUrl = null;
  function solveOrder(C, n, ret, budgetMs) {
    if (typeof Worker === 'undefined' || typeof Blob === 'undefined' || n < 8) return Promise.resolve(rsSolve(C, n, ret, budgetMs));
    return new Promise((resolve) => {
      let done = false, w;
      const finish = (order) => { if (done) return; done = true; try { w && w.terminate(); } catch (e) {} resolve(order); };
      try {
        if (!rsWorkerUrl) {
          const src = RS_FUNCS.map((f) => f.toString()).join('\n') + '\nself.onmessage = (e) => { const d = e.data; self.postMessage(rsSolve(d.C, d.n, d.ret, d.budget)); };';
          rsWorkerUrl = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
        }
        w = new Worker(rsWorkerUrl);
        w.onmessage = (e) => finish(e.data);
        w.onerror = () => finish(rsSolve(C, n, ret, budgetMs));
        w.postMessage({ C, n, ret, budget: budgetMs });
        setTimeout(() => finish(rsSolve(C, n, ret, 300)), (budgetMs || 2500) + 8000);
      } catch (e) { finish(rsSolve(C, n, ret, budgetMs)); }
    });
  }
  // Orders stops honouring "First / Auto / Last" and arrival time windows.
  // First stops are solved from the start, Auto stops from where the First
  // stops finish, Last stops after that. Stops with a time window are then
  // nudged earlier/later if that reduces lateness and waiting.
  const PLACEMENT_RANK = { first: 0, auto: 1, last: 2 };
  async function solveSubset(C, anchor, idxs, ret, budgetMs) {
    if (!idxs.length) return [];
    const nodes = [anchor].concat(idxs);
    const sub = nodes.map((x) => nodes.map((y) => C[x][y]));
    return (await solveOrder(sub, idxs.length, ret, budgetMs)).map((k) => idxs[k]);
  }
  function scheduleCost(C, seq, stops, startSec, anchor) {
    let t = startSec, prev = anchor, cost = 0;
    for (const node of seq) {
      const s = stops[node - 1];
      t += C[prev][node];
      const ws = clockSec(s.windowStart), we = clockSec(s.windowEnd);
      if (ws != null && t < ws) { cost += ws - t; t = ws; }
      if (we != null && t > we) cost += (t - we) * 25;
      t += stopServiceSec(s); prev = node;
    }
    return cost + (t - startSec);
  }
  function refineForWindows(C, seq, stops, anchor) {
    const now = new Date(); const startSec = now.getHours() * 3600 + now.getMinutes() * 60;
    const rank = (node) => PLACEMENT_RANK[stops[node - 1].placement] ?? 1;
    const ordered = (cand) => cand.every((n, i) => i === 0 || rank(cand[i - 1]) <= rank(n));
    let best = scheduleCost(C, seq, stops, startSec, anchor), improved = true, guard = 0;
    while (improved && guard++ < 25) {
      improved = false;
      for (let i = 0; i < seq.length && !improved; i++) {
        const node = seq[i]; const st = stops[node - 1];
        if (!st.windowStart && !st.windowEnd) continue;
        for (let j = 0; j < seq.length; j++) {
          if (j === i) continue;
          const cand = seq.slice(); cand.splice(i, 1); cand.splice(j, 0, node);
          if (!ordered(cand)) continue;
          const c = scheduleCost(C, cand, stops, startSec, anchor);
          if (c < best - 1) { best = c; seq = cand; improved = true; break; }
        }
      }
    }
    return seq;
  }
  // Where the route finishes: a chosen end address, back at the start, or
  // nowhere in particular (the last stop).
  function routeFinishPoint(route) {
    if (route.end && Number.isFinite(route.end.lat)) return route.end;
    if (route.returnToStart && route.start && Number.isFinite(route.start.lat)) return route.start;
    return null;
  }
  // Stops at the same building or spot (units, shops, a parcel locker) are
  // planned as one place, so they always come one after another, then put
  // in unit/number order. Fewer places also means a better, faster search.
  const SAME_PLACE_M = 15;
  function unitSortKey(s) {
    const t = String(s.address || '');
    const u = splitUnit(t).unit; const n = parseInt(String(u || '').replace(/\D+/g, ''), 10);
    return [Number.isFinite(n) ? n : 0, t.toLowerCase()];
  }
  async function planStopOrder(start, stops, ret, onProgress, end) {
    const groupsOf = [];
    stops.forEach((s, i) => {
      const g = groupsOf.find((grp) => {
        const a = stops[grp[0]];
        return (a.placement || 'auto') === (s.placement || 'auto') && !a.windowStart && !a.windowEnd && !s.windowStart && !s.windowEnd
          && Number.isFinite(a.lat) && Number.isFinite(s.lat) && kmBetween(a, s) * 1000 <= SAME_PLACE_M;
      });
      if (g) g.push(i); else groupsOf.push([i]);
    });
    if (groupsOf.length === stops.length || groupsOf.length < 2) return planStopOrderRaw(start, stops, ret, onProgress, end);
    const reps = groupsOf.map((g) => {
      const lat = g.reduce((t, i) => t + stops[i].lat, 0) / g.length, lng = g.reduce((t, i) => t + stops[i].lng, 0) / g.length;
      return Object.assign({}, stops[g[0]], { lat, lng });
    });
    const plan = await planStopOrderRaw(start, reps, ret, onProgress, end);
    const cmp = (a, b) => { const x = unitSortKey(stops[a]), y = unitSortKey(stops[b]); return x[0] - y[0] || (x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0); };
    return { order: plan.order.flatMap((gi) => groupsOf[gi].slice().sort(cmp)), source: plan.source, places: groupsOf.length };
  }
  async function planStopOrderRaw(start, stops, ret, onProgress, end) {
    const M0 = await costMatrix([start].concat(stops, end ? [end] : []), onProgress);
    let M = M0;
    if (end) {
      // Finish at a chosen address: treat "last stop -> end address" as the
      // closing leg of a round trip, so the whole route is optimised for it.
      const n1 = stops.length + 1, E = n1;
      const dur = [];
      for (let i = 0; i < n1; i++) { const row = new Array(n1); for (let j = 0; j < n1; j++) row[j] = j === 0 && i !== 0 ? M0.dur[i][E] : M0.dur[i][j]; dur.push(row); }
      M = { dur, source: M0.source }; ret = true;
    }
    const groups = { first: [], auto: [], last: [] };
    stops.forEach((s, i) => groups[PLACEMENT_RANK[s.placement] === 0 ? 'first' : PLACEMENT_RANK[s.placement] === 2 ? 'last' : 'auto'].push(i + 1));
    const used = ['first', 'auto', 'last'].filter((g) => groups[g].length);
    let anchor = 0, seq = [];
    const totalBudget = stops.length <= 25 ? 800 : stops.length <= 80 ? 2500 : 4000;
    for (const g of used) {
      const budget = Math.max(200, Math.round(totalBudget * groups[g].length / stops.length));
      const part = await solveSubset(M.dur, anchor, groups[g], ret && used.length === 1, budget);
      seq = seq.concat(part); if (part.length) anchor = part[part.length - 1];
    }
    if (stops.some((s) => s.windowStart || s.windowEnd)) seq = refineForWindows(M.dur, seq, stops, 0);
    return { order: seq.map((v) => v - 1), source: M.source };
  }
  // Real road line + leg times for an ordered list of points (OSRM /route).
  async function roadRoute(points) {
    if (points.length < 2) return null;
    const legs = [], geometry = [];
    for (let i = 0; i < points.length - 1; i += OSRM_MAX_POINTS - 1) {
      const chunk = points.slice(i, i + OSRM_MAX_POINTS);
      if (chunk.length < 2) break;
      const j = await fetchJsonWithTimeout(`${OSRM_URL}/route/v1/driving/${osrmCoords(chunk)}?overview=full&geometries=polyline&steps=false`, 20000);
      if (!j || j.code !== 'Ok' || !j.routes || !j.routes[0] || !Array.isArray(j.routes[0].legs) || j.routes[0].legs.length !== chunk.length - 1) return null;
      j.routes[0].legs.forEach((l) => legs.push({ sec: l.duration, m: l.distance }));
      geometry.push(j.routes[0].geometry);
    }
    return { legs, geometry };
  }
  function decodePolyline(str) {
    const out = []; let i = 0, lat = 0, lng = 0;
    while (i < str.length) {
      let b, shift = 0, result = 0;
      do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      lat += result & 1 ? ~(result >> 1) : result >> 1;
      shift = 0; result = 0;
      do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      lng += result & 1 ? ~(result >> 1) : result >> 1;
      out.push([lat / 1e5, lng / 1e5]);
    }
    return out;
  }
  // Recomputes leg times, distance, drive time and the road line for the
  // stops still to do, starting from `anchor` (start point, last finished
  // stop or the driver's current location). Finished stops keep their legs.
  async function routeMetrics(route, anchor) {
    const stops = route.stops.map((s) => Object.assign({}, s));
    const pendingIdx = stops.map((s, i) => (s.status === 'pending' ? i : -1)).filter((i) => i >= 0);
    const pts = [anchor].concat(pendingIdx.map((i) => stops[i]));
    const endPt = routeFinishPoint(route);
    if (endPt && pendingIdx.length) pts.push(endPt);
    const road = anchor ? await roadRoute(pts) : null;
    pendingIdx.forEach((si, k) => {
      const leg = road ? road.legs[k] : null;
      const prev = pts[k];
      stops[si].legSec = Math.round(leg ? leg.sec : prev ? straightSeconds(prev, stops[si]) : 0);
      stops[si].legM = Math.round(leg ? leg.m : prev ? straightMetres(prev, stops[si]) : 0);
    });
    const backLeg = endPt && pendingIdx.length
      ? (road ? road.legs[pendingIdx.length] : { sec: straightSeconds(pts[pts.length - 2], endPt), m: straightMetres(pts[pts.length - 2], endPt) })
      : null;
    const totalM = stops.reduce((m, s) => m + (Number(s.legM) || 0), 0) + (backLeg ? backLeg.m : 0);
    const totalSec = stops.reduce((t, s) => t + (Number(s.legSec) || 0), 0) + (backLeg ? backLeg.sec : 0);
    return {
      stops, returnLegSec: backLeg ? Math.round(backLeg.sec) : 0,
      distanceKm: Math.round(totalM / 100) / 10, driveMin: Math.round(totalSec / 60),
      geometry: road ? road.geometry : [], metricsSource: road ? 'roads' : 'straight',
    };
  }
  function fmtDuration(min) {
    min = Math.max(0, Math.round(min));
    if (min < 60) return min + ' min';
    return Math.floor(min / 60) + ' h' + (min % 60 ? ' ' + (min % 60) + ' min' : '');
  }
  // Arrival time for each pending stop, counted from now.
  function routeEtas(route) {
    const etas = {}, late = {}; let t = Date.now();
    // Routes planned before arrival times existed have no leg times.
    if (!(route.stops || []).some((s) => s.status === 'pending' && s.legSec != null)) return { etas, late, finish: new Date(t), any: false };
    const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
    (route.stops || []).forEach((s) => {
      if (s.status !== 'pending') return;
      t += (Number(s.legSec) || 0) * 1000;
      const ws = clockSec(s.windowStart), we = clockSec(s.windowEnd);
      if (ws != null && t < midnight.getTime() + ws * 1000) t = midnight.getTime() + ws * 1000;
      etas[s.id] = new Date(t);
      if (we != null && t > midnight.getTime() + we * 1000) late[s.id] = true;
      t += stopServiceSec(s) * 1000;
    });
    const finish = new Date(t + (routeFinishPoint(route) ? (Number(route.returnLegSec) || 0) * 1000 : 0));
    return { etas, late, finish, any: Object.keys(etas).length > 0 };
  }
  const fmtClock = (d) => d.toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' });
  function routeAnchor(route) {
    const done = (route.stops || []).filter((s) => s.status !== 'pending' && s.doneAt);
    if (!done.length) return route.start;
    return done.reduce((a, b) => (String(b.doneAt) > String(a.doneAt) ? b : a));
  }

  // Free address lookup on OpenStreetMap (Nominatim), done from the phone at
  // most once per second as their usage policy asks. Answers are sent back to
  // the Worker and saved, so each address is only ever looked up once.
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let lastOsmCall = 0;
  // The driver's working area (route start or today's stops). Lookups are
  // kept within AREA_KM of it so a suburb name that exists in several states
  // (e.g. Kingswood NSW / SA / QLD) lands in the right one.
  const AREA_KM = 80;
  let geoArea = null;
  const nearArea = (p) => !geoArea || !p || !Number.isFinite(Number(p.lat)) || kmBetween(geoArea, { lat: Number(p.lat), lng: Number(p.lng) }) <= AREA_KM;
  function areaFromRoute(route) {
    if (route && route.start && Number.isFinite(route.start.lat)) return { lat: route.start.lat, lng: route.start.lng };
    const pts = ((route && route.stops) || []).filter((x) => Number.isFinite(x.lat));
    if (!pts.length) return null;
    const mid = (arr) => arr.slice().sort((a, b) => a - b)[Math.floor(arr.length / 2)];
    return { lat: mid(pts.map((x) => x.lat)), lng: mid(pts.map((x) => x.lng)) };
  }
  async function osmSearch(params) {
    if (geoArea) {
      params = Object.assign({ viewbox: `${(geoArea.lng - 0.75).toFixed(4)},${(geoArea.lat + 0.65).toFixed(4)},${(geoArea.lng + 0.75).toFixed(4)},${(geoArea.lat - 0.65).toFixed(4)}`, bounded: '1' }, params);
    }
    const wait = lastOsmCall + 1100 - Date.now();
    if (wait > 0) await sleep(wait);
    lastOsmCall = Date.now();
    const qs = new URLSearchParams(Object.assign({ format: 'jsonv2', countrycodes: 'au', limit: '1', addressdetails: '0', 'accept-language': 'en' }, params));
    const res = await fetch('https://nominatim.openstreetmap.org/search?' + qs.toString(), { headers: { Accept: 'application/json' } });
    if (res.status === 429) throw new Error('The free address service is busy. Wait a minute and try again.');
    if (!res.ok) throw new Error('The free address service did not respond. Try again shortly.');
    const list = await res.json();
    return Array.isArray(list) ? list.find((h) => nearArea({ lat: h.lat, lng: h.lon })) || null : null;
  }
  // Run sheets write units many ways ("Unit 428, 50A Jacqui Ave",
  // "206/20C Hasluck St", "4B Hasluck St, Unit 706"). Map search finds the
  // building, so the unit is taken out for the lookup (the driver still sees
  // the full original address).
  const UNIT_WORDS = 'unit|u|apt|apartment|flat|suite|ste|shop|villa|townhouse|th|level|lvl|lot';
  function splitUnit(text) {
    let unit = '';
    let s = ' ' + String(text || '').replace(/\s+/g, ' ') + ' ';
    s = s.replace(new RegExp(`[\\s,](?:${UNIT_WORDS})\\.?\\s*#?\\s*([a-z]?\\d+[a-z]?)\\s*(?:[,/]|(?=\\s))`, 'ig'), (m, n) => { if (!unit) unit = n; return ', '; });
    s = s.trim().replace(/^,\s*/, '').replace(/^([a-z]?\d+[a-z]?)\s*\/\s*(?=\d)/i, (m, n) => { if (!unit) unit = n; return ''; });
    s = s.replace(/\s*,\s*/g, ', ').replace(/(,\s*)+/g, ', ').replace(/^[,\s]+|[,\s]+$/g, '').replace(/\s+/g, ' ');
    return { rest: s, unit };
  }
  function splitHouse(street) {
    const m = String(street || '').match(/^(\d+)([a-z])?(?:\s*-\s*\d+[a-z]?)?\s+(.+)$/i);
    return m ? { num: m[1], letter: m[2] || '', name: m[3] } : { num: '', letter: '', name: String(street || '') };
  }
  function osmResult(hit, address, forceApprox) {
    const type = String(hit.addresstype || hit.type || '');
    const exact = !forceApprox && (['house', 'building', 'residential', 'apartments', 'commercial', 'retail', 'industrial', 'office', 'shop', 'amenity'].includes(type) || /^\d/.test(String(hit.name || '')));
    return { lat: Number(hit.lat), lng: Number(hit.lon), formatted: String(hit.display_name || address).replace(/, Australia$/, ''), precision: type, partial: !exact };
  }
  // The free map often has a street but not every house number on it.
  // Estimate where a number sits from the numbered houses OpenStreetMap does
  // know on that street (Overpass, free): between the nearest lower and higher
  // numbers, or next to the nearest one.
  const ST_TYPES = { road: 'rd', street: 'st', avenue: 'ave?', drive: 'dr', crescent: 'cres', place: 'pl', court: 'ct', parade: 'pde', highway: 'hwy', lane: 'la?ne?', close: 'cl', circuit: 'cct', boulevard: 'bv?d', terrace: 'tce', way: 'wy', grove: 'gr', square: 'sq', esplanade: 'esp', parkway: 'pwy', rise: 'ri', mews: 'mw' };
  function streetPattern(name) {
    const words = String(name || '').trim().replace(/[.,]/g, '').split(/\s+/).filter(Boolean);
    if (!words.length) return '';
    const last = words[words.length - 1].toLowerCase();
    let type = null;
    for (const [full, ab] of Object.entries(ST_TYPES)) if (last === full || new RegExp('^' + ab + '$').test(last)) type = `(${full}|${ab})`;
    const base = (type ? words.slice(0, -1) : words).map((w) => w.replace(/[^A-Za-z0-9'-]/g, '').replace(/'/g, ".?")).join(' +');
    return '^' + base + (type ? ' +' + type : '') + '$';
  }
  const houseEstCache = new Map(); let lastOverpass = 0;
  async function estimateHouse(street, num, near) {
    const n = parseInt(num, 10); const pat = streetPattern(street);
    if (!n || !pat || !near) return null;
    const key = pat + '@' + near.lat.toFixed(2) + ',' + near.lng.toFixed(2);
    let pts = houseEstCache.get(key);
    if (!pts) {
      const wait = lastOverpass + 1100 - Date.now(); if (wait > 0) await sleep(wait); lastOverpass = Date.now();
      const q = `[out:json][timeout:20];nwr["addr:street"~"${pat}",i]["addr:housenumber"](around:3500,${near.lat.toFixed(5)},${near.lng.toFixed(5)});out center tags;`;
      try {
        const res = await fetch('https://overpass-api.de/api/interpreter', { method: 'POST', body: new URLSearchParams({ data: q }) });
        if (!res.ok) return null;
        const data = await res.json();
        pts = (data.elements || []).map((e) => ({ n: parseInt(String((e.tags || {})['addr:housenumber']).replace(/^.*?(\d+)[^\d]*$/, '$1'), 10), lat: e.lat != null ? e.lat : e.center && e.center.lat, lng: e.lon != null ? e.lon : e.center && e.center.lon }))
          .filter((p) => p.n > 0 && Number.isFinite(p.lat) && Number.isFinite(p.lng));
        houseEstCache.set(key, pts);
      } catch (e) { return null; }
    }
    if (!pts.length) return null;
    const exact = pts.find((p) => p.n === n);
    if (exact) return { lat: exact.lat, lng: exact.lng, how: 'house', note: '' };
    const pick = (list) => {
      const lo = list.filter((p) => p.n < n).sort((a, b) => b.n - a.n)[0];
      const hi = list.filter((p) => p.n > n).sort((a, b) => a.n - b.n)[0];
      return { lo, hi };
    };
    let { lo, hi } = pick(pts.filter((p) => p.n % 2 === n % 2)); // same side of the road first
    if (!lo && !hi) ({ lo, hi } = pick(pts));
    if (lo && hi && kmBetween(lo, hi) < 3) {
      const f = (n - lo.n) / (hi.n - lo.n);
      return { lat: lo.lat + (hi.lat - lo.lat) * f, lng: lo.lng + (hi.lng - lo.lng) * f, how: 'between', note: `between No. ${lo.n} and ${hi.n}` };
    }
    const one = lo && hi ? (n - lo.n <= hi.n - n ? lo : hi) : lo || hi;
    return { lat: one.lat, lng: one.lng, how: 'near', note: `next to No. ${one.n}` };
  }
  let lastPhotonCall = 0;
  // Requests are spaced (shared queue, so parallel callers still take turns)
  // and answers are reused for the same text.
  let photonTurn = Promise.resolve();
  const photonCache = new Map();
  function photonSlot() {
    const t = photonTurn.then(async () => { const wait = lastPhotonCall + 300 - Date.now(); if (wait > 0) await sleep(wait); lastPhotonCall = Date.now(); });
    photonTurn = t.catch(() => {});
    return t;
  }
  async function photonSearch(q, area) {
    area = area || {};
    try {
      const params = { q, limit: '8', lang: 'en', bbox: '112.9,-43.7,153.7,-10.6' };
      if (geoArea) Object.assign(params, { lat: geoArea.lat.toFixed(5), lon: geoArea.lng.toFixed(5), location_bias_scale: '0.5' });
      const key = new URLSearchParams(params).toString();
      let data = photonCache.get(key);
      if (!data) {
        await photonSlot();
        const res = await fetch('https://photon.komoot.io/api/?' + key);
        if (!res.ok) return [];
        data = await res.json();
        if (photonCache.size > 400) photonCache.clear();
        photonCache.set(key, data);
      }
      const sub = String(area.suburb || '').toLowerCase(), pc = String(area.postcode || '');
      return (data.features || []).filter((f) => {
        const p = f.properties || {};
        if (p.countrycode && p.countrycode !== 'AU') return false;
        if (!nearArea({ lat: f.geometry.coordinates[1], lng: f.geometry.coordinates[0] })) return false;
        if (!sub && !pc) return true;
        const places = [p.locality, p.district, p.city, p.name, p.county].filter(Boolean).map((x) => String(x).toLowerCase());
        return (pc && String(p.postcode || '') === pc) || (sub && places.some((x) => x === sub || x.includes(sub)));
      });
    } catch (e) { return []; }
  }
  // Tries, in order: the address as given (unit removed), without a letter on
  // the house number (50A → 50), a second free search (Photon), and finally
  // the street itself - returned as an approximate pin rather than "not found".
  // NSW Government address list (free, official, every NSW address)
  // NSW Spatial Services "Address Location" service: exact house points,
  // accepts Rd/St short forms and fixes a wrong suburb from the postcode.
  const NSW_ADDRESS_URL = 'https://maps.six.nsw.gov.au/services/public/Address_Location';
  const STREET_TYPE_WORDS = new Set(['road', 'rd', 'street', 'st', 'avenue', 'ave', 'av', 'drive', 'dr', 'drv', 'crescent', 'cres', 'cr', 'place', 'pl', 'court', 'ct', 'parade', 'pde', 'highway', 'hwy', 'lane', 'ln', 'la', 'close', 'cl', 'circuit', 'cct', 'cir', 'boulevard', 'blvd', 'bvd', 'terrace', 'tce', 'way', 'wy', 'grove', 'gr', 'gv', 'square', 'sq', 'esplanade', 'esp', 'parkway', 'pwy', 'rise', 'mews', 'circle', 'crt', 'glade', 'gld', 'green', 'grn', 'loop', 'row', 'walk', 'wk', 'chase', 'ch', 'link', 'promenade', 'prom', 'track', 'trk', 'view', 'vw', 'vista', 'ridge', 'rdg', 'heights', 'hts', 'approach', 'app', 'access', 'gardens', 'gdns', 'retreat', 'outlook', 'pass', 'path', 'pathway', 'quay', 'reserve', 'entrance', 'concourse', 'cove', 'end', 'firetrail', 'gate', 'hill', 'mall', 'mead', 'nook', 'arcade', 'avenue', 'bend', 'brace', 'brae', 'break', 'broadway', 'causeway', 'centre', 'corso', 'crossing', 'dale', 'elbow', 'expressway', 'freeway', 'front', 'gap', 'glen', 'grange', 'haven', 'junction', 'key', 'knoll', 'lookout', 'meander', 'motorway', 'parklands', 'plaza', 'point', 'pocket', 'port', 'rest', 'ramble', 'run', 'serviceway', 'spur', 'strand', 'subway', 'tarn', 'turn', 'valley', 'vale', 'waters', 'wharf', 'wynd', 'yard']);
  function isStreetType(w) { return STREET_TYPE_WORDS.has(String(w || '').toLowerCase().replace(/\./g, '')); }
  function inNswArea(state, near) {
    if (state && String(state).toUpperCase() !== 'NSW' && !/new south wales/i.test(state)) return false;
    const p = near || geoArea;
    if (p && (p.lng < 140.9 || p.lng > 153.7 || p.lat > -28.1 || p.lat < -37.6)) return false;
    return true;
  }
  const nswCache = new Map();
  let nswDownUntil = 0; // set when the NSW service can't be reached
  const titleCase = (t) => String(t || '').toLowerCase().replace(/(^|[\s'-])([a-z])/g, (m, a, b) => a + b.toUpperCase());
  async function nswLookup(num, letter, streetName, suburb, postcode) {
    const words = String(streetName || '').replace(/[.,]/g, ' ').trim().split(/\s+/).filter(Boolean);
    if (!num || !words.length || !(suburb || postcode)) return null;
    let type = '';
    if (words.length > 1 && isStreetType(words[words.length - 1])) type = words.pop();
    const params = { houseNumber: String(num) + String(letter || ''), roadName: words.join(' ').toUpperCase(), roadType: type.toUpperCase(),
      suburb: String(suburb || '').toUpperCase().trim(), postCode: String(postcode || '').trim(), projection: 'EPSG:4326' };
    const key = new URLSearchParams(params).toString();
    if (nswCache.has(key)) return nswCache.get(key);
    let out = null;
    try {
      const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 8000);
      const res = await fetch(NSW_ADDRESS_URL + '?' + key, { signal: ctl.signal });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        const r = data && data.addressResult;
        // The list can return several buildings on the street (e.g. "2-10"
        // and "5"): take the one whose number really matches - a range only
        // counts when the number is inside it and on the same side of the road.
        const want = parseInt(num, 10), wantStr = (String(num) + String(letter || '')).toUpperCase();
        const fit = (x) => {
          const f = Number(x.houseNumberFirst) || 0, t = Number(x.houseNumberSecond) || 0;
          if (String(x.houseNumberString || '').replace(/\s/g, '').toUpperCase() === wantStr) return 4;
          if (f === want && !t) return letter ? 2 : 3;
          if (t && want >= f && want <= t && (want - f) % 2 === 0) return 2;
          return 0;
        };
        const list = ((r && r.addresses) || []).filter((x) => x && x.addressPoint && Number.isFinite(Number(x.addressPoint.centreY)));
        let a = null, best = 0;
        list.forEach((x) => { const sc = fit(x); if (sc > best) { best = sc; a = x; } });
        let forcedClosest = false;
        if (!a && list.length) {
          // Nothing matches exactly: nearest number on the same side of the road.
          const dist = (x) => Math.abs((Number(x.houseNumberFirst) || 0) - want) + (((Number(x.houseNumberFirst) || 0) - want) % 2 ? 1000 : 0);
          a = list.slice().sort((x, y) => dist(x) - dist(y))[0]; forcedClosest = true;
        }
        if (a) {
          const how = (r.searchMethod && r.searchMethod.methodDescriptions) || [];
          const closest = forcedClosest || (best < 2 && how.some((m) => /closest/i.test(m)));
          out = {
            lat: Number(a.addressPoint.centreY), lng: Number(a.addressPoint.centreX),
            formatted: `${a.houseNumberString} ${titleCase(a.roadName)} ${titleCase(a.roadType)}, ${titleCase(a.suburbName)} NSW ${a.postCode}`.replace(/\s+/g, ' '),
            precision: closest ? 'estimated' : 'house', partial: closest, source: 'nsw',
            estimate: closest ? `nearest numbered address (${a.houseNumberString})` : '',
            suburb: titleCase(a.suburbName), postcode: String(a.postCode || ''),
          };
        }
      } else { nswDownUntil = Date.now() + 60000; return null; }
    } catch (e) { nswDownUntil = Date.now() + 60000; return null; }
    if (nswCache.size > 500) nswCache.clear();
    nswCache.set(key, out);
    return out;
  }
  async function osmLookup(address, parts, opts) {
    const fromParts = parts && parts.street;
    const { rest, unit } = splitUnit(fromParts ? parts.street : address);
    const area = fromParts ? { suburb: parts.suburb || '', state: parts.state || '', postcode: parts.postcode || '' } : {};
    if (!area.suburb && !area.postcode) {
      // Whole address in one box: pull a trailing "SUBURB NSW 2762" off for checks.
      const m = rest.match(/,\s*([A-Za-z][A-Za-z\s'-]+?)\s+(NSW|VIC|QLD|WA|SA|TAS|ACT|NT)\b\.?\s*(\d{4})?\s*$/i);
      if (m) Object.assign(area, { suburb: m[1].trim(), state: m[2].toUpperCase(), postcode: m[3] || '' });
      else {
        // "144 Old Bathurst Rd Blaxland NSW 2774" / "... Blaxland 2774" (no comma)
        const w = rest.replace(/,/g, ' ').trim().split(/\s+/);
        const pc = /^\d{4}$/.test(w[w.length - 1] || '') ? w.pop() : '';
        const st = /^(NSW|VIC|QLD|WA|SA|TAS|ACT|NT)$/i.test(w[w.length - 1] || '') ? w.pop().toUpperCase() : '';
        const ti = w.findIndex((x, i) => i > 1 && isStreetType(x) && i < w.length - 1);
        if (ti > 0 && (pc || st || w.length - ti - 1 <= 3)) {
          Object.assign(area, { suburb: w.slice(ti + 1).join(' '), state: st, postcode: pc });
          area.splitAt = w.slice(0, ti + 1).join(' ');
        } else if (pc && !st) area.postcode = pc;
      }
    }
    // oneBox: suburb/postcode came from the address text itself, not separate columns.
    const oneBox = !(fromParts && (parts.suburb || parts.postcode));
    const streetPart = area.splitAt || (oneBox && area.suburb ? rest.split(',')[0].trim() : rest);
    delete area.splitAt;
    const tail = [area.suburb, area.state, area.postcode].filter(Boolean).join(' ');
    const h = splitHouse(streetPart);
    const structured = (street) => {
      const p = { street };
      if (area.suburb) p.city = area.suburb;
      if (area.state) p.state = area.state;
      if (area.postcode) p.postalcode = area.postcode;
      return p;
    };
    const canStructure = !!(area.suburb || area.postcode);
    opts = opts || {};
    const nswOk = h.num && inNswArea(area.state);
    let nswApprox = null;
    if (nswOk && canStructure) {
      const n = await nswLookup(h.num, h.letter, h.name, area.suburb, area.postcode);
      if (n && !n.partial) return Object.assign(n, { unit });
      nswApprox = n;
    }
    if (opts && opts.quick) {
      // Fast pass: one Photon search, accept only an exact house-number match.
      const want = h.num ? h.num.toLowerCase() : '';
      if (!want) return null;
      const ph = await photonSearch((oneBox ? rest : tail ? `${streetPart}, ${tail}` : streetPart), area);
      const ex = ph.find((f) => String(f.properties.housenumber || '').toLowerCase().replace(/[^0-9a-z]/g, '').replace(/[a-z]$/, '') === want);
      if (!ex) return null;
      const [lng, lat] = ex.geometry.coordinates;
      return { lat, lng, formatted: addrLabel(ex.properties), precision: 'house', partial: false, unit };
    }
    const freeText = (street) => (oneBox ? rest.replace(streetPart, street) : tail ? `${street}, ${tail}` : street);
    const attempts = [];
    if (canStructure) attempts.push(() => osmSearch(structured(streetPart)));
    attempts.push(() => osmSearch({ q: freeText(streetPart) }));
    if (h.letter) {
      const plain = `${h.num} ${h.name}`;
      attempts.push(() => (canStructure ? osmSearch(structured(plain)) : osmSearch({ q: freeText(plain) })));
    }
    let hit = null;
    for (const attempt of attempts) { hit = await attempt(); if (hit) { const r = osmResult(hit, address); if (!r.partial) return r; break; } }
    let approx = hit ? osmResult(hit, address, true) : null;
    // Second free service - better at fuzzy matches and some new estates.
    const photon = await photonSearch(freeText(streetPart), area);
    const wanted = h.num ? h.num.toLowerCase() : '';
    const exactP = photon.find((f) => wanted && String(f.properties.housenumber || '').toLowerCase().replace(/[^0-9a-z]/g, '').replace(/[a-z]$/, '') === wanted);
    if (exactP) {
      const [lng, lat] = exactP.geometry.coordinates;
      return { lat, lng, formatted: addrLabel(exactP.properties), precision: 'house', partial: false };
    }
    if (nswOk && photon.length) {
      // The free map knows roughly where it is: ask the NSW list again with
      // the suburb/postcode it found (fixes missing or misspelt suburbs).
      const tried = new Set([String(area.suburb || '').toLowerCase() + '|' + String(area.postcode || '')]);
      for (const f of photon.slice(0, 3)) {
        const p = f.properties || {};
        const sub = p.locality || p.district || p.city || '', pc = String(p.postcode || '');
        const k = sub.toLowerCase() + '|' + pc;
        if ((!sub && !pc) || tried.has(k)) continue;
        tried.add(k);
        const n = await nswLookup(h.num, h.letter, h.name, sub, pc);
        if (n && !n.partial) return Object.assign(n, { unit });
        if (n && !nswApprox) nswApprox = n;
      }
    }
    if (nswApprox) return Object.assign(nswApprox, { unit });
    if (!approx && photon.length) {
      const [lng, lat] = photon[0].geometry.coordinates;
      approx = { lat, lng, formatted: addrLabel(photon[0].properties), precision: photon[0].properties.osm_value || 'street', partial: true };
    }
    if (!approx && h.name && h.num) {
      // Street only (new estates often have the street mapped but not the houses).
      const st = canStructure ? await osmSearch(structured(h.name)) : await osmSearch({ q: freeText(h.name) });
      if (st) approx = osmResult(st, address, true);
    }
    if (approx && h.num && h.name) {
      const est = await estimateHouse(h.name, h.num, approx);
      if (est && est.how === 'house') return { lat: est.lat, lng: est.lng, formatted: `${h.num}${h.letter} ${h.name}${tail ? ', ' + tail : ''}`, precision: 'house', partial: false, unit };
      if (est) Object.assign(approx, { lat: est.lat, lng: est.lng, precision: 'estimated', estimate: est.note });
    }
    if (approx) return Object.assign(approx, { unit });
    return { error: 'Address not found' };
  }
  async function geocodeForRoute(addresses, onProgress, partsList) {
    const out = [];
    for (let i = 0; i < addresses.length; i += 50) {
      const chunk = addresses.slice(i, i + 50);
      const res = await fetch('/api/route/geocode', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ addresses: chunk }) });
      let body = {}; try { body = await res.json(); } catch (e) {}
      if (!res.ok) throw new Error(body.error || 'Address lookup failed.');
      out.push(...body.results);
    }
    // A remembered location far from today's area was probably the wrong
    // suburb (another state) - look it up again near the driver.
    const replace = new Set();
    out.forEach((r, i) => {
      if (!r || r.error) return;
      // Far away (probably the wrong state), or saved earlier only roughly
      // (street level) before the NSW address list was used: look again.
      const rough = r.partial && r.source !== 'nsw' && !['manual', 'confirmed'].includes(r.precision) && !r.retried;
      if (!nearArea(r) || rough) { replace.add(i); out[i] = { error: 'far', lookupInBrowser: true, access: r.access, previous: rough ? r : null }; }
    });
    const misses = out.map((r, i) => (r && r.lookupInBrowser ? i : -1)).filter((i) => i >= 0);
    const saved = [];
    let done = addresses.length - misses.length;
    if (onProgress) onProgress(done, addresses.length, misses.length);
    // Quick pass first: several fast Photon searches at once. Only the
    // addresses it can't place exactly go through the slower careful lookup.
    const slow = [];
    for (let m = 0; m < misses.length; m += 5) {
      const group = misses.slice(m, m + 5);
      const found = await Promise.all(group.map((i) => osmLookup(addresses[i], partsList ? partsList[i] : null, { quick: true }).catch(() => null)));
      group.forEach((i, k) => {
        const r = found[k];
        if (r && nearArea(r)) {
          if (out[i] && out[i].access) r.access = out[i].access;
          out[i] = r; saved.push(Object.assign({ address: addresses[i], replace: replace.has(i), auto: true }, r)); done++;
        } else slow.push(i);
      });
      if (onProgress) onProgress(done, addresses.length, misses.length - m - group.length + slow.length);
    }
    for (let m = 0; m < slow.length; m++) {
      const i = slow[m];
      const savedAccess = out[i] && out[i].access;
      const prev = out[i] && out[i].previous;
      try {
        out[i] = await osmLookup(addresses[i], partsList ? partsList[i] : null); if (savedAccess) out[i].access = savedAccess;
        // A second try that is no better keeps the earlier answer (and isn't tried again).
        if (prev && (out[i].error || out[i].partial)) out[i] = Object.assign({}, prev, { retried: true });
      }
      catch (e) {
        // Stop asking a busy service; leave the rest for the driver to retry.
        for (let k = m; k < slow.length; k++) out[slow[k]] = { error: e.message };
        break;
      }
      if (!out[i].error) saved.push(Object.assign({ address: addresses[i], replace: replace.has(i), auto: true, retried: !!out[i].partial || !!out[i].retried }, out[i]));
      done++;
      if (onProgress) onProgress(done, addresses.length, slow.length - m - 1);
    }
    if (saved.length) {
      fetch('/api/route/geocache', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: saved }) }).catch(() => {});
    }
    return out;
  }

  // Map
  async function loadLeaflet() {
    if (!document.querySelector('link[data-leaflet]')) {
      const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = 'vendor/leaflet.css'; l.dataset.leaflet = '1'; document.head.appendChild(l);
    }
    await loadScriptOnce('vendor/leaflet.js');
    return window.L;
  }
  let routeMap = null;
  async function initRouteMap() {
    const el = document.getElementById('routeMap');
    if (routeMap) { try { routeMap.remove(); } catch (e) {} routeMap = null; }
    if (!el) return;
    const route = (state.routes || []).find((r) => r.id === el.dataset.routeId);
    if (!route) return;
    const pts = [];
    if (route.start && Number.isFinite(route.start.lat)) pts.push([route.start.lng, route.start.lat]);
    (route.stops || []).forEach((s) => { if (Number.isFinite(s.lat)) pts.push([s.lng, s.lat]); });
    if (route.end && Number.isFinite(route.end.lat)) pts.push([route.end.lng, route.end.lat]);
    const lines = routeLineGeo(route);
    const straight = !lines.length && pts.length > 1 ? (route.returnToStart && route.start && Number.isFinite(route.start.lat) ? [...pts, [route.start.lng, route.start.lat]] : pts) : null;
    const drawLine = (m) => {
      const night = mapNight();
      const data = { type: 'FeatureCollection', features: (lines.length ? lines : straight ? [straight] : []).map((c) => ({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: c } })) };
      if (!data.features.length) return;
      if (m.getSource('bb-route')) { m.getSource('bb-route').setData(data); return; }
      m.addSource('bb-route', { type: 'geojson', data });
      m.addLayer({ id: 'bb-route-casing', type: 'line', source: 'bb-route', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': night ? '#0b1224' : '#ffffff', 'line-width': 8, 'line-opacity': 0.9 } });
      m.addLayer({ id: 'bb-route-line', type: 'line', source: 'bb-route', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#df5d1c', 'line-width': 4.5, ...(straight ? { 'line-dasharray': [2, 2] } : {}) } });
    };
    const map = await makeMap(el, { center: pts[0] || [WAREHOUSE.lng, WAREHOUSE.lat], zoom: pts.length ? 13 : 11, pitch: 45, onStyle: drawLine });
    if (!map || !document.body.contains(el)) { if (map) map.remove(); return; }
    routeMap = map;
    const ml = window.maplibregl;
    const pop = (html) => new ml.Popup({ offset: 16, maxWidth: '260px' }).setHTML(html);
    if (route.start && Number.isFinite(route.start.lat)) new ml.Marker({ element: pinEl('route-pin-start', 'S') }).setLngLat([route.start.lng, route.start.lat]).setPopup(pop('Start: ' + esc(route.start.label || ''))).addTo(map);
    const next = (route.stops || []).find((s) => s.status === 'pending');
    (route.stops || []).forEach((s, i) => {
      if (!Number.isFinite(s.lat)) return;
      const cls = s.status === 'delivered' ? 'is-done' : s.status === 'failed' ? 'is-failed' : (next && s.id === next.id ? 'is-next' : '');
      const colour = s.status === 'pending' && !(next && s.id === next.id) ? stopColour(s) : '';
      new ml.Marker({ element: pinEl(cls, `<span${colour ? ` style="background:${colour};border-color:${colour};color:#fff;"` : ''}>${i + 1}</span>`) }).setLngLat([s.lng, s.lat])
        .setPopup(pop(`<div class="live-pop"><strong>${i + 1}. ${esc(s.address)}</strong>${s.name ? `<div class="cell-sub">${esc(s.name)}</div>` : ''}<div class="live-pop-actions"><a class="btn btn-sm btn-primary" href="https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lng}&travelmode=driving" target="_blank" rel="noopener">Get directions</a></div></div>`)).addTo(map);
    });
    if (route.end && Number.isFinite(route.end.lat)) new ml.Marker({ element: pinEl('route-pin-start route-pin-end', 'E') }).setLngLat([route.end.lng, route.end.lat]).setPopup(pop('Finish: ' + esc(route.end.label || ''))).addTo(map);
    if (pts.length > 1) { const b = new ml.LngLatBounds(); pts.forEach((p) => b.extend(p)); map.fitBounds(b, { padding: 40, maxZoom: 15, duration: 0 }); }
    else if (pts.length) map.jumpTo({ center: pts[0], zoom: 15 });
    // Summary box (stops left, total km), like the reference route map.
    const left = (route.stops || []).filter((s) => s.status === 'pending').length;
    const legend = document.createElement('div'); legend.className = 'route-legend bbmap-legend';
    legend.innerHTML = `<strong>${left}</strong> of ${(route.stops || []).length} stops left<br><strong>${route.distanceKm || 0}</strong> km total`;
    el.appendChild(legend);
  }
  function navLinks(s) {
    const g = `https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lng}&travelmode=driving`;
    const a = `https://maps.apple.com/?daddr=${s.lat},${s.lng}&dirflg=d`;
    return `<a class="btn btn-sm" href="${g}" target="_blank" rel="noopener">Google Maps</a><a class="btn btn-sm" href="${a}" target="_blank" rel="noopener">Apple Maps</a>`;
  }

  // Views
  // Spoke-style colours: pickups purple, multi-package stops teal, or the
  // colour the driver picked.
  function stopColour(s) {
    if (s.colour) return s.colour;
    if (s.stopType === 'pickup') return '#7b4bc4';
    if ((Number(s.parcels) || 1) > 1) return '#14919b';
    return '';
  }
  function pkgSummary(s) {
    const p = s.pkg || {};
    const where = [p.position, p.side, p.surface].filter(Boolean).join(' · ');
    const what = [p.size, p.type].filter(Boolean).join(' ');
    return [where, what].filter(Boolean).join(' — ');
  }
  function stopChips(s, etas) {
    const chips = [];
    if (s.stopType === 'pickup') chips.push('<span class="stop-chip chip-pickup">Pickup</span>');
    if (s.placement === 'first') chips.push('<span class="stop-chip">First</span>');
    if (s.placement === 'last') chips.push('<span class="stop-chip">Last</span>');
    if ((Number(s.parcels) || 1) > 1) chips.push(`<span class="stop-chip chip-multi">${s.parcels} packages</span>`);
    if (s.windowStart || s.windowEnd) chips.push(`<span class="stop-chip ${etas && etas.late && etas.late[s.id] ? 'chip-late' : ''}">${esc(fmtWindow(s))}${etas && etas.late && etas.late[s.id] ? ' · may be late' : ''}</span>`);
    if (pkgSummary(s)) chips.push(`<span class="stop-chip chip-pkg">${esc(pkgSummary(s))}</span>`);
    if (s.photoId) chips.push('<span class="stop-chip">Photo</span>');
    return chips.length ? `<div class="stop-chips">${chips.join('')}</div>` : '';
  }
  function routeStopRow(route, s, i, editable, etas) {
    const pod = s.pod || {};
    const status = s.status === 'delivered' ? `<span class="pill pill-paid">${s.stopType === 'pickup' ? 'Picked up' : 'Delivered'}</span>${pod.leftAt || pod.receivedBy ? `<div class="helptext">${esc([pod.leftAt, pod.receivedBy ? 'received by ' + pod.receivedBy : ''].filter(Boolean).join(' · '))}</div>` : ''}${pod.photoId || pod.signId ? `<div class="pod-links">${pod.photoId ? `<button class="link-btn" data-action="route-photo-view" data-photo="${esc(pod.photoId)}">Delivery photo</button>` : ''}${pod.signId ? `<button class="link-btn" data-action="route-photo-view" data-photo="${esc(pod.signId)}">Signature</button>` : ''}</div>` : ''}`
      : s.status === 'failed' ? `<span class="pill pill-cancelled">Failed</span>${s.reason ? `<div class="helptext">${esc(s.reason)}</div>` : ''}` : '';
    const reorder = editable && routeUi.reorder && s.status === 'pending'
      ? `<div class="route-move"><button class="btn btn-sm" data-action="route-stop-move" data-route="${route.id}" data-stop="${s.id}" data-dir="-1" aria-label="Move up">↑</button><button class="btn btn-sm" data-action="route-stop-move" data-route="${route.id}" data-stop="${s.id}" data-dir="1" aria-label="Move down">↓</button></div>` : '';
    const actions = !editable ? '' : s.status === 'pending'
      ? `<div class="route-stop-actions">${navLinks(s)}<button class="btn btn-sm btn-primary" data-action="route-stop-done" data-route="${route.id}" data-stop="${s.id}">${s.stopType === 'pickup' ? 'Picked up' : 'Delivered'}</button><button class="btn btn-sm" data-action="route-stop-fail" data-route="${route.id}" data-stop="${s.id}">Failed</button><button class="btn btn-sm" data-action="route-stop-edit" data-route="${route.id}" data-stop="${s.id}">Edit</button><button class="btn btn-sm" data-action="route-stop-next" data-route="${route.id}" data-stop="${s.id}" title="Make this my next stop">Do next</button></div>`
      : `<div class="route-stop-actions"><button class="btn btn-sm" data-action="route-stop-undo" data-route="${route.id}" data-stop="${s.id}">Undo</button><button class="btn btn-sm" data-action="route-stop-edit" data-route="${route.id}" data-stop="${s.id}">Edit</button></div>`;
    const colour = s.status === 'pending' ? stopColour(s) : '';
    return `<li class="route-stop ${s.status !== 'pending' ? 'is-' + s.status : ''}">
      <span class="route-num"${colour ? ` style="background:${colour};color:#fff;"` : ''}>${i + 1}</span>
      <div class="route-stop-body">
        <div class="route-stop-addr">${esc(s.address)}</div>
        ${s.partial ? `<div class="helptext route-approx">Approximate pin (street only) — check the house number${editable ? ` · <button class="link-btn" data-action="route-pin-place" data-route="${route.id}" data-kind="stop" data-stop="${s.id}">Fix pin</button>` : ''}</div>` : ''}
        <div class="helptext">${[s.name ? esc(s.name) : '', s.refs && s.refs.length ? esc(s.refs.slice(0, 3).join(', ')) + (s.refs.length > 3 ? '…' : '') : ''].filter(Boolean).join(' · ')}</div>
        ${stopChips(s, etas)}
        ${s.access ? `<div class="helptext route-access">Access: ${esc(s.access)}</div>` : ''}
        ${s.notes ? `<div class="helptext">Note: ${esc(s.notes)}</div>` : ''}
        ${s.status === 'pending' && etas && etas.etas[s.id] ? `<div class="route-eta">Arrive ≈ ${fmtClock(etas.etas[s.id])}${s.legSec ? ` · ${fmtDuration(s.legSec / 60)} drive` : ''}</div>` : ''}
        ${status}${actions}
      </div>
      ${reorder}
    </li>`;
  }
  // Pre-written "on my way" text with the arrival time (opens the phone's
  // Messages app - free, no SMS service needed).
  function onMyWayLink(stop, eta) {
    const num = String(stop.phone || '').replace(/[^\d+]/g, '');
    const first = String(stop.name || '').trim().split(/\s+/)[0];
    const me = String((state.session && state.session.name) || '').trim().split(/\s+/)[0];
    const biz = (state.settings && state.settings.businessName) || '';
    const body = `Hi${first ? ' ' + first : ''}, it's ${me || 'your driver'}${biz ? ' from ' + biz : ''}. I'm on my way with your delivery${eta ? ` — arriving around ${fmtClock(eta)}` : ''}. Thanks!`;
    const ios = /iPhone|iPad|iPod|Macintosh/.test(navigator.userAgent) && 'ontouchend' in document;
    return `sms:${num}${ios ? '&' : '?'}body=${encodeURIComponent(body)}`;
  }
  const POD_PLACES = ['Handed to customer', 'Front door', 'Mailbox / parcel locker', 'Reception / office', 'With neighbour', 'Other safe place'];
  async function markDelivered(route, stopId, pod) {
    const stops = route.stops.map((x) => x.id === stopId ? Object.assign({}, x, { status: 'delivered', reason: '', doneAt: new Date().toISOString(), pod: pod || null }) : x);
    await saveRouteStops(route, { stops });
  }
  function setupSignature(canvas) {
    if (!canvas) return;
    const ctx = canvas.getContext('2d'); ctx.lineWidth = 3; ctx.lineCap = 'round'; ctx.strokeStyle = '#1b2a4a';
    let down = false;
    const pos = (e) => { const r = canvas.getBoundingClientRect(); return [(e.clientX - r.left) * canvas.width / r.width, (e.clientY - r.top) * canvas.height / r.height]; };
    canvas.addEventListener('pointerdown', (e) => { down = true; canvas.setPointerCapture(e.pointerId); const [x, y] = pos(e); ctx.beginPath(); ctx.moveTo(x, y); e.preventDefault(); });
    canvas.addEventListener('pointermove', (e) => { if (!down) return; const [x, y] = pos(e); ctx.lineTo(x, y); ctx.stroke(); canvas.dataset.signed = '1'; e.preventDefault(); });
    ['pointerup', 'pointercancel'].forEach((t) => canvas.addEventListener(t, () => { down = false; }));
  }
  function routeDetail(route, editable) {
    const c = routeCounts(route);
    const pct = c.stops ? Math.round((c.done / c.stops) * 100) : 0;
    const next = (route.stops || []).find((s) => s.status === 'pending');
    const nextIdx = next ? route.stops.indexOf(next) : -1;
    const unmatched = route.unmatched || [];
    const etas = routeEtas(route);
    return `
      <div class="card route-summary">
        <div class="route-summary-figures">
          <div><span class="kpi-label">Stops</span><strong>${c.done}/${c.stops}</strong></div>
          <div><span class="kpi-label">Delivered</span><strong>${c.delivered}${c.pickedUp ? `<small class="helptext"> +${c.pickedUp} picked up</small>` : ''}</strong></div>
          <div><span class="kpi-label">Failed</span><strong>${c.failed}</strong></div>
          <div><span class="kpi-label">Driving</span><strong>${route.driveMin != null ? '≈ ' + fmtDuration(route.driveMin) : '—'}</strong></div>
        </div>
        <div class="route-progress" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><span style="width:${pct}%"></span></div>
        <p class="helptext route-meta">≈ ${route.distanceKm || 0} km${etas.any ? ` · finish around ${fmtClock(etas.finish)}` : ''}${route.end && route.end.label ? ` · ends at ${esc(route.end.label)}` : route.returnToStart ? ' · back to the start' : ''} · ${route.orderedBy === 'manual' ? 'in your own order (Re-optimise to let the app plan it)' : route.orderedBy === 'roads' ? 'ordered by real driving times' : 'ordered by straight-line distance (road data was unavailable)'}</p>
      </div>
      ${editable && next ? `
        <div class="card route-next">
          <p class="eyebrow" style="margin:0 0 6px;">Next stop · ${nextIdx + 1} of ${c.stops}${etas.etas[next.id] ? ' · arrive ≈ ' + fmtClock(etas.etas[next.id]) : ''}</p>
          <h2 style="margin:0 0 4px;font-size:1.25rem;">${esc(next.address)}</h2>
          ${next.partial ? '<p class="helptext route-approx" style="margin:0 0 4px;">Map pin is approximate (street only) — check the house number when you arrive.</p>' : ''}
          <p class="helptext" style="margin:0 0 4px;">${[next.name ? esc(next.name) : '', (next.parcels > 1 ? next.parcels + ' packages' : '1 package') + (next.stopType === 'pickup' ? ' to pick up' : ''), next.refs && next.refs.length ? esc(next.refs.join(', ')) : ''].filter(Boolean).join(' · ')}</p>
          ${stopChips(next, etas)}
          ${next.access ? `<p class="route-access-big"><strong>Access:</strong> ${esc(next.access)}</p>` : ''}
          ${next.notes ? `<p class="helptext" style="margin:0 0 8px;">Note: ${esc(next.notes)}</p>` : ''}
          ${next.photoId ? `<button class="btn btn-sm" data-action="route-photo-view" data-photo="${esc(next.photoId)}" style="margin:0 0 6px;">See package photo</button>` : ''}
          ${next.phone || next.email ? `<p style="margin:0 0 4px;display:flex;gap:14px;flex-wrap:wrap;">${next.phone ? `<a href="tel:${esc(next.phone.replace(/[^\d+]/g, ''))}">Call ${esc(next.phone)}</a><a class="btn btn-sm" href="${esc(onMyWayLink(next, etas.etas[next.id]))}">Text: on my way</a><a href="sms:${esc(next.phone.replace(/[^\d+]/g, ''))}">Text</a>` : ''}${next.email ? `<a href="mailto:${esc(next.email)}">Email</a>` : ''}</p>` : ''}
          <div class="route-next-actions">
            ${navLinks(next)}
          </div>
          <div class="route-next-actions">
            <button class="btn btn-primary" data-action="route-stop-done" data-route="${route.id}" data-stop="${next.id}">${next.stopType === 'pickup' ? 'Picked up' : 'Delivered'}</button>
            <button class="btn" data-action="route-stop-fail" data-route="${route.id}" data-stop="${next.id}">Failed</button>
            <button class="btn" data-action="route-stop-edit" data-route="${route.id}" data-stop="${next.id}">Edit stop</button>
          </div>
        </div>` : editable && c.stops ? `<div class="card route-next"><h2 style="margin:0 0 6px;">All stops done</h2><p class="helptext" style="margin:0 0 12px;">${c.delivered} delivered, ${c.failed} failed. These numbers are filled in for you on Today's Deliveries.</p><button class="btn btn-primary" data-action="nav" data-route="driver-submit">Go to Today's Deliveries</button></div>` : ''}
      <div class="card route-map-card"><div id="routeMap" class="route-map" data-route-id="${route.id}"></div></div>
      ${unmatched.length ? `
        <div class="card" style="margin-bottom:16px;">
          <h3 style="margin:0 0 4px;">Couldn't find ${unmatched.length} address${unmatched.length > 1 ? 'es' : ''}</h3>
          <p class="helptext" style="margin:0 0 12px;">Fix the address and tap Find, or remove it from today's route. Tip: start typing and pick from the suggestions.</p>
          ${editable ? `<button class="btn btn-sm btn-primary" style="margin-bottom:10px;" data-action="route-unmatched-retry" data-route="${route.id}">Try all again</button>` : ''}
          ${unmatched.map((u, i) => `
            <form class="route-fix" data-onsubmit="route-fix-address" data-route="${route.id}" data-index="${i}">
              <div class="field" style="flex:1;"><label class="field-label">${esc(u.name || 'Stop')}${u.refs && u.refs.length ? ' · ' + esc(u.refs[0]) : ''} — ${esc(u.error || 'Not found')}</label><input type="text" name="address" value="${esc(u.address)}" ${editable ? '' : 'disabled'}></div>
              ${editable ? `<button class="btn btn-sm btn-primary" type="submit">Find</button><button class="btn btn-sm" type="button" data-action="route-ai-fix" data-route="${route.id}" data-kind="unmatched" data-index="${i}">Fix with AI</button><button class="btn btn-sm" type="button" data-action="route-pin-place" data-route="${route.id}" data-kind="unmatched" data-index="${i}">Place pin</button><button class="btn btn-sm" type="button" data-action="route-unmatched-remove" data-route="${route.id}" data-index="${i}">Remove</button>` : ''}
            </form>`).join('')}
        </div>` : ''}
      <div class="card">
        <div class="section-title" style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;"><h3 style="margin:0;">All stops</h3>${route.fileName ? `<span class="helptext">From ${esc(route.fileName)}</span>` : ''}</div>
        ${editable ? `<div class="route-tools">
          <button class="btn btn-sm btn-primary" data-action="route-stop-add" data-route="${route.id}">+ Add stop</button>
          <button class="btn btn-sm" data-action="route-photo-start" data-route="${route.id}">Add from photos</button>
          <label class="btn btn-sm route-add-file">Add from PDF or Excel<input type="file" accept=".xlsx,.csv,.pdf,text/csv,application/pdf,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" data-onchange="route-add-file" data-route="${route.id}" hidden></label>
          <button class="btn btn-sm" data-action="route-ai-fix" data-route="${route.id}" data-kind="new">Fix a location with AI</button>
          <button class="btn btn-sm" data-action="route-reorder-toggle" aria-pressed="${routeUi.reorder ? 'true' : 'false'}">${routeUi.reorder ? 'Done ordering' : 'Manually order'}</button>
          <button class="btn btn-sm" data-action="route-reverse" data-route="${route.id}">Reverse route</button>
          <button class="btn btn-sm" data-action="route-replan" data-route="${route.id}">Re-optimise</button>
        </div>` : ''}
        <ol class="route-stops">${(route.stops || []).map((s, i) => routeStopRow(route, s, i, editable, etas)).join('')}</ol>
      </div>
      ${editable ? `
        <div class="route-footer-actions">
          <button class="btn btn-danger" data-action="route-archive" data-route="${route.id}">Start a new route</button>
        </div>` : ''}
    `;
  }

  // Parcel label photos → stops (free Cloudflare Workers AI)
  // routeUi.photo = { target: 'new' | routeId, items: [{ id, thumb, status, labels, error }] }
  function photoInputs(label) {
    return `<div class="photo-pick">
      <label class="btn btn-primary photo-btn"><input type="file" accept="image/*" multiple data-onchange="route-photos">${label || 'Choose photos / screenshots'}</label>
      <label class="btn photo-btn"><input type="file" accept="image/*" capture="environment" data-onchange="route-photos">Take a photo</label>
    </div>
    <p class="helptext" style="margin:8px 0 0;">iPhone: tap <strong>Photo Library</strong>, then tap each screenshot to tick it (or tap <strong>Select</strong>), then <strong>Add</strong>. You can also add them a few at a time.</p>`;
  }
  function photoLabels() {
    const ph = routeUi.photo; if (!ph) return [];
    const seen = new Set();
    const all = ph.items.flatMap((it) => (it.labels || []).map((l, j) => ({ it, l, j }))).filter(({ l }) => {
      const key = (l.tracking || '').toUpperCase() || `${l.stop}|${l.address}|${l.suburb}`.toLowerCase();
      if (seen.has(key)) return false; seen.add(key); return true;
    });
    // A half-read copy of the same delivery (same name, missing tracking or
    // suburb) is dropped in favour of the more complete one.
    const score = (l) => (l.tracking ? 4 : 0) + (l.stop ? 2 : 0) + (l.suburb ? 2 : 0) + (l.address || '').length / 100;
    return all.filter((x) => {
      const nm = (x.l.name || '').trim().toLowerCase(); if (!nm) return true;
      return !all.some((y) => y !== x && (y.l.name || '').trim().toLowerCase() === nm && (!x.l.tracking || !y.l.tracking || x.l.tracking === y.l.tracking) && score(y.l) > score(x.l));
    });
  }
  // Tall screenshots are read in overlapping pieces so small text stays readable.
  function photoTiles(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      {
        const img = new Image();
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('This photo format can\'t be opened. Try a screenshot or JPEG.')); };
        img.onload = () => {
          URL.revokeObjectURL(url);
          const W = img.width, H = img.height;
          const piece = (sy, sh, maxW) => {
            const sc = Math.min(1, maxW / W);
            const c = document.createElement('canvas'); c.width = Math.round(W * sc); c.height = Math.round(sh * sc);
            c.getContext('2d').drawImage(img, 0, sy, W, sh, 0, 0, c.width, c.height);
            return c.toDataURL('image/jpeg', 0.78);
          };
          const tiles = [];
          // Normal phone screenshots (up to ~2.6× taller than wide) are read whole.
          // Extra-tall scrolling screenshots are cut with an overlap larger
          // than a task card, so every task is complete in at least one piece.
          if (H > W * 2.6) {
            const tileH = Math.round(W * 2), step = Math.round(W * 1.2);
            for (let y = 0; y < H; y += step) { const sh = Math.min(tileH, H - y); tiles.push(piece(y, sh, 1100)); if (y + sh >= H) break; }
          } else if (Math.max(W, H) >= 1800) {
            // Camera photo of a label: keep more detail so small print reads well.
            tiles.push(piece(0, H, Math.round(1600 * W / Math.max(W, H))));
          } else tiles.push(piece(0, H, H > W ? 1100 : 1400));
          const sc = 160 / Math.max(W, H); const c = document.createElement('canvas');
          c.width = Math.max(1, Math.round(W * sc)); c.height = Math.max(1, Math.round(H * sc));
          c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
          resolve({ tiles, thumb: c.toDataURL('image/jpeg', 0.7) });
        };
        img.src = url;
      }
    });
  }
  function routePhotoReview() {
    const ph = routeUi.photo;
    const reading = ph.items.filter((it) => it.status === 'reading' || it.status === 'queued' || it.status === 'checking').length;
    const labels = photoLabels();
    const failed = ph.items.filter((it) => it.status === 'error' || (it.status === 'done' && !(it.labels || []).length));
    return `
      <div class="card photo-review">
        <h2 style="margin:0 0 4px;">${ph.target === 'new' ? 'Stops from parcel photos' : 'Add stops from parcel photos'}</h2>
        <p class="helptext" style="margin:0 0 12px;">Take or choose photos of the delivery labels. AI reads the address, name, phone and tracking number — check each one before adding.</p>
        ${photoInputs(ph.items.length ? 'Add more photos' : 'Choose label photos')}
        ${reading ? `<div class="photo-progress"><div class="route-spinner" aria-hidden="true"></div><span>${ph.items.some((x) => x.status === 'checking') ? 'Double-checking addresses' : 'Reading photos'} — ${ph.items.length - reading} of ${ph.items.length} done…</span></div>` : ''}
        ${labels.length ? `<p class="eyebrow" style="margin:16px 0 8px;">${labels.length} label${labels.length > 1 ? 's' : ''} read</p>
          <div class="photo-list">${labels.map(({ it, l, j }) => `
            <div class="photo-row ${l.confidence === 'low' ? 'is-low' : ''}">
              <img src="${it.thumb}" alt="Label photo" class="photo-thumb">
              <div class="photo-fields">
                ${l.stop ? `<span class="photo-stop">Stop ${esc(l.stop)}</span>` : ''}
                ${l.ocr ? `<p class="helptext" style="margin:0 0 4px;">Read on this phone (free) — check the details</p>` : ''}
                ${l.verified ? `<p class="helptext photo-ok" style="margin:0 0 4px;">✓ Found in the NSW address list${l.secondLook ? ' (read again to confirm)' : ''}</p>` : l.verified === false ? '<p class="helptext route-approx" style="margin:0 0 4px;">Not in the NSW address list — check the number, street and suburb</p>' : l.confidence === 'low' ? '<p class="helptext route-approx" style="margin:0 0 4px;">Hard to read — please check</p>' : ''}
                ${l.place ? `<input type="text" value="${esc(l.place)}" placeholder="Business / building" data-onchange="route-photo-edit" data-item="${it.id}" data-j="${j}" data-field="place" aria-label="Business or building">` : ''}
                <input type="text" name="address" value="${esc(l.address)}" placeholder="Street address" data-onchange="route-photo-edit" data-item="${it.id}" data-j="${j}" data-field="address" aria-label="Street address">
                <div class="photo-grid">
                  <input type="text" value="${esc(l.suburb)}" placeholder="Suburb" data-onchange="route-photo-edit" data-item="${it.id}" data-j="${j}" data-field="suburb" aria-label="Suburb">
                  <input type="text" value="${esc(l.state)}" placeholder="State" data-onchange="route-photo-edit" data-item="${it.id}" data-j="${j}" data-field="state" aria-label="State">
                  <input type="text" inputmode="numeric" value="${esc(l.postcode)}" placeholder="Postcode" data-onchange="route-photo-edit" data-item="${it.id}" data-j="${j}" data-field="postcode" aria-label="Postcode">
                </div>
                <div class="photo-grid">
                  <input type="text" value="${esc(l.name)}" placeholder="Name" data-onchange="route-photo-edit" data-item="${it.id}" data-j="${j}" data-field="name" aria-label="Recipient name">
                  <input type="tel" value="${esc(l.phone)}" placeholder="Phone" data-onchange="route-photo-edit" data-item="${it.id}" data-j="${j}" data-field="phone" aria-label="Phone">
                  <input type="text" value="${esc(l.tracking)}" placeholder="Tracking" data-onchange="route-photo-edit" data-item="${it.id}" data-j="${j}" data-field="tracking" aria-label="Tracking number">
                </div>
                ${l.notes ? `<p class="helptext" style="margin:4px 0 0;">Note: ${esc(l.notes)}</p>` : ''}
              </div>
              <button class="btn btn-sm" data-action="route-photo-remove" data-item="${it.id}" data-j="${j}" aria-label="Remove">✕</button>
            </div>`).join('')}</div>` : ''}
        ${failed.length ? `<div class="photo-failed"><p class="helptext" style="margin:0;color:var(--red);">${failed.length} photo${failed.length > 1 ? 's' : ''} couldn't be read${failed[0].error ? ` — ${esc(failed[0].error)}` : ''}. Tap Try again, or type the address.</p>
          <div class="photo-failed-list">${failed.map((it) => `<span class="photo-failed-item"><img src="${it.thumb}" alt="" class="photo-thumb-sm">${it.tiles && it.tiles.length ? `<button class="btn btn-sm" data-action="route-photo-retry" data-item="${it.id}">Try again</button>` : ''}<button class="btn btn-sm" data-action="route-photo-drop" data-item="${it.id}" aria-label="Remove photo">✕</button></span>`).join('')}</div></div>` : ''}
        <div class="stop-edit-actions">
          <button class="btn btn-primary" data-action="route-photo-use" ${labels.length && !reading ? '' : 'disabled'}>${ph.target === 'new' ? `Plan route with ${labels.length} stop${labels.length === 1 ? '' : 's'}` : `Add ${labels.length} stop${labels.length === 1 ? '' : 's'} to route`}</button>
          <button class="btn" data-action="route-photo-cancel">${ph.target === 'new' ? 'Cancel' : 'Back to route'}</button>
        </div>
      </div>`;
  }
  // Reads up to 3 photos at the same time (and all pieces of a tall
  // screenshot together), redrawing the page at most a few times a second.
  const PHOTO_WORKERS = 3;
  let photoWorkers = 0, photoRedraw = 0;
  function photoRender() {
    if (photoRedraw) return;
    photoRedraw = setTimeout(() => { photoRedraw = 0; if (state.route === 'driver-route' || state.route === 'routes') renderView(); }, 250);
  }
  // One request per photo piece, with a 60-second limit and one automatic
  // retry, so a slow answer can't leave a photo stuck on "reading".
  async function readPhotoTile(tile, pass) {
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 60000);
      try {
        const res = await fetch('/api/route/read-label', { method: 'POST', credentials: 'same-origin', signal: ctl.signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ image: tile, pass: pass || 1 }) });
        let body = {}; try { body = await res.json(); } catch (e) {}
        if (!res.ok) {
          const err = new Error(body.error || 'Could not read this photo.');
          if (res.status === 429 || res.status === 503 || res.status === 400) throw Object.assign(err, { final: true });
          throw err;
        }
        return body.labels || [];
      } catch (e) {
        lastErr = e.name === 'AbortError' ? new Error('Reading took too long. Tap Retry.') : e;
        if (e.final) break;
      } finally { clearTimeout(timer); }
    }
    throw lastErr;
  }
  const BLANK_LABEL = { stop: '', place: '', suburb: '', state: '', postcode: '', name: '', phone: '', tracking: '', notes: '', confidence: 'medium' };
  // Checks a label against the official NSW address list. On a match the
  // suburb/postcode are corrected from the list.
  async function verifyLabel(l) {
    const { rest } = splitUnit(String(l.address || ''));
    const h = splitHouse(rest.trim());
    if (!h.num || !(l.suburb || l.postcode) || !inNswArea(l.state)) { l.verified = null; return l; }
    const n = await nswLookup(h.num, h.letter, h.name, l.suburb, l.postcode);
    if (n && !n.partial) {
      l.verified = true; l.suburb = n.suburb || l.suburb; l.postcode = n.postcode || l.postcode; l.state = 'NSW';
      l.geo = { lat: n.lat, lng: n.lng, formatted: n.formatted, precision: 'house', partial: false, source: 'nsw' };
    } else l.verified = nswDownUntil > Date.now() ? null : false; // service down: don't re-read for nothing
    return l;
  }
  const labelKey = (l) => String(l.tracking || l.stop || '').toLowerCase().replace(/[^a-z0-9]/g, '');

  // Free, unlimited reading on the phone itself (Tesseract OCR)
  // Used automatically when the day's free AI allowance is used up (or AI is
  // off). Text is read on the device, addresses are picked out of it and then
  // checked against the NSW address list.
  const AI_OFF_KEY = 'uma.aiOffUntil';
  function aiPhotoOff() { try { return Number(localStorage.getItem(AI_OFF_KEY) || 0) > Date.now(); } catch (e) { return false; } }
  function setAiPhotoOff() {
    const n = new Date(); const next = Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1, 0, 1); // allowance resets 00:00 UTC
    try { localStorage.setItem(AI_OFF_KEY, String(next)); } catch (e) {}
  }
  let ocrWorkerPromise = null;
  function ocrWorker() {
    if (!ocrWorkerPromise) {
      ocrWorkerPromise = (async () => {
        await loadScriptOnce('vendor/tesseract/tesseract.min.js');
        const base = new URL('vendor/tesseract/', location.href).href;
        return window.Tesseract.createWorker('eng', 1, { workerPath: base + 'worker.min.js', corePath: base, langPath: base.replace(/\/$/, ''), gzip: true, workerBlobURL: false });
      })().catch((e) => { ocrWorkerPromise = null; throw new Error('The phone reader could not start. Check your connection and try again.'); });
    }
    return ocrWorkerPromise;
  }
  const OCR_TYPES = [...STREET_TYPE_WORDS].filter((w) => w.length > 1).sort((a, b) => b.length - a.length).join('|');
  const OCR_STREET_RE = new RegExp(`^(.*?)((?:(?:unit|u|apt|flat|shop|lot|suite|villa)\\s*\\.?\\s*\\d+[a-z]?\\s*[/,]?\\s*)?(?:\\d+[a-z]?\\s*/\\s*)?\\d+[a-z]?(?:\\s*[-–]\\s*\\d+[a-z]?)?\\s+(?:[a-z][a-z'.-]*\\s+){1,4}?(?:${OCR_TYPES}))\\b\\.?\\s*,?\\s*(.*)$`, 'i');
  const OCR_STATE = /\b(NSW|VIC|QLD|SA|WA|TAS|ACT|NT)\b/i;
  function ocrArea(text) {
    const t = String(text || '').replace(/[^A-Za-z0-9' ,-]/g, ' ').replace(/\s+/g, ' ').trim();
    const m = t.match(/^,?\s*([A-Za-z][A-Za-z' -]{2,40}?)\s*,?\s*(NSW|VIC|QLD|SA|WA|TAS|ACT|NT)?\s*,?\s*(\d{4})?\s*(?:australia)?$/i);
    if (!m) return null;
    const words = m[1].trim().split(/\s+/);
    if (!m[2] && !m[3] && (words.length > 3 || m[1] !== m[1].toUpperCase())) return null; // plain words: only ALL-CAPS suburb lines
    return { suburb: titleCase(m[1].trim()), state: (m[2] || '').toUpperCase(), postcode: m[3] || '' };
  }
  function parseOcrText(text) {
    const lines = String(text || '').split(/\n/).map((l) => l.replace(/[|_~*•·»«©®“”"]+/g, ' ').replace(/\s+/g, ' ').trim()).filter((l) => l.length > 2);
    const out = []; const seenAddr = new Set();
    lines.forEach((line, i) => {
      const m = line.match(OCR_STREET_RE);
      if (!m) return;
      const before = m[1] || '', street = m[2].replace(/\s+/g, ' ').trim();
      let area = ocrArea(m[3] || '');
      if (!area && lines[i + 1] && !OCR_STREET_RE.test(lines[i + 1])) area = ocrArea(lines[i + 1]);
      let stop = '', name = '';
      const near = [before].concat(lines.slice(Math.max(0, i - 3), i).reverse());
      for (const s of near) {
        if (!s) continue;
        if (s !== before && OCR_STREET_RE.test(s)) break;
        const sm = s.match(/\b(\d{1,3}\s?[-–]\s?\d{1,2})\b/);
        if (sm && !stop) stop = sm[1].replace(/[\s–]/g, '').replace('–', '-');
        const nm = s.replace(/\b\d{1,3}\s?[-–]\s?\d{1,2}\b/, ' ').replace(/[^A-Za-z' -]/g, ' ').replace(/\s+/g, ' ').trim();
        if (!name && nm.split(' ').filter((w) => w.length > 1).length >= 2 && !OCR_STATE.test(s) && nm.length < 40) name = titleCase(nm);
      }
      const key = (street + '|' + (area ? area.suburb : '')).toLowerCase();
      if (seenAddr.has(key)) return; seenAddr.add(key);
      out.push(Object.assign({}, BLANK_LABEL, { address: titleCase(street).replace(/\b(Nsw|Qld|Vic)\b/g, (x) => x.toUpperCase()), suburb: area ? area.suburb : '', state: area ? area.state : '', postcode: area ? area.postcode : '', stop, name, confidence: 'low', ocr: true }));
    });
    return out;
  }
  async function readTileOnPhone(tile) {
    const w = await ocrWorker();
    const { data } = await w.recognize(tile);
    return parseOcrText(data && data.text);
  }
  // Daily records from a picture of a table (block · status · id · driver · parcels).
  // Read twice - on this device (free, unlimited) and by the AI - and the
  // two readings are compared row by row, so anything uncertain is flagged.
  function loadImageFile(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file); const img = new Image();
      img.onload = () => resolve(img); img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(`${file.name || 'That file'} is not a picture this browser can open.`)); };
      img.src = url;
    });
  }
  const NUM_FIX = { O: '0', o: '0', D: '0', Q: '0', l: '1', I: '1', i: '1', '|': '1', S: '5', s: '5', B: '8', Z: '2', z: '2', g: '9', G: '6' };
  function tokNumber(t) {
    const raw = String(t || '').replace(/[.,:;'"`()\[\]]/g, '');
    if (!raw || raw.length > 6) return null;
    if (/^\d+$/.test(raw)) return { n: raw, fixed: false };
    const digits = (raw.match(/\d/g) || []).length;
    if (digits >= 1 && digits / raw.length >= 0.5 && [...raw].every((c) => /\d/.test(c) || NUM_FIX[c])) return { n: [...raw].map((c) => NUM_FIX[c] || c).join(''), fixed: true };
    return null;
  }
  function tokName(t) {
    const w = String(t || '').replace(/^[^A-Za-z]+|[^A-Za-z.]+$/g, '');
    return /^[A-Za-z][A-Za-z'.-]*$/.test(w) ? w.replace(/\.$/, '') : '';
  }
  function normName(n) { return String(n || '').toLowerCase().replace(/[^a-z]+/g, ' ').trim(); }
  function editDist(a, b) {
    if (a === b) return 0; const m = a.length, n = b.length; if (!m || !n) return m || n;
    let prev = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) { const cur = [i]; for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = cur; }
    return prev[n];
  }
  function sameName(a, b) { const x = normName(a), y = normName(b); return !!x && !!y && (x === y || editDist(x, y) <= (Math.max(x.length, y.length) >= 10 ? 1 : 0)); }
  // A known driver whose name is (almost) the same - one typo allowed in longer names.
  function knownDriverFor(name) {
    const n = normName(name); if (!n) return null;
    let best = null, bestD = 99;
    for (const d of state.drivers) { const k = normName(d.name); if (!k) continue; const dist = editDist(n, k); if (dist < bestD) { bestD = dist; best = d; } }
    if (!best) return null;
    if (bestD === 0) return { driver: best, exact: true };
    if (bestD <= (n.length >= 12 ? 2 : n.length >= 7 ? 1 : 0)) return { driver: best, exact: false };
    return null;
  }
  function median(arr) { const a = arr.filter(Number.isFinite).sort((x, y) => x - y); return a.length ? a[Math.floor(a.length / 2)] : NaN; }
  function pct(arr, q) { const a = arr.filter(Number.isFinite).sort((x, y) => x - y); return a.length ? a[Math.min(a.length - 1, Math.max(0, Math.round((a.length - 1) * q)))] : NaN; }
  // Where each column sits, learned from the rows that read cleanly. Each cell
  // reaches halfway to the next column, so nothing is cut off.
  function tableColumns(rows, width) {
    const good = rows.filter((r) => r.ref);
    const use = good.length >= 2 ? good : rows;
    if (!use.length) return null;
    const bx0 = pct(use.map((r) => r.bx0), 0.1), bx1 = pct(use.map((r) => r.bx1), 0.9);
    const sx0 = pct(use.map((r) => r.sx0), 0.5);
    const nx0 = pct(use.map((r) => r.nx0), 0.1), nx1 = pct(use.map((r) => r.nx1), 0.9);
    const px0 = pct(use.map((r) => r.px0), 0.1), px1 = pct(use.map((r) => r.px1), 0.9);
    const rx1 = pct(good.map((r) => r.rx1), 0.9);
    const right = Number.isFinite(sx0) && sx0 > bx1 ? (bx1 + sx0) / 2 : bx1 + (nx0 - bx1) / 4;
    const nameL = Number.isFinite(rx1) && rx1 < nx0 ? (rx1 + nx0) / 2 : nx0 - (nx0 - right) / 3;
    const split = (nx1 + px0) / 2;
    return { block: [Math.max(0, bx0 - (right - bx1)), right], name: [nameL, split], parcels: [split, Math.min(width, px1 + (px0 - split))] };
  }
  // Capital I and small l look the same in many fonts. In a name written in
  // capitals, a word starting with "l" + consonant/l is really "I"; an "I"
  // between small letters is really "l".
  function fixIl(name) {
    const words = String(name || '').split(' ');
    const caps = words.filter((w) => /^[A-Z]/.test(w)).length >= Math.max(1, words.length - 1);
    let changed = false;
    const out = words.map((w) => {
      let x = w;
      if (caps && /^l[^aeiou]/.test(x)) x = 'I' + x.slice(1);
      if (/^Tl/.test(x)) x = 'I' + x.slice(1);
      x = x.replace(/([a-z])I(?=[a-z])/g, '$1l');
      if (x !== w) changed = true;
      return x;
    }).join(' ');
    return { name: out, changed };
  }
  // Group OCR words into table rows and pick out block, driver name and parcels.
  function tableRowsFromWords(words) {
    const ws = words.filter((w) => w && w.text && w.text.trim() && w.bbox).map((w) => ({ t: w.text.trim(), c: Number(w.confidence) || 0, x0: w.bbox.x0, x1: w.bbox.x1, y0: w.bbox.y0, y1: w.bbox.y1, cy: (w.bbox.y0 + w.bbox.y1) / 2, h: w.bbox.y1 - w.bbox.y0 }));
    if (!ws.length) return [];
    const mh = median(ws.map((w) => w.h)) || 10;
    ws.sort((a, b) => a.cy - b.cy);
    const lines = [];
    ws.forEach((w) => { const L = lines[lines.length - 1]; if (L && Math.abs(w.cy - L.cy) <= mh * 0.6) { L.words.push(w); L.cy = L.words.reduce((s, x) => s + x.cy, 0) / L.words.length; } else lines.push({ cy: w.cy, words: [w] }); });
    const counts = {}; lines.forEach((L) => new Set(L.words.map((w) => w.t.toLowerCase())).forEach((t) => { counts[t] = (counts[t] || 0) + 1; }));
    const common = (t) => lines.length >= 4 && counts[t.toLowerCase()] >= lines.length * 0.6;
    const out = [];
    lines.forEach((L) => {
      const toks = L.words.sort((a, b) => a.x0 - b.x0);
      const nums = toks.map((w, i) => ({ w, i, num: tokNumber(w.t) })).filter((x) => x.num);
      const y0 = Math.min(...toks.map((w) => w.y0)), y1 = Math.max(...toks.map((w) => w.y1));
      const base = { y0, y1, toks };
      if (nums.length < 2) { out.push(Object.assign(base, { partial: true })); return; }
      const first = nums[0], last = nums[nums.length - 1];
      const mid = nums.slice(1, -1).filter((x) => x.num.n.length >= 3);
      const from = mid.length ? mid[mid.length - 1].i + 1 : first.i + 1;
      const nameToks = toks.slice(from, last.i).filter((w) => !tokNumber(w.t) && !common(w.t) && tokName(w.t));
      if (!nameToks.length || nameToks.map((w) => tokName(w.t)).join('').length < 2) { out.push(Object.assign(base, { partial: true })); return; }
      const ref = mid.length ? mid[mid.length - 1] : null;
      out.push(Object.assign(base, {
        block: first.num.n, name: nameToks.map((w) => tokName(w.t)).join(' '), parcels: Number(last.num.n),
        ref: ref ? ref.num.n : '', rx1: ref ? ref.w.x1 : NaN,
        bx0: first.w.x0, bx1: first.w.x1, sx0: toks[first.i + 1] && toks[first.i + 1] !== nameToks[0] ? toks[first.i + 1].x0 : NaN,
        px0: last.w.x0, px1: last.w.x1, nx0: nameToks[0].x0, nx1: nameToks[nameToks.length - 1].x1,
        conf: Math.min(first.w.c, last.w.c, ...nameToks.map((w) => w.c)), fixed: first.num.fixed || last.num.fixed,
      }));
    });
    return out;
  }
  // Cut one cell out of the original picture, enlarged so its letters are ~44px tall.
  function cropCell(img, k, x0, x1, y0, y1) {
    const sx = x0, sy = y0, sw = Math.max(2, x1 - x0), sh = Math.max(2, y1 - y0);
    const pad = 20, w = Math.round(sw * k), h = Math.round(sh * k);
    const c = document.createElement('canvas'); c.width = w + pad * 2; c.height = h + pad * 2;
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.filter = 'grayscale(1) contrast(1.4)'; g.imageSmoothingQuality = 'high';
    g.drawImage(img, sx, sy, sw, sh, pad, pad, w, h);
    return c;
  }
  async function ocrTablePicture(img) {
    const scale = Math.max(1, Math.min(3, 2000 / img.naturalWidth));
    const c = document.createElement('canvas'); c.width = Math.round(img.naturalWidth * scale); c.height = Math.round(img.naturalHeight * scale);
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.filter = 'grayscale(1) contrast(1.5)'; g.imageSmoothingQuality = 'high'; g.drawImage(img, 0, 0, c.width, c.height);
    const w = await ocrWorker();
    try {
      // Reading 1: the whole picture at once.
      await w.setParameters({ tessedit_pageseg_mode: '11', tessedit_char_whitelist: '' });
      const { data } = await w.recognize(c, {}, { blocks: true, text: true });
      let words = data && data.words;
      if (!words || !words.length) { words = []; (data.blocks || []).forEach((b) => (b.paragraphs || []).forEach((p) => (p.lines || []).forEach((l) => (l.words || []).forEach((x) => words.push(x))))); }
      const lines = tableRowsFromWords(words);
      const full = lines.filter((l) => !l.partial);
      const cols = tableColumns(full, c.width);
      if (!cols || ![...cols.block, ...cols.name, ...cols.parcels].every(Number.isFinite)) return [];
      // Every line with something in the block column is a row (rows reading 1 only half caught too).
      const inCol = (t, col) => { const m = (t.x0 + t.x1) / 2; return m >= col[0] && m <= col[1]; };
      const rows = lines.filter((l) => !l.partial || (l.toks.some((t) => inCol(t, cols.block) && tokNumber(t.t)) && l.toks.some((t) => inCol(t, cols.name) && tokName(t.t))));
      // Reading 2: each cell on its own - numbers-only for block and parcels, letters-only for the name.
      const mh = median(rows.map((r) => r.y1 - r.y0)) || 20;
      const box = (r) => [Math.max(0, r.y0 - mh * 0.35) / scale, Math.min(c.height, r.y1 + mh * 0.35) / scale];
      const k = Math.max(1, Math.min(6, 44 / (mh / scale)));
      const cell = (col, y0, y1) => cropCell(img, k, col[0] / scale, col[1] / scale, y0, y1);
      await w.setParameters({ tessedit_pageseg_mode: '7', tessedit_char_whitelist: '0123456789' });
      for (const r of rows) {
        const [y0, y1] = box(r);
        const b = await w.recognize(cell(cols.block, y0, y1)); r.b2 = (b.data.text || '').replace(/\D/g, '');
        const p = await w.recognize(cell(cols.parcels, y0, y1)); r.p2 = (p.data.text || '').replace(/\D/g, '');
      }
      await w.setParameters({ tessedit_pageseg_mode: '7', tessedit_char_whitelist: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz .'-" });
      for (const r of rows) {
        const [y0, y1] = box(r);
        const n = await w.recognize(cell(cols.name, y0, y1)); r.n2 = (n.data.text || '').replace(/\s+/g, ' ').replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, '').trim();
      }
      // A reading that only lost a digit (17 vs 117) is the shorter one - keep the longer.
      const pickNum = (cell, whole) => { const a = String(cell || ''), b = String(whole == null ? '' : whole); if (!a) return b; if (b.length > a.length && b.includes(a)) return b; return a; };
      return rows.map((r) => ({
        block: pickNum(r.b2, r.block), name: r.n2 || r.name || '', parcels: Number(pickNum(r.p2, r.parcels) || 0),
        first: r.partial ? null : { block: r.block, name: r.name, parcels: r.parcels },
        y0: r.y0 / scale, y1: r.y1 / scale,
      })).filter((r) => r.block && r.name);
    } finally { await w.setParameters({ tessedit_pageseg_mode: '3', tessedit_char_whitelist: '' }); }
  }
  function rowSnippet(img, y0, y1) {
    const pad = Math.max(6, (y1 - y0) * 0.9);
    const top = Math.max(0, y0 - pad), bottom = Math.min(img.naturalHeight, y1 + pad);
    const k = Math.min(1, 720 / img.naturalWidth);
    const c = document.createElement('canvas'); c.width = Math.round(img.naturalWidth * k); c.height = Math.max(1, Math.round((bottom - top) * k));
    c.getContext('2d').drawImage(img, 0, top, img.naturalWidth, bottom - top, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.85);
  }
  async function aiReadTable(img) {
    if (aiPhotoOff()) return null;
    const k = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas'); c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
    let q = 0.9, image = c.toDataURL('image/jpeg', q);
    while (image.length > 1_800_000 && q > 0.4) { q -= 0.15; image = c.toDataURL('image/jpeg', q); }
    try {
      const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 60000);
      const res = await fetch('/api/records/read-table', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ image }), signal: ctl.signal });
      clearTimeout(timer);
      const body = await res.json().catch(() => ({}));
      if (res.status === 429) { setAiPhotoOff(); return null; }
      return res.ok && Array.isArray(body.rows) ? body.rows : null;
    } catch (e) { return null; }
  }
  // Read one picture → rows ready for the Bulk Add review.
  async function readRecordsPicture(file) {
    const img = await loadImageFile(file);
    const [ocr, ai] = await Promise.all([ocrTablePicture(img).catch(() => []), aiReadTable(img)]);
    const aiRows = (ai || []).map((r) => ({ block: String(r.block || '').replace(/\D/g, ''), name: String(r.name || '').trim(), parcels: Number(r.parcels) }));
    const used = new Set(); const rows = [];
    ocr.forEach((o) => {
      const il = fixIl(o.name); o.name = il.name; if (o.first) o.first.name = fixIl(o.first.name).name;
      let k = aiRows.findIndex((a, i) => !used.has(i) && a.block === o.block);
      if (k < 0) k = aiRows.findIndex((a, i) => !used.has(i) && sameName(a.name, o.name) && a.parcels === o.parcels);
      const a = k >= 0 ? aiRows[k] : null; if (k >= 0) used.add(k);
      const reads = [o, o.first, a].filter(Boolean);
      const who = (x) => x === a ? 'the AI' : x === o ? 'cell check' : 'first read';
      const issues = [];
      const diff = (field, same, fmt) => { const odd = reads.filter((x) => !same(x[field], o[field])); if (odd.length) issues.push(`${field === 'name' ? 'Name' : field === 'block' ? 'Block' : 'Parcels'}: read as ${[o, ...odd].map((x) => `${fmt(x[field])} (${who(x)})`).join(', ')}`); };
      diff('block', (x, y) => String(x) === String(y), (v) => v);
      diff('name', sameName, (v) => `“${v}”`);
      diff('parcels', (x, y) => Number(x) === Number(y), (v) => v);
      if (reads.length < 2) issues.push('Only read once — please check against the picture');
      if (il.changed && !(a && a.name === o.name)) issues.push(`Check capital I / small l in “${o.name}”`);
      if (o.parcels > 400) issues.push('Unusually high parcel count — please check');
      rows.push({ block: o.block, name: o.name, parcels: o.parcels, issues, snippet: rowSnippet(img, o.y0, o.y1), y: o.y0, checked: !issues.length, readings: reads.length });
    });
    aiRows.forEach((a, i) => {
      if (used.has(i) || !a.name || !a.block) return;
      rows.push({ block: a.block, name: a.name, parcels: Number.isFinite(a.parcels) ? a.parcels : 0, issues: ['Only the AI found this row — please check against the picture'], snippet: '', y: 1e9, checked: false, readings: 1 });
    });
    rows.sort((x, y) => x.y - y.y);
    // Block numbers run in order down the table - flag one that doesn't fit.
    rows.forEach((r, i) => {
      const n = Number(r.block), prev = i ? Number(rows[i - 1].block) : null, next = rows[i + 1] ? Number(rows[i + 1].block) : null;
      if (prev != null && next != null && !(n > prev && n < next) && next > prev) { r.issues.push(`Block ${r.block} is out of order (between ${prev} and ${next}) — please check`); r.checked = false; }
      else if (prev != null && next == null && n <= prev) { r.issues.push(`Block ${r.block} is out of order (after ${prev}) — please check`); r.checked = false; }
    });
    URL.revokeObjectURL(img.src);
    return { rows, twoReaders: !!ai };
  }
  function pictureRowToBulk(r) {
    const known = knownDriverFor(r.name);
    const issues = r.issues.slice();
    if (known && !known.exact) issues.push(`Matched to existing driver “${known.driver.name}” (picture says “${r.name}”)`);
    const company = activeDeliveryCompanies()[0];
    return {
      id: genId(), _new: true, _pic: true, _snippet: r.snippet, _reads: r.readings, _issues: issues, _checked: r.checked && (!known || known.exact), _newDriver: !known,
      block: r.block, driverName: known ? known.driver.name : r.name, vehicle: (known && VEHICLES.includes(known.driver.vehicleType)) ? known.driver.vehicleType : 'Car',
      companyName: company ? company.name : '', parcels: Number(r.parcels) || 0, bonus: 0, adjustment: 0, notes: '',
    };
  }
  async function addRecordsFromPictures(files) {
    files = [...files].filter((f) => f && (/^image\//.test(f.type) || /\.(png|jpe?g|webp|heic|gif|bmp)$/i.test(f.name || '')));
    if (!files.length) return;
    state.entryMode = 'bulk'; state.bulkBusy = true; state.bulkError = ''; state.bulkPicStatus = `Reading ${files.length} picture${files.length === 1 ? '' : 's'}…`; renderView();
    try {
      const existing = state.bulkRows || [];
      const blocks = new Set(existing.filter((r) => r._pic).map((r) => r.block + '|' + normName(r.driverName)));
      let added = 0, skipped = 0, two = true;
      for (let i = 0; i < files.length; i++) {
        state.bulkPicStatus = `Reading picture ${i + 1} of ${files.length}… (checking every row twice)`; renderView();
        const res = await readRecordsPicture(files[i]);
        if (!res.twoReaders) two = false;
        res.rows.forEach((r) => {
          const row = pictureRowToBulk(r); const key = row.block + '|' + normName(row.driverName);
          if (blocks.has(key)) { skipped++; return; } // same row on an overlapping screenshot
          blocks.add(key); existing.push(row); added++;
        });
      }
      state.bulkRows = existing;
      const flagged = existing.filter((r) => r._pic && r._issues && r._issues.length).length;
      if (!added && !skipped) state.bulkError = "Couldn't find any rows in that picture. Use a clear screenshot of the table.";
      else toast(`Read ${added} row${added === 1 ? '' : 's'}${skipped ? ` (${skipped} repeated row${skipped === 1 ? '' : 's'} skipped)` : ''}. ${flagged ? `${flagged} need a quick check — they're highlighted.` : two ? 'Every row matched on all three readings.' : 'Every row matched on both free readings.'}`, flagged ? 'err' : 'ok');
    } catch (e) { state.bulkError = e.message || 'Could not read that picture.'; }
    finally { state.bulkBusy = false; state.bulkPicStatus = ''; renderView(); }
  }

  async function photoWorker() {
    photoWorkers++;
    try {
      while (routeUi.photo) {
        const it = routeUi.photo.items.find((x) => x.status === 'queued');
        if (!it) break;
        it.status = 'reading'; it.error = ''; it.labels = []; it.ocr = false; photoRender();
        let usePhone = aiPhotoOff();
        if (!usePhone) {
          const results = await Promise.allSettled((it.tiles || []).map((t) => readPhotoTile(t, 1)));
          let limit = false;
          results.forEach((r) => {
            if (r.status === 'fulfilled') r.value.forEach((l) => it.labels.push(Object.assign({}, BLANK_LABEL, l)));
            else { it.error = r.reason && r.reason.message || 'Could not read this photo.'; if (/allowance|not switched on/i.test(it.error)) limit = true; }
          });
          if (limit && !it.labels.length) {
            if (!aiPhotoOff()) toast('The free AI allowance is used up for today — reading photos on this phone instead (free, a bit slower).', 'ok');
            setAiPhotoOff(); usePhone = true;
          }
        }
        if (usePhone) {
          it.ocr = true; it.error = '';
          try {
            for (const t of it.tiles || []) (await readTileOnPhone(t)).forEach((l) => it.labels.push(l));
            if (!it.labels.length) it.error = 'No address found in this photo. Try a clearer screenshot, or type the address.';
          } catch (e) { it.error = e.message; }
        }
        if (it.labels.length && !it.ocr) {
          await Promise.all(it.labels.map(verifyLabel));
          // Any address not in the official list? Have a second AI model read
          // the photo again and keep whichever reading is confirmed.
          const unsure = it.labels.filter((l) => l.verified === false || l.confidence === 'low');
          if (unsure.length && it.tiles && it.tiles.length) {
            it.status = 'checking'; photoRender();
            const again = await Promise.allSettled(it.tiles.map((t) => readPhotoTile(t, 2)));
            const second = [];
            again.forEach((r) => { if (r.status === 'fulfilled') r.value.forEach((l) => second.push(Object.assign({}, BLANK_LABEL, l))); });
            await Promise.all(second.map(verifyLabel));
            unsure.forEach((l) => {
              const idx = it.labels.indexOf(l);
              const k = labelKey(l);
              const alt = second.find((x) => x.verified && k && labelKey(x) === k) || (second.length === it.labels.length ? second[idx] : null);
              if (alt && alt.verified) it.labels[idx] = Object.assign({}, l, { address: alt.address, suburb: alt.suburb, postcode: alt.postcode, state: alt.state, verified: true, geo: alt.geo, confidence: 'medium', secondLook: true });
            });
          }
        }
        if (it.labels.length && it.ocr) await Promise.all(it.labels.map(verifyLabel));
        it.status = it.labels.length ? 'done' : 'error';
        if (it.labels.length) { it.error = ''; delete it.tiles; }
        photoRender();
      }
    } finally { photoWorkers--; if (!photoWorkers) photoRender(); }
  }
  function runPhotoQueue() {
    while (photoWorkers < PHOTO_WORKERS && routeUi.photo && routeUi.photo.items.some((x) => x.status === 'queued')) photoWorker();
  }
  // Notes carry the courier's stop number and any business name, e.g. "Stop 8-2 · Caddens Medical Centre".
  function labelNotes(l) {
    return [l.stop ? 'Stop ' + l.stop : '', l.place, l.notes].filter(Boolean).join(' · ');
  }
  function labelFullAddress(l) {
    const parts = [l.address];
    [l.suburb, l.state, l.postcode].forEach((v) => { if (v && !l.address.toLowerCase().includes(String(v).toLowerCase())) parts.push(v); });
    return parts.filter(Boolean).join(', ');
  }
  // The driver's usual Start/Finish choices, remembered on this phone.
  const routePrefsKey = () => 'uma.routePrefs.' + ((state.session && state.session.staffId) || '');
  function routePrefs() { try { return JSON.parse(localStorage.getItem(routePrefsKey()) || '{}') || {}; } catch (e) { return {}; } }
  function saveRoutePrefs(p) { try { localStorage.setItem(routePrefsKey(), JSON.stringify(p)); } catch (e) { /* private mode */ } }
  // "12 Smith St, Parramatta | Priya | 0400…" or tab-separated (from Excel).
  function parsePastedStops(text) {
    return String(text || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && /\d/.test(l) && /[a-z]{2}/i.test(l)).map((l) => {
      const cols = l.split(/\t|\s\|\s|\s{3,}/).map((c) => c.trim()).filter(Boolean);
      let address = cols.shift() || '', name = '', phone = '', notes = [];
      cols.forEach((c) => {
        if (!phone && /^(\+?61|0)[\d\s-]{8,}$/.test(c)) phone = c;
        else if (!name && /^[a-z][a-z' .-]{1,40}$/i.test(c)) name = c;
        else notes.push(c);
      });
      return [address, name, phone, notes.join(' · ')];
    });
  }
  function routeUploadCard() {
    const d = routeUi.draft;
    if (routeUi.busy) {
      return `<div class="card" style="text-align:center;padding:32px 20px;"><div class="route-spinner" aria-hidden="true"></div><p style="margin:12px 0 0;font-weight:600;">${esc(routeUi.busy)}</p></div>`;
    }
    if (!d) {
      return `
        <div class="card route-upload">
          <h2 style="margin:0 0 6px;">Plan today's route</h2>
          <p class="helptext" style="margin:0 0 16px;">Upload your run sheet (Excel .xlsx, CSV or PDF). We'll find every address, group parcels going to the same place, and put the stops in a short driving order. New addresses take about a second each the first time; saved ones are instant.</p>
          <label class="route-drop">
            <input type="file" accept=".xlsx,.csv,.pdf,text/csv,application/pdf,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" data-onchange="route-file">
            <span class="route-drop-title">Choose run sheet (Excel or PDF)</span>
            <span class="helptext">Excel, CSV or PDF · up to 300 stops</span>
          </label>
          <div class="route-or"><span>or</span></div>
          <p style="margin:0 0 10px;font-weight:600;">Snap the parcel labels</p>
          <p class="helptext" style="margin:0 0 10px;">AI reads the address from each label photo. Pick many photos at once.</p>
          ${photoInputs()}
          <div class="route-or"><span>or</span></div>
          <form data-onsubmit="route-paste" class="route-paste">
            <label class="field-label" for="routePasteList" style="font-weight:600;font-size:1rem;">Type or paste addresses</label>
            <p class="helptext" style="margin:2px 0 8px;">One stop per line. Pasting from Excel or WhatsApp is fine — extra columns (name, phone) are picked up.</p>
            <textarea id="routePasteList" name="list" rows="5" placeholder="12 Smith St, Parramatta NSW 2150&#10;3/45 George St, Penrith 2750 | Priya | 0400 111 222"></textarea>
            <button class="btn btn-primary" type="submit" style="margin-top:8px;">Use these addresses</button>
          </form>
        </div>`;
    }
    const stops = draftStops(d);
    const df = Object.assign({}, routePrefs(), d.form || {});
    const options = (key) => `<option value="-1">— not in file —</option>` + d.headers.map((h, i) => `<option value="${i}" ${d.map[key] === i ? 'selected' : ''}>${esc(h)}</option>`).join('');
    return `
      <div class="card">
        <h2 style="margin:0 0 4px;">${esc(d.fileName)}</h2>
        <p class="helptext" style="margin:0 0 16px;">${d.rows.length} rows · <strong>${stops.length} stops</strong>${stops.length < d.rows.length ? ' (parcels to the same address are grouped)' : ''}</p>
        <form data-onsubmit="route-plan">
          ${d.fixedMap ? '' : `<p class="eyebrow" style="margin:0 0 8px;">Match the columns</p>
          <div class="route-mapping">
            ${ROUTE_FIELDS.map(([key, label]) => `<div class="field"><label class="field-label">${label}${key === 'address' ? ' *' : ''}</label><select data-onchange="route-map" data-field="${key}">${options(key)}</select></div>`).join('')}
          </div>`}
          ${stops.length ? `<div class="table-wrap" style="margin:6px 0 16px;"><table class="data"><thead><tr><th>Address we'll look up</th><th>Recipient</th><th class="tnum">Parcels</th></tr></thead><tbody>${stops.slice(0, d.fixedMap ? 6 : 4).map((s) => `<tr><td>${esc(s.address)}</td><td>${esc(s.name)}</td><td class="tnum">${s.parcels}</td></tr>`).join('')}</tbody></table>${stops.length > (d.fixedMap ? 6 : 4) ? `<p class="helptext" style="margin:6px 0 0;">…and ${stops.length - (d.fixedMap ? 6 : 4)} more</p>` : ''}</div>` : '<p class="helptext" style="color:var(--red);">No addresses found — choose the column that holds the street address.</p>'}
          <p class="eyebrow" style="margin:0 0 8px;">Start and finish</p>
          <div class="field-row" style="margin-bottom:12px;">
            <div class="field"><label class="field-label">Start from</label><select name="startMode" data-onchange="route-start-mode"><option value="here">My current location</option><option value="address" ${df.startMode === 'address' ? 'selected' : ''}>An address (e.g. depot)</option></select></div>
            <div class="field"><label class="field-label">Finish</label><select name="finish" data-onchange="route-finish-mode"><option value="last">At the last stop</option><option value="return" ${df.finish === 'return' ? 'selected' : ''}>Back at the start</option><option value="address" ${df.finish === 'address' ? 'selected' : ''}>At an address I choose</option></select></div>
          </div>
          <div class="field" id="routeEndAddress" style="margin-bottom:12px;display:${df.finish === 'address' ? 'block' : 'none'};"><label class="field-label">Finish address</label><input type="text" name="endAddress" value="${esc(df.endAddress || state.settings.routeEndAddress || '')}" placeholder="e.g. home or the depot" autocomplete="off"></div>
          <div class="field" id="routeStartAddress" style="margin-bottom:12px;display:${df.startMode === 'address' ? 'block' : 'none'};"><label class="field-label">Start address</label><input type="text" name="startAddress" value="${esc(df.startAddress != null ? df.startAddress : (state.settings.routeDepotAddress || ''))}" placeholder="Depot address"></div>
          <div style="display:flex;gap:10px;flex-wrap:wrap;">
            <button class="btn btn-primary" type="submit" ${stops.length ? '' : 'disabled'}>Plan my route</button>
            <button class="btn" type="button" data-action="route-draft-clear">${d.fixedMap ? 'Start again' : 'Choose a different file'}</button>
          </div>
        </form>
      </div>`;
  }
  function viewDriverRoute() {
    const driverId = currentDriverId();
    const route = todaysRoute(driverId);
    const header = `<div class="view-header"><div><h1>Route</h1><div class="sub">${fmtDateHuman(todayStr())}</div></div></div>`;
    if (routeUi.photo && !routeUi.busy) return header + routePhotoReview();
    if (route && !routeUi.busy) return header + liveShareCard(route) + routeDetail(route, true);
    return header + routeUploadCard();
  }
  function viewRoutesAdmin() {
    const date = routeUi.adminDate || todayStr();
    const list = (state.routes || []).filter((r) => r.date === date && r.status !== 'archived');
    const viewing = routeUi.viewId ? (state.routes || []).find((r) => r.id === routeUi.viewId) : null;
    if (viewing) {
      return `
        <div class="view-header"><div><h1>${esc(viewing.driverName || 'Driver')}'s route</h1><div class="sub">${fmtDateHuman(viewing.date)} · updated ${viewing.updatedAt ? fmtTimeHuman(viewing.updatedAt) : '—'}</div></div>
          <div class="view-actions"><button class="btn" data-action="route-admin-back">All routes</button><button class="btn" data-action="route-admin-refresh">Refresh</button></div></div>
        ${routeDetail(viewing, false)}`;
    }
    return `
      <div class="view-header"><div><h1>Routes</h1><div class="sub">Drivers' planned routes and progress</div></div>
        <div class="view-actions"><button class="btn btn-primary" data-action="nav" data-route="live-map">Live map</button><input type="date" value="${date}" data-onchange="route-admin-date" aria-label="Date"><button class="btn" data-action="route-admin-refresh">Refresh</button></div></div>
      ${list.length ? `<div class="route-admin-grid">${list.map((r) => {
        const c = routeCounts(r); const pct = c.stops ? Math.round((c.done / c.stops) * 100) : 0;
        return `<div class="card route-admin-card">
          <div style="display:flex;justify-content:space-between;gap:10px;align-items:baseline;"><h3 style="margin:0;">${esc(r.driverName || 'Driver')}</h3><span class="helptext">${r.updatedAt ? 'Updated ' + fmtTimeHuman(r.updatedAt) : ''}</span></div>
          <p class="helptext" style="margin:4px 0 10px;">${c.stops} stops · ${c.parcels} parcels · ≈ ${r.distanceKm || 0} km${r.driveMin != null ? ' · ' + fmtDuration(r.driveMin) + ' driving' : ''}${(r.unmatched || []).length ? ` · <span style="color:var(--red);">${r.unmatched.length} not found</span>` : ''}</p>
          <div class="route-progress"><span style="width:${pct}%"></span></div>
          <p class="helptext" style="margin:8px 0 12px;">${c.done} of ${c.stops} stops done — ${c.delivered} delivered, ${c.failed} failed</p>
          <button class="btn btn-sm" data-action="route-admin-view" data-id="${r.id}">View route</button>
        </div>`;
      }).join('')}</div>` : `<div class="card empty-state"><p>No routes planned for ${fmtDateHuman(date)}.</p><p class="helptext">Drivers plan a route from the Route page on their phone by uploading their run sheet.</p></div>`}`;
  }

  // Saving changes
  // Puts a stop where it adds the least extra distance among stops still to do.
  function insertCheapest(route, stops, stop) {
    let bestAt = stops.length, bestCost = Infinity;
    for (let i = 0; i <= stops.length; i++) {
      if (i < stops.length && stops[i].status !== 'pending') continue;
      const prev = i === 0 ? route.start : stops[i - 1]; const next = stops[i];
      const cost = (prev ? kmBetween(prev, stop) : 0) + (next ? kmBetween(stop, next) : 0) - (prev && next ? kmBetween(prev, next) : 0);
      if (cost < bestCost) { bestCost = cost; bestAt = i; }
    }
    stops.splice(bestAt, 0, stop);
    return bestAt;
  }

  // New stops are first slotted into the nearest gap; then the stops still to
  // do are re-planned with the full optimiser (from the last finished stop,
  // keeping the chosen finish), so added stops never end up out of the way.
  // Routes the driver ordered by hand are left as they are.
  async function replanWithNew(route, stops) {
    if (route.orderedBy === 'manual') return { stops, replanned: false };
    const done = stops.filter((x) => x.status !== 'pending'); const pending = stops.filter((x) => x.status === 'pending');
    if (pending.length < 3) return { stops, replanned: false };
    try {
      const from = routeAnchor(route) || pending[0];
      const plan = await planStopOrder(from, pending, false, null, routeFinishPoint(route));
      return { stops: done.concat(plan.order.map((i) => pending[i])), replanned: true, source: plan.source };
    } catch (e) { return { stops, replanned: false }; }
  }
  const stopNumber = (stops, id) => stops.findIndex((x) => x.id === id) + 1;

  // Editing stops (Spoke-style)
  const metricsPatch = (m) => ({ stops: m.stops, distanceKm: m.distanceKm, driveMin: m.driveMin, returnLegSec: m.returnLegSec, geometry: m.geometry, metricsSource: m.metricsSource });
  async function applyStops(route, stops, extra) {
    const m = await routeMetrics(Object.assign({}, route, { stops }), routeAnchor(route));
    await saveRouteStops(route, Object.assign(metricsPatch(m), extra || {}));
  }
  function choiceGroup(name, options, value, labels) {
    return `<div class="seg-choice" role="radiogroup">${options.map((o, i) => `<label class="seg-option"><input type="radio" name="${name}" value="${esc(o)}" ${String(value || '') === String(o) ? 'checked' : ''}><span>${esc(labels ? labels[i] : (o || '—'))}</span></label>`).join('')}</div>`;
  }
  function routeStopEditModal(route, stop) {
    const p = stop.pkg || {};
    openModal(`
      <div class="modal-head"><h3>Edit stop</h3><button class="modal-close" data-action="modal-close" aria-label="Close">×</button></div>
      <form class="stop-edit" data-onsubmit="route-stop-save" data-route="${route.id}" data-stop="${stop.id}">
        <div class="field"><label class="field-label">Address</label><input type="text" name="address" value="${esc(stop.address)}" autocomplete="off"></div>
        <p class="helptext" style="margin:-4px 0 8px;">Change the address by typing and picking from the list. The pin moves when you save.</p>
        <div class="ai-actions" style="margin:0 0 12px;"><button class="btn btn-sm" type="button" data-action="route-ai-fix" data-route="${route.id}" data-kind="stop" data-stop="${stop.id}">Fix with AI</button><button class="btn btn-sm" type="button" data-action="route-pin-place" data-route="${route.id}" data-kind="stop" data-stop="${stop.id}">Adjust pin on map</button></div>
        <div class="field"><label class="field-label">Notes</label><textarea name="notes" rows="2" placeholder="Anything that helps with this stop">${esc(stop.notes || '')}</textarea></div>
        <div class="field"><label class="field-label">Access instructions</label><input type="text" name="access" value="${esc(stop.access || '')}" placeholder="Gate code, buzzer, where to leave it…"></div>
        <label class="check-row"><input type="checkbox" name="rememberAccess"> Remember for this address (shows next time)</label>

        <p class="eyebrow stop-edit-section">Recipient</p>
        <div class="field-row">
          <div class="field"><label class="field-label">Name</label><input type="text" name="name" value="${esc(stop.name || '')}"></div>
          <div class="field"><label class="field-label">Phone</label><input type="tel" name="phone" value="${esc(stop.phone || '')}"></div>
        </div>
        <div class="field"><label class="field-label">Email</label><input type="email" name="email" value="${esc(stop.email || '')}"></div>

        <p class="eyebrow stop-edit-section">Packages</p>
        <div class="pkg-count"><button class="btn" type="button" data-action="route-pkg-step" data-step="-1" aria-label="One less">−</button><input type="number" name="parcels" min="1" max="99" value="${Number(stop.parcels) || 1}" aria-label="Packages"><button class="btn" type="button" data-action="route-pkg-step" data-step="1" aria-label="One more">+</button><span class="helptext">packages</span></div>
        <div class="field"><label class="field-label">Package / barcode IDs</label><input type="text" name="refs" value="${esc((stop.refs || []).join(', '))}" placeholder="Separate with commas"></div>
        <p class="field-label" style="margin:10px 0 6px;">Package finder — where it is in the vehicle</p>
        <div class="pkg-finder">
          <span class="pkg-label">Size</span>${choiceGroup('pkgSize', [''].concat(PKG_SIZES), p.size)}
          <span class="pkg-label">Type</span>${choiceGroup('pkgType', [''].concat(PKG_TYPES), p.type)}
          <span class="pkg-label">Position</span>${choiceGroup('pkgPosition', [''].concat(PKG_POSITIONS), p.position)}
          <span class="pkg-label">Side</span>${choiceGroup('pkgSide', [''].concat(PKG_SIDES), p.side)}
          <span class="pkg-label">Shelf</span>${choiceGroup('pkgSurface', [''].concat(PKG_SURFACES), p.surface)}
        </div>
        <div class="field" style="margin-top:10px;"><label class="field-label">Package photo</label>
          ${stop.photoId ? `<button class="btn btn-sm" type="button" data-action="route-photo-view" data-photo="${esc(stop.photoId)}" style="margin-bottom:6px;">View current photo</button>` : ''}
          <input type="file" name="photo" accept="image/*" capture="environment"></div>

        <p class="eyebrow stop-edit-section">Stop setup</p>
        <p class="field-label" style="margin:0 0 6px;">Type</p>
        ${choiceGroup('stopType', ['delivery', 'pickup'], stop.stopType || 'delivery', ['Delivery', 'Pickup'])}
        <p class="field-label" style="margin:12px 0 6px;">Order</p>
        ${choiceGroup('placement', ['first', 'auto', 'last'], stop.placement || 'auto', ['First', 'Auto', 'Last'])}
        <div class="field-row" style="margin-top:12px;">
          <div class="field"><label class="field-label">Arrive after</label><input type="time" name="windowStart" value="${esc(stop.windowStart || '')}"></div>
          <div class="field"><label class="field-label">Arrive before</label><input type="time" name="windowEnd" value="${esc(stop.windowEnd || '')}"></div>
          <div class="field"><label class="field-label">Time at stop (min)</label><input type="number" name="serviceMin" min="0" max="240" value="${stop.serviceMin != null ? stop.serviceMin : ''}" placeholder="${STOP_SERVICE_SEC / 60}"></div>
        </div>
        <p class="helptext" style="margin:-4px 0 10px;">Leave times empty for Anytime.</p>
        <p class="field-label" style="margin:0 0 6px;">Colour</p>
        <div class="colour-choice">${STOP_COLOURS.map(([c, label]) => `<label class="colour-option" title="${label}"><input type="radio" name="colour" value="${c}" ${String(stop.colour || '') === c ? 'checked' : ''}><span style="${c ? `background:${c};` : ''}" class="${c ? '' : 'colour-auto'}">${c ? '' : 'Auto'}</span></label>`).join('')}</div>

        <div class="stop-edit-actions">
          <button class="btn btn-primary" type="submit">Save</button>
          <button class="btn" type="button" data-action="route-stop-duplicate" data-route="${route.id}" data-stop="${stop.id}">Duplicate stop</button>
          <button class="btn btn-danger" type="button" data-action="route-stop-remove" data-route="${route.id}" data-stop="${stop.id}">Remove stop</button>
        </div>
      </form>`);
  }
  function routeStopAddModal(route) {
    openModal(`
      <div class="modal-head"><h3>Add stop</h3><button class="modal-close" data-action="modal-close" aria-label="Close">×</button></div>
      <form class="stop-edit" data-onsubmit="route-stop-add-save" data-route="${route.id}">
        <div class="field"><label class="field-label">Address</label><input type="text" name="address" required autocomplete="off" placeholder="Start typing and pick from the list"></div>
        <div class="field-row">
          <div class="field"><label class="field-label">Recipient name</label><input type="text" name="name"></div>
          <div class="field"><label class="field-label">Phone</label><input type="tel" name="phone"></div>
        </div>
        <div class="field"><label class="field-label">Notes</label><input type="text" name="notes"></div>
        <div class="pkg-count"><button class="btn" type="button" data-action="route-pkg-step" data-step="-1" aria-label="One less">−</button><input type="number" name="parcels" min="1" max="99" value="1" aria-label="Packages"><button class="btn" type="button" data-action="route-pkg-step" data-step="1" aria-label="One more">+</button><span class="helptext">packages</span></div>
        <p class="field-label" style="margin:12px 0 6px;">Type</p>
        ${choiceGroup('stopType', ['delivery', 'pickup'], 'delivery', ['Delivery', 'Pickup'])}
        <div class="stop-edit-actions"><button class="btn btn-primary" type="submit">Add to route</button><button class="btn" type="button" data-action="modal-close">Cancel</button></div>
      </form>`);
  }
  async function lookupOne(input) {
    const address = String(input.value || '').trim();
    if (input.dataset.lat && input.dataset.lng) return { lat: Number(input.dataset.lat), lng: Number(input.dataset.lng), formatted: address, precision: 'house', partial: false };
    const [g] = await geocodeForRoute([address]);
    return g;
  }

  // Fixing a stop's location: AI chat + place pin
  // target = { route, kind: 'unmatched' | 'stop' | 'new', index?, stopId? }
  const aiFix = { target: null, original: '', messages: [], busy: false, pick: '', pickTouched: false };

  // AI helper on every page
  // Answers questions about the app and about what is on the user's screen
  // (it only sees the text of the page they are looking at), writes messages,
  // does quick sums, and can open a page or the stop-location fixer.
  const aiHelp = { messages: [], busy: false };
  function aiPageSnapshot() {
    const c = document.getElementById('content');
    const item = NAV.find((n) => n.id === state.route);
    let text = c ? c.innerText : '';
    // Typed-in form values aren't part of innerText.
    if (c) c.querySelectorAll('input[type=text], input[type=number], input[type=date], textarea, select').forEach((f) => {
      const v = f.tagName === 'SELECT' ? (f.options[f.selectedIndex] || {}).text : f.value;
      const label = f.getAttribute('aria-label') || f.name || f.placeholder || '';
      if (v && label && f.type !== 'password') text += `\n[${label}: ${v}]`;
    });
    return { name: item ? item.label : state.route, text: text.replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').slice(0, 7000) };
  }
  function aiAllowedPages() {
    const role = state.session && state.session.role;
    return NAV.filter((n) => VIEWS[n.id] && roleAllowed(n.id, role)).map((n) => n.id);
  }
  function aiHelpSuggestions() {
    const r = state.route;
    const list = ['What can I do on this page?', 'Summarise this page for me'];
    if (r === 'driver-route' || r === 'routes') list.unshift("Fix a stop's location");
    if (r === 'invoices') list.push('How do I download an invoice?');
    if (r === 'labour-log') list.push("Why can't I clock in?");
    if (r === 'entry' || r === 'records') list.push("What are today's totals?");
    return list.slice(0, 4);
  }
  function renderAiHelp() {
    openModal(`
      <div class="modal-head"><h3>Ask AI</h3><button class="modal-close" data-action="modal-close" aria-label="Close">×</button></div>
      <div class="ai-chat" id="aiHelpChat">
        ${aiHelp.messages.length ? '' : `<div class="ai-msg ai-bot">Hi! Ask me anything — how to do something here, what's on this page, a quick total, or a message to write. I can see this page (<strong>${esc(aiPageSnapshot().name || '')}</strong>).</div>
          <div class="ai-chips">${aiHelpSuggestions().map((q) => `<button class="btn btn-sm" data-action="ai-help-chip" data-q="${esc(q)}">${esc(q)}</button>`).join('')}</div>`}
        ${aiHelp.messages.map((m) => m.role === 'user' ? `<div class="ai-msg ai-user">${esc(m.content)}</div>`
          : `<div class="ai-msg ai-bot${m.error ? ' ai-error' : ''}">${esc(m.content)}${m.error ? `<div class="ai-chips"><button class="btn btn-sm" data-action="ai-help-retry">Try again</button></div>` : ''}${(m.actions || []).length ? `<div class="ai-chips">${m.actions.map((a, j) => `<button class="btn btn-sm ${a.done ? '' : 'btn-primary'}" data-action="ai-help-do" data-m="${aiHelp.messages.indexOf(m)}" data-a="${j}" ${a.done ? 'disabled' : ''}>${a.done ? '✓ ' : ''}${esc(aiActionLabel(a))}</button>`).join('')}</div>` : ''}</div>`).join('')}
        ${aiHelp.busy ? '<div class="ai-msg ai-bot ai-typing"><span></span><span></span><span></span></div>' : ''}
      </div>
      <form class="ai-input" data-onsubmit="ai-help-send">
        <input type="text" name="text" placeholder="Ask anything…" autocomplete="off" ${aiHelp.busy ? 'disabled' : ''} aria-label="Message">
        <button class="btn btn-primary" type="submit" ${aiHelp.busy ? 'disabled' : ''}>Send</button>
      </form>
      ${aiHelp.messages.length ? '<div class="ai-actions"><button class="btn btn-sm" data-action="ai-help-clear">New chat</button></div>' : ''}`, { wide: true });
    const box = document.getElementById('aiHelpChat'); if (box) box.scrollTop = box.scrollHeight;
  }
  // What the assistant may do on this screen (shown as buttons to confirm).
  function aiCurrentRoute() {
    const b = document.querySelector('#content [data-action="route-replan"]');
    return b ? (state.routes || []).find((r) => r.id === b.dataset.route) || null : null;
  }
  function aiCan() {
    const role = state.session && state.session.role;
    const can = ['open_page'];
    if (aiCurrentRoute()) can.push('add_stop', 'mark_stop', 'reoptimise', 'fix_location');
    if (role === 'driver') can.push('start_work', 'finish_work');
    if (role === 'labour') can.push('clock_in', 'clock_out');
    if (roleAllowed('drivers', role) && role !== 'driver') can.push('add_driver');
    return can;
  }
  function aiActionLabel(a) {
    const page = (id) => (NAV.find((n) => n.id === id) || {}).label || id;
    switch (a.do) {
      case 'open_page': return 'Open ' + page(a.page);
      case 'add_stop': return 'Add stop: ' + a.address;
      case 'mark_stop': return `Mark stop ${a.stop} ${a.result}`;
      case 'reoptimise': return 'Re-optimise the route';
      case 'fix_location': return a.stop ? `Fix stop ${a.stop}'s location` : "Fix a stop's location";
      case 'add_driver': return 'Add driver ' + a.name;
      case 'clock_in': return 'Clock me in';
      case 'clock_out': return 'Clock me out';
      case 'start_work': return 'Start work';
      case 'finish_work': return 'Fill in Finish work';
      default: return a.do;
    }
  }
  const waitFor = async (sel, ms) => { const end = Date.now() + (ms || 3000); while (Date.now() < end) { const el = document.querySelector(sel); if (el) return el; await sleep(80); } return null; };
  async function aiDoAction(a) {
    const route = aiCurrentRoute();
    const stopAt = (n) => route && route.stops[n - 1];
    const goTo = async (page, sel) => { if (state.route !== page) setRoute(page); return sel ? waitFor('#content ' + sel) : null; };
    closeModal();
    switch (a.do) {
      case 'open_page': if (aiAllowedPages().includes(a.page)) setRoute(a.page); return;
      case 'reoptimise': { const b = document.querySelector('#content [data-action="route-replan"]'); if (b) b.click(); return; }
      case 'mark_stop': {
        const st = stopAt(a.stop); if (!st) throw new Error(`There's no stop ${a.stop} on this route.`);
        if (st.status !== 'pending') throw new Error(`Stop ${a.stop} is already marked ${st.status}.`);
        if (a.result !== 'failed') { await markDelivered(route, st.id, null); renderView(); return; }
        const b = document.querySelector(`#content [data-action="route-stop-fail"][data-stop="${st.id}"]`);
        if (!b) throw new Error(`Couldn't find stop ${a.stop} on screen.`);
        b.click();
        if (a.result === 'failed' && a.reason) { const note = await waitFor('#modal-root form input[name="note"]'); if (note) note.value = a.reason; }
        return;
      }
      case 'add_stop': {
        const b = document.querySelector('#content [data-action="route-stop-add"]'); if (!b) throw new Error('Open your route first.');
        b.click();
        const f = await waitFor('#modal-root form[data-onsubmit="route-stop-add-save"]'); if (!f) return;
        ['address', 'name', 'phone', 'notes'].forEach((k) => { if (a[k] && f.elements[k]) f.elements[k].value = a[k]; });
        toast('Check the details and press Add to route.', 'ok');
        return;
      }
      case 'fix_location': {
        const st = a.stop ? stopAt(a.stop) : null;
        const el = document.createElement('button');
        Object.assign(el.dataset, st ? { route: route.id, kind: 'stop', stop: st.id } : { route: route ? route.id : '', kind: 'new' });
        ACTIONS['route-ai-fix'](el);
        return;
      }
      case 'add_driver': {
        driverModal(null);
        const f = await waitFor('#modal-root form[data-onsubmit="driver-save"]'); if (!f) return;
        f.elements.name.value = a.name;
        const v = [...f.elements.vehicleType.options].find((o) => o.value.toLowerCase() === String(a.vehicle || '').toLowerCase()); if (v) f.elements.vehicleType.value = v.value;
        toast('Check the details and press Save.', 'ok');
        return;
      }
      case 'clock_in': case 'clock_out': {
        const f = await goTo('labour-log', `form[data-onsubmit="labour-${a.do === 'clock_in' ? 'clock-in' : 'clock-out'}"]`);
        if (!f) throw new Error(a.do === 'clock_in' ? "You can't clock in right now (already clocked in, or no shift today)." : "You're not clocked in.");
        f.requestSubmit(); return;
      }
      case 'start_work': {
        const f = await goTo('driver-submit', 'form[data-onsubmit="driver-start-work"]');
        if (!f) throw new Error('Finish your current work first, then start a new one.');
        f.requestSubmit(); return;
      }
      case 'finish_work': {
        const f = await goTo('driver-submit', 'form[data-onsubmit="driver-finish-work"]');
        if (!f) throw new Error("You haven't started work yet.");
        if (a.delivered) f.elements.delivered.value = a.delivered;
        if (f.elements.failed && a.failed != null) f.elements.failed.value = a.failed;
        f.scrollIntoView({ block: 'center' }); toast('Check the counts, add the screenshot if needed, and press Finish.', 'ok');
        return;
      }
      default: throw new Error("I can't do that one yet.");
    }
  }
  async function aiHelpAsk(text) {
    if (/^fix a stop'?s location$/i.test(text.trim())) { aiHelpFix(); return; }
    aiHelp.messages.push({ role: 'user', content: text });
    aiHelp.busy = true; renderAiHelp();
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 45000);
    try {
      const res = await fetch('/api/ai/chat', { method: 'POST', credentials: 'same-origin', signal: ctl.signal, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ page: aiPageSnapshot(), pages: aiAllowedPages(), can: aiCan(), messages: aiHelp.messages.filter((m) => !m.error).map((m) => ({ role: m.role, content: m.content })) }) });
      let body = {}; try { body = await res.json(); } catch (e) {}
      if (!res.ok) throw new Error(body.error || (res.status >= 500 ? 'The AI helper is busy right now.' : 'The AI helper could not answer.'));
      const actions = (body.actions || []).filter((a) => !(a.do === 'open_page' && a.page === state.route));
      aiHelp.messages.push({ role: 'assistant', content: body.reply || 'Done.', actions });
    } catch (e) {
      aiHelp.messages.push({ role: 'assistant', error: true, content: e.name === 'AbortError' ? 'No answer after 45 seconds — the AI service is slow right now.' : (e.message || 'Something went wrong.'), retry: text });
    } finally { clearTimeout(timer); }
    aiHelp.busy = false;
    if (document.getElementById('aiHelpChat')) renderAiHelp();
  }
  function aiHelpFix() {
    const btn = document.querySelector('#content [data-action="route-ai-fix"][data-kind="new"]');
    if (btn) { closeModal(); btn.click(); return; }
    const page = isDriverRole() ? 'driver-route' : 'routes';
    aiHelp.messages.push({ role: 'assistant', content: isDriverRole() ? 'Open your Route first (plan it if you haven\'t yet), then I can fix any stop\'s location.' : 'Stop locations are fixed from the driver\'s route. Open Routes to see them.', actions: [{ do: 'open_page', page }] });
    renderAiHelp();
  }
  function fixTargetFrom(el) {
    return { route: el.dataset.route, kind: el.dataset.kind, index: el.dataset.index != null ? Number(el.dataset.index) : null, stopId: el.dataset.stop || null };
  }
  function fixTargetInfo(t) {
    const route = state.routes.find((r) => r.id === t.route);
    if (!route) return {};
    if (t.kind === 'unmatched') return { route, item: (route.unmatched || [])[t.index] };
    if (t.kind === 'stop') return { route, item: route.stops.find((x) => x.id === t.stopId) };
    return { route, item: null };
  }
  // Puts the stop at the chosen point, re-plans times and remembers the
  // point for this address so it is found automatically next time.
  async function applyFixedLocation(t, loc, newAddress) {
    const { route, item } = fixTargetInfo(t);
    if (!route) return;
    const stops = route.stops.slice(); let unmatched = (route.unmatched || []).slice(); let at = -1;
    const pos = { lat: Number(loc.lat), lng: Number(loc.lng), formatted: loc.formatted || '', precision: loc.precision || 'confirmed', partial: !!loc.partial };
    if (t.kind === 'unmatched' && item) {
      const stop = Object.assign({}, item, pos, { id: 's' + genId(), status: 'pending', reason: '', doneAt: null });
      delete stop.error;
      at = insertCheapest(route, stops, stop); var newId = stop.id;
      unmatched = unmatched.filter((_, i) => i !== t.index);
    } else if (t.kind === 'stop' && item) {
      const i = stops.findIndex((x) => x.id === item.id);
      stops[i] = Object.assign({}, item, pos);
    } else {
      const stop = { id: 's' + genId(), address: newAddress || loc.formatted, name: '', phone: '', email: '', notes: '', access: '', refs: [], parcels: 1,
        stopType: 'delivery', placement: 'auto', status: 'pending', reason: '', doneAt: null };
      Object.assign(stop, pos);
      at = insertCheapest(route, stops, stop); var newId = stop.id;
    }
    let finalStops = stops;
    if (t.kind !== 'stop') { const r = await replanWithNew(route, stops); finalStops = r.stops; at = stopNumber(finalStops, newId) - 1; }
    await applyStops(route, finalStops, { unmatched });
    const remember = item ? item.address : (newAddress || '');
    if (remember && !pos.partial) {
      fetch('/api/route/geocache', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items: [{ address: remember, lat: pos.lat, lng: pos.lng, formatted: pos.formatted || remember, precision: pos.precision, partial: false, replace: true, confirmed: true }] }) }).catch(() => {});
    }
    closeModal(); renderView();
    toast(t.kind === 'stop' ? 'Location updated.' : `Added as stop ${at + 1}.`, 'ok');
  }
  function candidateCard(c, i, mi) {
    const info = [c.km != null ? c.km.toFixed(1) + ' km from your start' : '', c.note || ''].filter(Boolean).join(' · ');
    return `<div class="ai-match${c.approx ? ' is-approx' : ''}">
      <span class="ai-match-addr">${esc(c.label)}</span>
      ${info ? `<span class="helptext">${esc(info)}</span>` : ''}
      <span class="ai-match-btns">
        <button class="btn btn-sm ${c.approx ? '' : 'btn-primary'}" data-action="ai-fix-use" data-m="${mi}" data-c="${i}">Use this</button>
        <button class="btn btn-sm ${c.approx ? 'btn-primary' : ''}" data-action="ai-fix-pin" data-m="${mi}" data-c="${i}">${c.approx ? 'Check pin on map' : 'See on map'}</button>
      </span>
    </div>`;
  }
  // In the general "Fix a location" chat the driver picks (or we guess)
  // which stop is being fixed, so a match moves that stop instead of adding one.
  function aiTarget() {
    const t = aiFix.target; if (!t || t.kind !== 'new' || !aiFix.pick || aiFix.pick === 'new') return t;
    const [k, v] = aiFix.pick.split(':');
    return k === 'stop' ? { route: t.route, kind: 'stop', stopId: v, index: null } : { route: t.route, kind: 'unmatched', index: Number(v), stopId: null };
  }
  const ST_WORDS = new Set(['road', 'rd', 'street', 'st', 'avenue', 'ave', 'drive', 'dr', 'crescent', 'cres', 'place', 'pl', 'court', 'ct', 'parade', 'pde', 'highway', 'hwy', 'lane', 'close', 'circuit', 'cct', 'way', 'nsw', 'vic', 'qld', 'unit', 'shop', 'the', 'and']);
  function addrTokens(a) {
    const n = String(a || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
    const nums = n.match(/\b\d+\b/g) || [];
    return { nums: new Set(nums), words: new Set(n.split(' ').filter((w) => w.length > 2 && !/^\d/.test(w) && !ST_WORDS.has(w))) };
  }
  function guessFixPick(route, texts) {
    let best = '', bestScore = 0;
    const items = [...(route.unmatched || []).map((u, i) => ['unmatched:' + i, u.address]), ...route.stops.map((x) => ['stop:' + x.id, x.address])];
    texts.filter(Boolean).forEach((txt) => {
      const a = addrTokens(txt);
      items.forEach(([key, addr]) => {
        const b = addrTokens(addr);
        const numHit = [...a.nums].some((n) => b.nums.has(n));
        const words = [...a.words].filter((w) => b.words.has(w)).length;
        const score = (numHit ? 2 : 0) + words;
        if (words && score > bestScore && (numHit || words >= 2)) { best = key; bestScore = score; }
      });
    });
    return best;
  }
  function aiFixPickReady(allowNew) {
    if (aiFix.target.kind !== 'new' || aiFix.pick || allowNew) return true;
    toast('Choose which stop this is for first (at the top).', 'err');
    const sel = document.getElementById('aiPick'); if (sel) { sel.focus(); sel.scrollIntoView({ block: 'center' }); }
    return false;
  }
  function renderAiFix() {
    const t = aiFix.target; const { route, item } = fixTargetInfo(t);
    const picker = t.kind === 'new' && route ? `
      <div class="field ai-pick" style="margin:0 0 10px;"><label class="field-label" for="aiPick">Which stop is this for?</label>
        <select id="aiPick" data-onchange="ai-fix-pick">
          <option value="">— Choose the stop to fix —</option>
          ${(route.unmatched || []).map((u, i) => `<option value="unmatched:${i}" ${aiFix.pick === 'unmatched:' + i ? 'selected' : ''}>Not found: ${esc(u.address)}</option>`).join('')}
          ${route.stops.map((x, i) => `<option value="stop:${x.id}" ${aiFix.pick === 'stop:' + x.id ? 'selected' : ''}>Stop ${i + 1}: ${esc(x.address)}</option>`).join('')}
          <option value="new" ${aiFix.pick === 'new' ? 'selected' : ''}>+ Add as a new stop</option>
        </select></div>` : '';
    openModal(`
      <div class="modal-head"><h3>Fix address with AI</h3><button class="modal-close" data-action="modal-close" aria-label="Close">×</button></div>
      ${item ? `<p class="helptext" style="margin:0 0 10px;">Stop: <strong>${esc(item.address)}</strong>${item.name ? ' · ' + esc(item.name) : ''}</p>` : ''}
      ${picker}
      <div class="ai-chat" id="aiChat">
        ${aiFix.messages.map((m, mi) => m.role === 'user'
          ? `<div class="ai-msg ai-user">${esc(m.content)}</div>`
          : `<div class="ai-msg ai-bot">${esc(m.content)}${m.matches ? (m.matches.length ? `<div class="ai-matches">${m.matches.map((c, i) => candidateCard(c, i, mi)).join('')}</div>` : '<p class="helptext" style="margin:8px 0 0;">No map match found near you for that. Add the suburb or postcode, or place the pin yourself.</p>') : ''}</div>`).join('')}
        ${aiFix.busy ? '<div class="ai-msg ai-bot ai-typing"><span></span><span></span><span></span></div>' : ''}
      </div>
      <form class="ai-input" data-onsubmit="ai-fix-send">
        <input type="text" name="text" placeholder="Type the address or a correction…" autocomplete="off" ${aiFix.busy ? 'disabled' : ''} aria-label="Message">
        <button class="btn btn-primary" type="submit" ${aiFix.busy ? 'disabled' : ''}>Send</button>
      </form>
      <div class="ai-actions">
        <button class="btn btn-sm" data-action="ai-fix-pin-free">Place pin on map</button>
        <button class="btn btn-sm" data-action="ai-fix-here">I'm at this address now</button>
      </div>`, { wide: true });
    const box = document.getElementById('aiChat'); if (box) box.scrollTop = box.scrollHeight;
    const inp = document.querySelector('.ai-input input'); if (inp && !aiFix.busy) inp.focus();
  }
  async function mapMatchesFor(cands) {
    const out = []; const seen = new Set();
    for (const c of cands) {
      const q = [c.address, [c.suburb, c.state, c.postcode].filter(Boolean).join(' ')].filter(Boolean).join(', ');
      const su = splitUnit(c.address || '');
      const h = splitHouse(su.rest);
      const withUnit = (f) => (su.unit ? `${su.unit}/` : '') + f;
      // Official NSW address list first: exact house points.
      if (h.num && (c.suburb || c.postcode) && inNswArea(c.state)) {
        const n = await nswLookup(h.num, h.letter, h.name, c.suburb, c.postcode);
        if (n && !seen.has(withUnit(n.formatted))) {
          seen.add(withUnit(n.formatted));
          out.push({ label: withUnit(n.formatted), lat: n.lat, lng: n.lng, approx: !!n.partial, note: n.partial ? `exact number not listed — pin at the ${n.estimate}` : 'found in the NSW address list', km: geoArea ? kmBetween(geoArea, n) : null, typed: q, nsw: true });
          if (!n.partial) continue;
        }
      }
      let feats = await photonSearch(q, { suburb: c.suburb, postcode: c.postcode });
      if (!feats.length) feats = await photonSearch(q, {});
      if (h.num && inNswArea(c.state)) {
        // Suburb was missing/wrong: use the suburb the free map found.
        let hitNsw = false;
        for (const f of feats.slice(0, 2)) {
          const p = f.properties || {}; const sub = p.locality || p.district || p.city || '';
          if (!sub && !p.postcode) continue;
          const n = await nswLookup(h.num, h.letter, h.name, sub, p.postcode);
          if (n && !n.partial) {
            hitNsw = true;
            if (!seen.has(withUnit(n.formatted))) { seen.add(withUnit(n.formatted)); out.push({ label: withUnit(n.formatted), lat: n.lat, lng: n.lng, approx: false, note: 'found in the NSW address list', km: geoArea ? kmBetween(geoArea, n) : null, typed: q, nsw: true }); }
          }
        }
        if (hitNsw) continue;
      }
      for (const f of feats.slice(0, 3)) {
        const p = f.properties || {}; let [lng, lat] = f.geometry.coordinates;
        let label = addrLabel(p); let approx = !p.housenumber; let note = '';
        if (approx && h.num && p.street) {
          // Keep the driver's house number; place it from neighbouring houses.
          label = addrLabel(Object.assign({}, p, { housenumber: h.num + h.letter }));
          const est = await estimateHouse(p.street, h.num, { lat, lng });
          if (est) { lat = est.lat; lng = est.lng; approx = est.how !== 'house'; note = est.how === 'house' ? '' : `estimated ${est.note}`; }
          else note = `No. ${h.num} isn't on the free map — pin is on the street`;
        } else if (approx) note = 'street only — check the house number';
        if (!label || seen.has(label)) continue; seen.add(label);
        out.push({ label, lat, lng, approx, note, km: geoArea ? kmBetween(geoArea, { lat, lng }) : null, typed: q });
      }
      if (!feats.length) {
        try {
          const hit = await osmSearch({ q });
          if (hit && !seen.has(q)) { seen.add(q); const r = osmResult(hit, q); out.push({ label: q, lat: r.lat, lng: r.lng, approx: r.partial, note: r.partial ? 'approximate — check the pin' : '', km: geoArea ? kmBetween(geoArea, r) : null, typed: q }); }
        } catch (e) { /* busy: skip */ }
      }
    }
    return out.slice(0, 6);
  }
  const REJECT_RE = /\b(not (this|that|it|right|correct|the one)|wrong|incorrect|nope|isn'?t (it|right|correct)|no,? (that|this|it))\b|^no\b/i;
  async function aiFixAsk(text) {
    aiFix.rejected = aiFix.rejected || new Set();
    // "Not this one": don't offer the same places again.
    const rejecting = REJECT_RE.test(text.trim()) && text.length < 80;
    if (rejecting) {
      const lastBot = [...aiFix.messages].reverse().find((m) => m.role === 'assistant' && m.matches && m.matches.length);
      if (lastBot) lastBot.matches.forEach((x) => aiFix.rejected.add(x.label));
    }
    aiFix.messages.push({ role: 'user', content: text });
    aiFix.busy = true; renderAiFix();
    const { route } = fixTargetInfo(aiFix.target);
    geoArea = areaFromRoute(route);
    const areaText = route && route.stops.length ? [...new Set(route.stops.map((x) => (x.parts && x.parts.suburb) || '').filter(Boolean))].slice(0, 4).join(', ') : '';
    try {
      const res = await fetch('/api/route/ai-address', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ area: areaText, original: aiFix.original || '', rejected: [...aiFix.rejected].slice(0, 10),
          messages: aiFix.messages.map((m) => ({ role: m.role, content: m.content + (m.matches && m.matches.length ? '\n[Matches shown: ' + m.matches.map((x) => x.label).join('; ') + ']' : '') })) }) });
      let body = {}; try { body = await res.json(); } catch (e) {}
      if (!res.ok) throw new Error(body.error || 'The AI helper could not answer just now.');
      const matches = (await mapMatchesFor(body.candidates || [])).filter((x) => !aiFix.rejected.has(x.label));
      let reply = body.reply || 'Here is what I found:';
      if (!matches.length && aiFix.rejected.size) {
        reply = "I couldn't find another match in the NSW address list or the free maps. Tell me something else about it (building name, nearby street, or the suburb), or tap \"Place pin on map\" and put it on the right building — it's remembered after that.";
      }
      // Be straight about it when the map only knows the street.
      if (matches.length && matches.every((x) => x.approx)) {
        const best = matches[0];
        reply = /estimated/.test(best.note || '')
          ? `The free map knows this street but not that exact house, so I've estimated the spot (${best.note.replace(/^estimated /, '')}). Tap "Check pin on map" to drag it onto the right house — it's remembered after that.`
          : `The free map knows the street but not the house number, so the pin would sit somewhere on the street. Tap "Check pin on map" and drag it onto the right house — it's remembered after that.`;
      }
      aiFix.messages.push({ role: 'assistant', content: reply, matches });
      if (aiFix.target.kind === 'new' && !aiFix.pickTouched && route) {
        const g = guessFixPick(route, [text, ...(body.candidates || []).map((c) => c.address)]);
        if (g) aiFix.pick = g;
      }
    } catch (e) {
      aiFix.messages.push({ role: 'assistant', content: e.message + ' You can still place the pin on the map.', matches: null });
    }
    aiFix.busy = false;
    if (document.getElementById('aiChat')) renderAiFix();
  }
  async function openPinPicker(t, opts) {
    opts = opts || {};
    const { route, item } = fixTargetInfo(t);
    const startAt = opts.start || (item && Number.isFinite(item.lat) ? item : areaFromRoute(route) || { lat: -33.87, lng: 151.21 });
    pinState.label = opts.label || '';
    openModal(`
      <div class="modal-head"><h3>Place the pin</h3><button class="modal-close" data-action="modal-close" aria-label="Close">×</button></div>
      <p class="helptext" style="margin:0 0 8px;">${opts.label || item ? `<strong>${esc(opts.label || item.address)}</strong> — ` : ''}${opts.note ? esc(opts.note) + '. ' : ''}drag the pin (or tap the map) to the right house. It's remembered for next time.</p>
      <div id="pinMap" class="pin-map"></div>
      ${t.kind === 'new' ? `<div class="field" style="margin-top:10px;"><label class="field-label">Address for this stop</label><input type="text" id="pinNewAddress" value="${esc(opts.label || '')}" placeholder="e.g. 3 Mersey Crescent, Schofields"></div>` : ''}
      <div class="ai-actions">
        <button class="btn" data-action="pin-here">Move pin to where I am</button>
        <button class="btn btn-primary" data-action="pin-save" data-route="${t.route}" data-kind="${t.kind}" ${t.index != null ? `data-index="${t.index}"` : ''} ${t.stopId ? `data-stop="${t.stopId}"` : ''}>Save pin</button>
      </div>`, { wide: true });
    let L; try { L = await loadLeaflet(); } catch (e) { toast('Map could not load.', 'err'); return; }
    const el = document.getElementById('pinMap'); if (!el) return;
    const map = L.map(el).setView([startAt.lat, startAt.lng], opts.start || (item && Number.isFinite(item.lat)) ? 18 : 13);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' }).addTo(map);
    const marker = L.marker([startAt.lat, startAt.lng], { draggable: true, icon: L.divIcon({ className: 'route-pin is-next', html: '<span>★</span>', iconSize: [30, 30] }) }).addTo(map);
    map.on('click', (e) => marker.setLatLng(e.latlng));
    pinState.marker = marker; pinState.map = map;
    setTimeout(() => map.invalidateSize(), 150);
  }
  const pinState = { marker: null, map: null, label: '' };
  async function saveRouteStops(route, patch) {
    Object.assign(route, patch, { updatedAt: new Date().toISOString() });
    await state.db.doc('routes/' + route.id).update(Object.assign({}, patch, { updatedAt: route.updatedAt }));
    if (patch && patch.stops && (patch.stops || []).some((x) => x.status !== 'pending')) liveAfterStop(route);
  }
  async function planRoute(form) {
    const d = routeUi.draft; if (!d) return;
    const fd = new FormData(form);
    const stops = draftStops(d);
    if (!stops.length) { toast('No addresses to plan.', 'err'); return; }
    if (stops.length > 300) { toast(`That's ${stops.length} stops — the limit is 300 per route. Split the file and try again.`, 'err'); return; }
    const startMode = fd.get('startMode'); const returnToStart = fd.get('finish') === 'return';
    const startAddress = String(fd.get('startAddress') || '').trim();
    if (startMode === 'address' && !startAddress) { toast('Enter the start address.', 'err'); return; }
    const finishAtAddress = fd.get('finish') === 'address';
    const endAddress = String(fd.get('endAddress') || '').trim();
    if (finishAtAddress && !endAddress) { toast('Enter the finish address.', 'err'); return; }
    saveRoutePrefs({ startMode, finish: String(fd.get('finish') || 'last'), startAddress, endAddress });
    const driverId = currentDriverId();
    const driver = state.drivers.find((x) => x.id === driverId);
    try {
      let start = null;
      if (startMode === 'here') {
        routeUi.busy = 'Getting your location…'; renderView();
        try { const pos = await getCurrentPosition(); start = { label: 'My location', lat: pos.lat, lng: pos.lng }; }
        catch (e) { routeUi.busy = ''; renderView(); toast(e.message + ' Or choose "An address" as the start.', 'err'); return; }
      }
      if (startMode === 'address') {
        routeUi.busy = 'Finding the start address…'; renderView();
        geoArea = null;
        const [sg] = await geocodeForRoute([startAddress]);
        if (!sg || sg.error) { routeUi.busy = ''; renderView(); toast('Start address: ' + ((sg && sg.error) || 'not found') + '. Try "My current location" instead.', 'err'); return; }
        start = { label: startAddress, lat: sg.lat, lng: sg.lng };
      }
      geoArea = { lat: start.lat, lng: start.lng };
      let end = null;
      if (finishAtAddress) {
        routeUi.busy = 'Finding the finish address…'; renderView();
        const [eg] = await geocodeForRoute([endAddress]);
        if (!eg || eg.error) { routeUi.busy = ''; renderView(); toast('Finish address: ' + ((eg && eg.error) || 'not found') + '. Check it, or choose a different finish.', 'err'); return; }
        end = { label: endAddress, lat: eg.lat, lng: eg.lng };
      }
      routeUi.busy = `Finding ${stops.length} addresses…`; renderView();
      const lookups = await geocodeForRoute(stops.map((s) => s.address), (done, total, left) => {
        routeUi.busy = `Finding addresses… ${done} of ${total}` + (left > 3 ? ` (about ${Math.ceil(left * 1.1)} seconds left — saved addresses are instant next time)` : '');
        const p = document.querySelector('.route-spinner + p'); if (p) p.textContent = routeUi.busy;
      }, stops.map((s) => s.parts));
      const found = [], unmatched = [];
      stops.forEach((s, i) => {
        const g = lookups[i];
        if (g && !g.error) found.push(Object.assign({}, s, { lat: g.lat, lng: g.lng, formatted: g.formatted, precision: g.precision, partial: g.partial, access: s.access || g.access || '' }));
        else unmatched.push(Object.assign({}, s, { error: g ? g.error : 'Not found' }));
      });
      // Anything still far from the rest of the route is probably the wrong place.
      if (found.length >= 4) {
        const mid = (arr) => arr.slice().sort((a, b) => a - b)[Math.floor(arr.length / 2)];
        const centre = { lat: mid(found.map((x) => x.lat)), lng: mid(found.map((x) => x.lng)) };
        const typical = mid(found.map((x) => kmBetween(centre, x)));
        const limit = Math.max(30, typical * 4);
        for (let i = found.length - 1; i >= 0; i--) {
          const km = kmBetween(centre, found[i]);
          if (km > limit) { const f = found.splice(i, 1)[0]; unmatched.push(Object.assign({}, f, { error: `Looks far away (${Math.round(km)} km from your other stops) — check` })); }
        }
      }
      if (!found.length) { routeUi.busy = ''; renderView(); toast(unmatched.length ? unmatched[0].error + ' — check the address column is right.' : 'No addresses found.', 'err'); return; }
      routeUi.busy = 'Checking real driving times between stops…'; renderView();
      const plan = await planStopOrder(start, found, returnToStart, (done, total) => {
        const p = document.querySelector('.route-spinner + p'); if (p) p.textContent = `Checking real driving times… ${done} of ${total}`;
      }, end);
      routeUi.busy = 'Putting stops in the best order…'; renderView();
      const ordered = plan.order.map((idx, i) => Object.assign({}, found[idx], { id: 's' + (i + 1) + '_' + genId().slice(0, 6), status: 'pending', reason: '', doneAt: null }));
      const metrics = await routeMetrics({ stops: ordered, start, returnToStart, end }, start);
      const nowIso = new Date().toISOString();
      const doc = {
        driverId, driverName: driver ? driver.name : (state.session.name || ''), date: todayStr(), status: 'active',
        fileName: d.fileName, start, returnToStart, end, unmatched, orderedBy: plan.source,
        stops: metrics.stops, distanceKm: metrics.distanceKm, driveMin: metrics.driveMin, returnLegSec: metrics.returnLegSec,
        geometry: metrics.geometry, metricsSource: metrics.metricsSource, createdAt: nowIso, updatedAt: nowIso,
      };
      const ref = await state.db.collection('routes').add(doc);
      state.routes = state.routes || [];
      state.routes.unshift(Object.assign({ id: ref.id }, doc));
      routeUi.draft = null; routeUi.busy = '';
      renderView();
      toast(`Route ready: ${ordered.length} stops${unmatched.length ? `, ${unmatched.length} need checking` : ''}.`, unmatched.length ? 'err' : 'ok');
    } catch (e) {
      console.error('Route planning failed', e);
      routeUi.busy = ''; renderView(); toast(e.message || 'Could not plan the route.', 'err');
    }
  }

  function renderView() {
    let base = String(state.route || '').split('/')[0];
    // Pages that were folded into others; old links and bookmarks still land somewhere sensible.
    const moved = MOVED_ROUTES;
    if (moved[base]) {
      if (base === 'driver-assignments') blocksUi.tab = 'assign';
      if (base === 'driver-performance') summaryUi.tab = 'deliveries';
      base = moved[base]; state.route = base;
    }
    let route = VIEWS[base] ? base : 'dashboard';
    const role = state.session ? state.session.role : null;
    if (!roleAllowed(route, role)) { route = homeRoute(role); state.route = route; }
    else if (route !== base) state.route = route;
    const fab = document.getElementById('aiFab'); if (fab) fab.hidden = !state.session;
    document.getElementById('content').innerHTML = VIEWS[route]();
    hideViewOnlyButtons(document.getElementById('content'));
    document.querySelectorAll('.bell-count').forEach((el) => { el.textContent = String(notifUi.unread); el.hidden = !notifUi.unread; });
    if (route === 'driver-route' || route === 'routes') saveRouteDraftSoon();
    if (document.getElementById('routeMap')) initRouteMap(); else if (routeMap) { try { routeMap.remove(); } catch (e) {} routeMap = null; }
    if (document.getElementById('liveMap')) initLiveMap(); else if (liveUi.map) liveTeardown();
    const topbarTitle = document.getElementById('topbar-title');
    if (topbarTitle) { const item = NAV.find((n) => n.id === route); topbarTitle.textContent = item ? item.label : ''; }
  }

  // Global action handlers

  // Local smart parser for bulk daily entries. This works on a normal static
  // deployment without exposing an AI API key in the browser. When the original
  // embedded AI provider is available, the action below still uses it first.
  function parseBulkTextLocally(rawText) {
    const companies = activeDeliveryCompanies();
    const knownDrivers = activeDrivers().map((d) => d.name).sort((a, b) => b.length - a.length);
    const lines = String(rawText || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (!lines.length) return [];

    const splitCells = (line, delimiter) => {
      // Practical CSV/TSV parser with support for quoted cells.
      const out = []; let cell = ''; let quoted = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"' && line[i + 1] === '"' && quoted) { cell += '"'; i++; }
        else if (ch === '"') quoted = !quoted;
        else if (ch === delimiter && !quoted) { out.push(cell.trim()); cell = ''; }
        else cell += ch;
      }
      out.push(cell.trim());
      return out;
    };
    const norm = (v) => String(v || '').trim().toLowerCase().replace(/[ _-]+/g, ' ');
    const headerAliases = {
      date: ['date', 'day', 'work date'], block: ['block', 'route', 'zone', 'route/block'],
      driverName: ['driver', 'driver name', 'name', 'worker'], vehicle: ['vehicle', 'vehicle type', 'car/van'],
      companyName: ['company', 'client', 'contract', 'customer'], parcels: ['parcels', 'parcel count', 'deliveries', 'quantity'],
      bonus: ['bonus', 'extra'], adjustment: ['adjustment', 'adjust', 'deduction'], notes: ['notes', 'note', 'comments']
    };
    const delimiter = lines[0].includes('\t') ? '\t' : (lines[0].includes(',') ? ',' : null);
    if (delimiter) {
      const first = splitCells(lines[0], delimiter).map(norm);
      const headerMap = {};
      first.forEach((h, i) => Object.keys(headerAliases).forEach((field) => { if (headerAliases[field].includes(h)) headerMap[field] = i; }));
      if (headerMap.driverName !== undefined) {
        return lines.slice(1).map((line) => {
          const cells = splitCells(line, delimiter);
          const get = (field) => headerMap[field] === undefined ? '' : (cells[headerMap[field]] || '');
          const rawVehicle = get('vehicle').toLowerCase();
          const vehicle = /van/.test(rawVehicle) ? 'Van' : (/other/.test(rawVehicle) ? 'Other' : 'Car');
          const companyInput = get('companyName');
          const company = companies.find((c) => norm(c.name) === norm(companyInput)) || companies.find((c) => norm(c.name).includes(norm(companyInput)) || norm(companyInput).includes(norm(c.name)));
          return {
            id: genId(), _new: true, block: get('block'), driverName: get('driverName').trim(), vehicle,
            companyName: company ? company.name : (companies[0] ? companies[0].name : ''),
            parcels: Math.max(0, parseInt(get('parcels'), 10) || 0), bonus: Number(get('bonus')) || 0,
            adjustment: Number(get('adjustment')) || 0, notes: get('notes')
          };
        }).filter((r) => r.driverName);
      }
    }

    return lines.map((line) => {
      const lower = line.toLowerCase();
      const row = { id: genId(), _new: true, block: '', driverName: '', vehicle: /\bvan\b/i.test(line) ? 'Van' : (/\bother\b/i.test(line) ? 'Other' : 'Car'), companyName: companies[0] ? companies[0].name : '', parcels: 0, bonus: 0, adjustment: 0, notes: '' };
      const blockMatch = line.match(/\b(block|route|zone)\s*#?\s*([a-z0-9-]+)\b/i);
      if (blockMatch) row.block = `${/^block$/i.test(blockMatch[1]) ? 'Block' : blockMatch[1][0].toUpperCase() + blockMatch[1].slice(1).toLowerCase()} ${blockMatch[2]}`;
      const parcelMatch = line.match(/\b(\d+)\s*(?:parcels?|deliveries|packages)\b/i) || line.match(/\bparcels?\s*[:=]?\s*(\d+)\b/i);
      if (parcelMatch) row.parcels = Math.max(0, parseInt(parcelMatch[1], 10) || 0);
      const bonusMatch = line.match(/\bbonus\s*[:=]?\s*\$?(-?\d+(?:\.\d{1,2})?)/i);
      if (bonusMatch) row.bonus = Number(bonusMatch[1]) || 0;
      const adjMatch = line.match(/\b(?:adjust(?:ment)?|deduction)\s*[:=]?\s*\$?(-?\d+(?:\.\d{1,2})?)/i);
      if (adjMatch) row.adjustment = Number(adjMatch[1]) || 0;
      const matchedCompany = companies.find((c) => lower.includes(c.name.toLowerCase()));
      if (matchedCompany) row.companyName = matchedCompany.name;
      const matchedDriver = knownDrivers.find((name) => lower.includes(name.toLowerCase()));
      if (matchedDriver) row.driverName = matchedDriver;
      else {
        // Prefer the text before the first recognisable field marker, then
        // remove block/company/vehicle/amount tokens from the candidate.
        const markers = [blockMatch && blockMatch.index, /\b(?:car|van|other)\b/i.exec(line)?.index,
          matchedCompany ? lower.indexOf(matchedCompany.name.toLowerCase()) : -1,
          /\b\d+\s*(?:parcels?|deliveries|packages)\b/i.exec(line)?.index,
          /\bbonus\b/i.exec(line)?.index, /\b(?:adjust(?:ment)?|deduction)\b/i.exec(line)?.index].filter((n) => n !== null && n !== undefined && n >= 0);
        let candidate = markers.length ? line.slice(0, Math.min(...markers)) : line;
        candidate = candidate.replace(/\b(block|route|zone)\s*#?\s*[a-z0-9-]+\b/ig, ' ')
          .replace(/\b(car|van|other)\b/ig, ' ').replace(/\$?\d+(?:\.\d{1,2})?/g, ' ')
          .replace(/\b(parcels?|deliveries|packages|bonus|adjustment|adjust|deduction)\b/ig, ' ')
          .replace(/\s+/g, ' ').trim();
        // If line begins with a block label (e.g. "Block 1 Honey Van"),
        // look for the name between the block and vehicle/company marker.
        if (!candidate && blockMatch) {
          const afterBlock = line.slice(blockMatch.index + blockMatch[0].length);
          const endMarkers = [ /\b(?:car|van|other)\b/i.exec(afterBlock)?.index,
            matchedCompany ? afterBlock.toLowerCase().indexOf(matchedCompany.name.toLowerCase()) : -1 ].filter((n) => n !== null && n !== undefined && n >= 0);
          candidate = endMarkers.length ? afterBlock.slice(0, Math.min(...endMarkers)).trim() : afterBlock.trim();
        }
        row.driverName = candidate.replace(/^[,;:\s-]+|[,;:\s-]+$/g, '').trim();
      }
      const knownFields = [row.driverName, row.block, matchedCompany && matchedCompany.name, row.vehicle, parcelMatch && parcelMatch[0], bonusMatch && bonusMatch[0], adjMatch && adjMatch[0]].filter(Boolean);
      let note = line;
      knownFields.forEach((part) => { note = note.replace(new RegExp(String(part).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), ' '); });
      row.notes = note.replace(/[,$;|]+/g, ' ').replace(/\s+/g, ' ').trim();
      return row;
    }).filter((r) => r.driverName);
  }

  const ACTIONS = {
    'nav': (el) => setRoute(el.dataset.route),
    'route-draft-clear': () => { routeUi.draft = null; renderView(); },
    'route-stop-done': async (el) => {
      const route = state.routes.find((r) => r.id === el.dataset.route); if (!route) return;
      const stop = route.stops.find((x) => x.id === el.dataset.stop); if (!stop) return;
      if (stop.stopType === 'pickup') {
        el.disabled = true;
        try { await markDelivered(route, stop.id, null); renderView(); window.scrollTo({ top: 0, behavior: 'smooth' }); }
        catch (e) { el.disabled = false; toast(e.message, 'err'); }
        return;
      }
      // Proof of delivery: one tap on where it was left finishes the stop;
      // name, photo and signature are optional.
      openModal(`
        <div class="modal-head"><h3>Delivered — stop ${route.stops.indexOf(stop) + 1}</h3><button class="modal-close" data-action="modal-close" aria-label="Close">×</button></div>
        <p class="helptext" style="margin:0 0 10px;">${esc(stop.address)}${stop.name ? ' · ' + esc(stop.name) : ''}</p>
        <form data-onsubmit="route-done-save" data-route="${route.id}" data-stop="${stop.id}" class="pod-form">
          <input type="hidden" name="leftAt" value="">
          <p class="eyebrow" style="margin:0 0 8px;">Where did you leave it? Tap to finish</p>
          <div class="pod-chips">${POD_PLACES.map((p) => `<button type="button" class="btn pod-chip" data-action="pod-place" data-place="${esc(p)}">${esc(p)}</button>`).join('')}</div>
          <details class="pod-more"${stop.photoRequired ? ' open' : ''}>
            <summary>Add name, photo or signature (optional)</summary>
            <div class="field" style="margin-top:10px;"><label class="field-label">Received by</label><input type="text" name="receivedBy" placeholder="e.g. Priya" autocomplete="off"></div>
            <div class="field"><label class="field-label">Photo of the parcel</label><input type="file" name="podPhoto" accept="image/*" capture="environment"></div>
            <div class="field"><label class="field-label">Signature</label><canvas class="pod-sign" id="podSign" width="600" height="220" aria-label="Sign here"></canvas>
              <button type="button" class="link-btn" data-action="pod-sign-clear">Clear signature</button></div>
            <button class="btn btn-primary" type="submit" style="width:100%;">Delivered</button>
          </details>
        </form>`);
      setupSignature(document.getElementById('podSign'));
    },
    'pod-place': (el) => {
      const f = el.closest('form'); if (!f) return;
      f.elements.leftAt.value = el.dataset.place; f.requestSubmit();
    },
    'pod-sign-clear': () => {
      const c = document.getElementById('podSign'); if (!c) return;
      c.getContext('2d').clearRect(0, 0, c.width, c.height); delete c.dataset.signed;
    },
    'route-stop-fail': (el) => {
      const route = state.routes.find((r) => r.id === el.dataset.route); if (!route) return;
      const stop = route.stops.find((s) => s.id === el.dataset.stop); if (!stop) return;
      openModal(`
        <div class="modal-head"><h3>Why did this delivery fail?</h3><button class="modal-close" data-action="modal-close" aria-label="Close">×</button></div>
        <p class="helptext" style="margin:0 0 12px;">${esc(stop.address)}</p>
        <form data-onsubmit="route-fail-save" data-route="${route.id}" data-stop="${stop.id}">
          <div class="route-reasons">${FAIL_REASONS.map((r, i) => `<label class="route-reason"><input type="radio" name="reason" value="${r}" ${i === 0 ? 'checked' : ''}> ${r}</label>`).join('')}</div>
          <div class="field" style="margin:12px 0;"><label class="field-label">Note (optional)</label><input type="text" name="note" placeholder="e.g. Card left, gate locked"></div>
          <div style="display:flex;gap:10px;justify-content:flex-end;"><button class="btn" type="button" data-action="modal-close">Cancel</button><button class="btn btn-primary" type="submit">Mark failed</button></div>
        </form>`);
    },
    'route-stop-undo': async (el) => {
      const route = state.routes.find((r) => r.id === el.dataset.route); if (!route) return;
      const stops = route.stops.map((s) => s.id === el.dataset.stop ? Object.assign({}, s, { status: 'pending', reason: '', doneAt: null, pod: null }) : s);
      try { await saveRouteStops(route, { stops }); renderView(); } catch (e) { toast(e.message, 'err'); }
    },
    'route-photo-start': (el) => { routeUi.photo = { target: el.dataset.route, items: [] }; renderView(); window.scrollTo(0, 0); },
    'route-photo-cancel': () => { routeUi.photo = null; renderView(); },
    'route-photo-retry': (el) => { const it = routeUi.photo && routeUi.photo.items.find((x) => x.id === el.dataset.item); if (it) { it.status = 'queued'; renderView(); runPhotoQueue(); } },
    'route-photo-drop': (el) => { if (!routeUi.photo) return; routeUi.photo.items = routeUi.photo.items.filter((x) => x.id !== el.dataset.item); renderView(); },
    'route-photo-remove': (el) => {
      const it = routeUi.photo && routeUi.photo.items.find((x) => x.id === el.dataset.item); if (!it) return;
      it.labels.splice(Number(el.dataset.j), 1); renderView();
    },
    'route-photo-use': async (el) => {
      const ph = routeUi.photo; if (!ph) return;
      const labels = photoLabels().map((x) => x.l).filter((l) => l.address);
      if (!labels.length) return;
      if (ph.target === 'new') {
        const headers = ['Address', 'Suburb', 'State', 'Postcode', 'Recipient', 'Phone', 'Tracking', 'Notes'];
        routeUi.draft = { fileName: `${ph.items.length} label photo${ph.items.length > 1 ? 's' : ''}`, headers,
          rows: labels.map((l) => [l.address, l.suburb, l.state, l.postcode, l.name, l.phone, l.tracking, labelNotes(l)]),
          map: { address: 0, suburb: 1, state: 2, postcode: 3, name: 4, phone: 5, ref: 6, notes: 7, parcels: -1, email: -1, earliest: -1, latest: -1, timeAtStop: -1, stopType: -1 }, fixedMap: true };
        routeUi.photo = null; renderView(); window.scrollTo(0, 0);
        return;
      }
      const route = state.routes.find((r) => r.id === ph.target); if (!route) { routeUi.photo = null; renderView(); return; }
      el.disabled = true; el.textContent = 'Finding addresses…';
      try {
        geoArea = areaFromRoute(route);
        const res = await geocodeForRoute(labels.map(labelFullAddress), (done, total) => { el.textContent = `Finding addresses… ${Math.min(done, total)} of ${total}`; },
          labels.map((l) => ({ street: l.address, suburb: l.suburb, state: l.state, postcode: l.postcode })));
        const stops = route.stops.slice(); const unmatched = (route.unmatched || []).slice(); let added = 0;
        labels.forEach((l, i) => {
          const g = res[i];
          const base = { address: labelFullAddress(l), name: l.name, phone: l.phone, email: '', refs: l.tracking ? [l.tracking] : [], parcels: 1, notes: labelNotes(l), stopType: 'delivery', placement: 'auto',
            parts: { street: l.address, suburb: l.suburb, state: l.state, postcode: l.postcode } };
          if (!g || g.error) { unmatched.push(Object.assign(base, { error: g ? g.error : 'Address not found' })); return; }
          insertCheapest(route, stops, Object.assign(base, { id: 's' + genId(), lat: g.lat, lng: g.lng, formatted: g.formatted, precision: g.precision, partial: !!g.partial, access: g.access || '', status: 'pending', reason: '', doneAt: null }));
          added++;
        });
        el.textContent = 'Re-planning the order…';
        const rp = added ? await replanWithNew(route, stops) : { stops, replanned: false };
        await applyStops(route, rp.stops, { unmatched });
        routeUi.photo = null; renderView();
        toast(`Added ${added} stop${added === 1 ? '' : 's'} from photos${rp.replanned ? ' and re-planned the order' : ''}${labels.length - added ? `, ${labels.length - added} need checking` : ''}.`, labels.length - added ? 'err' : 'ok');
      } catch (e) { el.disabled = false; el.textContent = 'Try again'; toast(e.message, 'err'); }
    },
    'route-ai-fix': (el) => {
      const t = fixTargetFrom(el); const { item } = fixTargetInfo(t);
      aiFix.target = t; aiFix.messages = []; aiFix.busy = false; aiFix.pick = ''; aiFix.pickTouched = false;
      aiFix.rejected = new Set(); aiFix.original = item ? [item.address, item.name ? 'customer ' + item.name : '', item.notes ? 'notes: ' + item.notes : ''].filter(Boolean).join(' · ') : '';
      renderAiFix();
      if (item && item.address) aiFixAsk(item.address + (item.error ? ` (map search said: ${item.error})` : ''));
      else aiFix.messages.push({ role: 'assistant', content: 'Tell me the address that is in the wrong place (as it is written) and I\'ll find the right spot. Choose the stop above — or I\'ll match it for you.' }), renderAiFix();
    },
    'ai-fix-use': async (el) => {
      const m = aiFix.messages[Number(el.dataset.m)]; const c = m && m.matches && m.matches[Number(el.dataset.c)]; if (!c) return;
      if (!aiFixPickReady()) return;
      el.disabled = true;
      try { await applyFixedLocation(aiTarget(), { lat: c.lat, lng: c.lng, formatted: c.label, precision: c.approx ? (/estimated/.test(c.note || '') ? 'estimated' : 'street') : 'confirmed', partial: c.approx }, c.label); }
      catch (e) { el.disabled = false; toast(e.message, 'err'); }
    },
    'ai-fix-pin': (el) => {
      const m = aiFix.messages[Number(el.dataset.m)]; const c = m && m.matches && m.matches[Number(el.dataset.c)]; if (!c) return;
      if (!aiFixPickReady()) return;
      openPinPicker(aiTarget(), { start: { lat: c.lat, lng: c.lng }, label: c.label, note: c.note ? c.note.charAt(0).toUpperCase() + c.note.slice(1) : '' });
    },
    'ai-help-open': () => {
      const mn = document.getElementById('mobilenav'); if (mn) mn.classList.add('hidden');
      const bd = document.getElementById('drawer-backdrop'); if (bd) bd.classList.add('hidden');
      renderAiHelp();
    },
    'ai-help-chip': (el) => { aiHelpAsk(el.dataset.q || ''); },
    'ai-help-retry': () => {
      const i = aiHelp.messages.length - 1; const m = aiHelp.messages[i];
      if (!m || !m.error) return;
      const q = m.retry; aiHelp.messages.splice(i - 1, 2); aiHelpAsk(q);
    },
    'ai-help-do': async (el) => {
      const m = aiHelp.messages[Number(el.dataset.m)]; const a = m && m.actions && m.actions[Number(el.dataset.a)]; if (!a || a.done) return;
      try { await aiDoAction(a); a.done = true; }
      catch (e) { toast(e.message, 'err'); }
    },
    'ai-help-clear': () => { aiHelp.messages = []; renderAiHelp(); },
    'ai-fix-pin-free': () => { if (aiFixPickReady(true)) openPinPicker(aiTarget()); },
    'ai-fix-here': async (el) => {
      if (!aiFixPickReady()) return;
      el.disabled = true; el.textContent = 'Getting your location…';
      try { const pos = await getCurrentPosition(); await applyFixedLocation(aiTarget(), { lat: pos.lat, lng: pos.lng, precision: 'here', partial: false }); }
      catch (e) { el.disabled = false; el.textContent = "I'm at this address now"; toast(e.message, 'err'); }
    },
    'route-pin-place': (el) => { openPinPicker(fixTargetFrom(el)); },
    'pin-here': async (el) => {
      el.disabled = true;
      try { const pos = await getCurrentPosition(); if (pinState.marker) { pinState.marker.setLatLng([pos.lat, pos.lng]); pinState.map.setView([pos.lat, pos.lng], 18); } }
      catch (e) { toast(e.message, 'err'); } finally { el.disabled = false; }
    },
    'pin-save': async (el) => {
      if (!pinState.marker) return;
      const t = fixTargetFrom(el); const ll = pinState.marker.getLatLng();
      const newAddr = t.kind === 'new' ? String((document.getElementById('pinNewAddress') || {}).value || '').trim() : '';
      if (t.kind === 'new' && !newAddr) { toast('Type the address for this stop first.', 'err'); return; }
      el.disabled = true;
      try { await applyFixedLocation(t, { lat: ll.lat, lng: ll.lng, precision: 'manual', partial: false, formatted: newAddr || pinState.label }, newAddr || pinState.label); }
      catch (e) { el.disabled = false; toast(e.message, 'err'); }
    },
    'route-stop-edit': (el) => {
      const route = state.routes.find((r) => r.id === el.dataset.route); if (!route) return;
      const stop = route.stops.find((x) => x.id === el.dataset.stop); if (stop) routeStopEditModal(route, stop);
    },
    'route-stop-add': (el) => { const route = state.routes.find((r) => r.id === el.dataset.route); if (route) routeStopAddModal(route); },
    'route-pkg-step': (el) => {
      const input = el.closest('form').querySelector('input[name="parcels"]');
      input.value = Math.min(99, Math.max(1, (Number(input.value) || 1) + Number(el.dataset.step)));
    },
    'route-stop-duplicate': async (el) => {
      const route = state.routes.find((r) => r.id === el.dataset.route); if (!route) return;
      const i = route.stops.findIndex((x) => x.id === el.dataset.stop); if (i < 0) return;
      const copy = Object.assign({}, route.stops[i], { id: 's' + genId(), status: 'pending', reason: '', doneAt: null, photoId: null });
      const stops = route.stops.slice(); stops.splice(i + 1, 0, copy);
      try { await applyStops(route, stops); closeModal(); renderView(); toast('Stop duplicated.', 'ok'); } catch (e) { toast(e.message, 'err'); }
    },
    'route-stop-remove': async (el) => {
      const route = state.routes.find((r) => r.id === el.dataset.route); if (!route) return;
      const ok = await confirmDialog('Remove this stop from today\'s route?', { title: 'Remove stop?', okLabel: 'Remove stop' });
      if (!ok) return;
      try { await applyStops(route, route.stops.filter((x) => x.id !== el.dataset.stop)); closeModal(); renderView(); toast('Stop removed.', 'ok'); } catch (e) { toast(e.message, 'err'); }
    },
    'route-reorder-toggle': () => { routeUi.reorder = !routeUi.reorder; renderView(); },
    'route-stop-move': async (el) => {
      const route = state.routes.find((r) => r.id === el.dataset.route); if (!route) return;
      const stops = route.stops.slice(); const i = stops.findIndex((x) => x.id === el.dataset.stop);
      let j = i + Number(el.dataset.dir);
      while (j >= 0 && j < stops.length && stops[j].status !== 'pending') j += Number(el.dataset.dir);
      if (i < 0 || j < 0 || j >= stops.length) return;
      [stops[i], stops[j]] = [stops[j], stops[i]];
      el.disabled = true;
      try { await applyStops(route, stops, { orderedBy: 'manual' }); renderView(); } catch (e) { el.disabled = false; toast(e.message, 'err'); }
    },
    'route-reverse': async (el) => {
      const route = state.routes.find((r) => r.id === el.dataset.route); if (!route) return;
      const done = route.stops.filter((x) => x.status !== 'pending'); const pending = route.stops.filter((x) => x.status === 'pending').reverse();
      el.disabled = true;
      try { await applyStops(route, done.concat(pending), { orderedBy: 'manual' }); renderView(); toast('Route reversed.', 'ok'); } catch (e) { el.disabled = false; toast(e.message, 'err'); }
    },
    'route-photo-view': async (el) => {
      try {
        const snap = await state.db.doc('routePhotos/' + el.dataset.photo).get();
        if (!snap.exists) { toast('Photo not found.', 'err'); return; }
        openModal(`<div class="modal-head"><h3>Package photo</h3><button class="modal-close" data-action="modal-close" aria-label="Close">×</button></div><img src="${esc(snap.data().image)}" alt="Package photo" style="width:100%;border-radius:10px;">`);
      } catch (e) { toast(e.message, 'err'); }
    },
    'route-unmatched-retry': async (el) => {
      const route = state.routes.find((r) => r.id === el.dataset.route); if (!route || !(route.unmatched || []).length) return;
      const list = route.unmatched;
      el.disabled = true; const label = el.textContent;
      try {
        geoArea = areaFromRoute(route);
        const res = await geocodeForRoute(list.map((u) => u.address), (done, total) => { el.textContent = `Checking ${Math.min(done, total)} of ${total}…`; }, list.map((u) => u.parts || null));
        const stops = route.stops.slice(); const still = []; let added = 0, approx = 0;
        list.forEach((u, i) => {
          const g = res[i];
          if (!g || g.error) { still.push(Object.assign({}, u, { error: g ? g.error : 'Address not found' })); return; }
          const stop = Object.assign({}, u, { lat: g.lat, lng: g.lng, formatted: g.formatted, precision: g.precision, partial: g.partial, id: 's' + genId(), status: 'pending', reason: '', doneAt: null });
          delete stop.error;
          insertCheapest(route, stops, stop); added++; if (g.partial) approx++;
        });
        if (!added) { el.disabled = false; el.textContent = label; toast('Still couldn\'t find these. Edit them (check spelling and suburb) and tap Find.', 'err'); return; }
        const rp = await replanWithNew(route, stops);
        const m = await routeMetrics(Object.assign({}, route, { stops: rp.stops }), routeAnchor(route));
        await saveRouteStops(route, { stops: m.stops, unmatched: still, distanceKm: m.distanceKm, driveMin: m.driveMin, returnLegSec: m.returnLegSec, geometry: m.geometry, metricsSource: m.metricsSource });
        renderView();
        toast(`Added ${added} stop${added > 1 ? 's' : ''}${approx ? ` (${approx} with an approximate pin — check the house number on arrival)` : ''}${still.length ? `. ${still.length} still need fixing.` : '.'}`, still.length ? 'err' : 'ok');
      } catch (e) { el.disabled = false; el.textContent = label; toast(e.message, 'err'); }
    },
    'route-unmatched-remove': async (el) => {
      const route = state.routes.find((r) => r.id === el.dataset.route); if (!route) return;
      const unmatched = (route.unmatched || []).filter((_, i) => i !== Number(el.dataset.index));
      try { await saveRouteStops(route, { unmatched }); renderView(); } catch (e) { toast(e.message, 'err'); }
    },
    'route-replan': async (el) => {
      const route = state.routes.find((r) => r.id === el.dataset.route); if (!route) return;
      const done = route.stops.filter((s) => s.status !== 'pending');
      const pending = route.stops.filter((s) => s.status === 'pending');
      if (!pending.length) { toast('No stops left to plan.', 'ok'); return; }
      el.disabled = true; const label = el.textContent; el.textContent = 'Getting your location…';
      try {
        const pos = await getCurrentPosition();
        const here = { label: 'My location', lat: pos.lat, lng: pos.lng };
        el.textContent = 'Re-planning…';
        // From here, still finishing where the driver chose (depot or end address).
        const plan = await planStopOrder(here, pending, false, null, routeFinishPoint(route));
        const reordered = Object.assign({}, route, { stops: done.concat(plan.order.map((i) => pending[i])) });
        const m = await routeMetrics(reordered, here);
        await saveRouteStops(route, { stops: m.stops, distanceKm: m.distanceKm, driveMin: m.driveMin, returnLegSec: m.returnLegSec, geometry: m.geometry, metricsSource: m.metricsSource, orderedBy: plan.source });
        renderView(); toast('Remaining stops re-planned from where you are.', 'ok');
      } catch (e) { toast(e.message, 'err'); el.disabled = false; el.textContent = label; }
    },
    'route-stop-next': async (el) => {
      const route = state.routes.find((r) => r.id === el.dataset.route); if (!route) return;
      const stop = route.stops.find((s) => s.id === el.dataset.stop); if (!stop || stop.status !== 'pending') return;
      const others = route.stops.filter((s) => s.id !== stop.id);
      const firstPending = others.findIndex((s) => s.status === 'pending');
      others.splice(firstPending < 0 ? others.length : firstPending, 0, stop);
      el.disabled = true;
      try {
        const m = await routeMetrics(Object.assign({}, route, { stops: others }), routeAnchor(route));
        await saveRouteStops(route, { stops: m.stops, distanceKm: m.distanceKm, driveMin: m.driveMin, returnLegSec: m.returnLegSec, geometry: m.geometry, metricsSource: m.metricsSource });
        renderView(); window.scrollTo({ top: 0, behavior: 'smooth' }); toast('Moved to your next stop.', 'ok');
      } catch (e) { el.disabled = false; toast(e.message, 'err'); }
    },
    'route-archive': async (el) => {
      const route = state.routes.find((r) => r.id === el.dataset.route); if (!route) return;
      const ok = await confirmDialog('Start a new route? Today\'s current route will be closed (its delivered/failed counts are kept).', { title: 'Start a new route?', okLabel: 'Start new route' });
      if (!ok) return;
      try { await saveRouteStops(route, { status: 'archived' }); renderView(); } catch (e) { toast(e.message, 'err'); }
    },
    'route-admin-view': (el) => { routeUi.viewId = el.dataset.id; renderView(); window.scrollTo(0, 0); },
    'route-admin-back': () => { routeUi.viewId = null; renderView(); },
    'route-admin-refresh': async (el) => { el.disabled = true; try { await loadRoutes(); } finally { renderView(); } },
    'company-use-my-location': async (el) => {
      const form = el.closest('form');
      const input = form && form.querySelector('input[name="siteCoords"]');
      if (!input) return;
      const label = el.textContent; el.disabled = true; el.textContent = 'Getting location…';
      try {
        const pos = await getCurrentPosition();
        input.value = pos.lat.toFixed(6) + ', ' + pos.lng.toFixed(6);
        toast(`Site pin set (accurate to about ${pos.accuracy} m).`, 'ok');
      } catch (e) { toast(e.message, 'err'); }
      finally { el.disabled = false; el.textContent = label; }
    },
    'switch-user': async () => {
      if (switchingUser) return;
      switchingUser = true;
      try {
        const ok = await confirmDialog('Sign out of this account?', { okLabel: 'Sign out' });
        if (ok) showLoginGate({ message: 'You have signed out.' });
      } finally { switchingUser = false; }
    },
    'modal-backdrop': (el, e) => { if (e.target === el) closeModal(); },
    'modal-close': () => closeModal(),
    'confirm-yes': () => window.__confirmResolve && window.__confirmResolve(true),
    'confirm-no': () => window.__confirmResolve && window.__confirmResolve(false),

    // Sign-in screens
    'auth-toggle-secret': (el) => {
      const input = document.getElementById(el.dataset.for);
      if (!input) return;
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      el.textContent = show ? 'Hide' : 'Show';
      el.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    },
    'auth-choose': async (el) => {
      gateUi.busy = true; renderGate();
      handleAuthResult(await authCall('/api/auth/login', { identifier: gateUi.identifier, secret: gateUi.secret, staffId: el.dataset.id }));
    },
    'auth-back': () => { gateReset('login', { identifier: gateUi.identifier }); renderGate(); },
    'auth-forgot': () => {
      const typed = document.getElementById('lg-id');
      if (typed && typed.value.trim()) gateUi.identifier = typed.value.trim();
      gateReset('forgot', { identifier: gateUi.identifier }); renderGate();
    },
    'auth-register': () => { location.hash = 'register'; startRegistration(); },
    'auth-recovery-toggle': () => { gateUi.useRecovery = !gateUi.useRecovery; gateUi.error = ''; renderGate(); },
    'auth-mfa-resend': async () => {
      gateUi.busy = true; gateUi.error = ''; renderGate();
      const r = await authCall('/api/auth/mfa/resend', { ticket: gateUi.ticket });
      gateUi.busy = false;
      if (!r.ok) return authFailed(r);
      gateUi.message = `New code sent to ${r.data.email}.`;
      renderGate();
    },
    'auth-recovery-copy': async () => {
      try { await navigator.clipboard.writeText(gateUi.recovery.join('\n')); toast('Recovery codes copied.', 'ok'); }
      catch (e) { toast('Copy did not work here. Select the codes and copy them, or download them.', 'err'); }
    },
    'auth-recovery-download': () => {
      const text = `${state.settings.businessName || 'The Big Box Group'} — recovery codes\nEach code signs you in once if you lose your authenticator app.\nCreated ${new Date().toLocaleString('en-AU')}\n\n${gateUi.recovery.join('\n')}\n`;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
      a.download = 'uma-recovery-codes.txt';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1500);
    },
    'auth-recovery-done': () => {
      const box = document.getElementById('auth-recovery-saved');
      if (!box || !box.checked) { gateUi.error = 'Tick the box once you\u2019ve saved your recovery codes.'; renderGate(); return; }
      const user = gateUi.pendingUser;
      if (user) enterApp(user);
    },
    'idle-stay': () => {
      noteActivity();
      idle.lastPing = Date.now();
      fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store' }).then((r) => { if (r.status === 401) showLoginGate({ message: 'Your session had already ended. Please sign in again.' }); }).catch(() => {});
    },

    // Entry
    'entry-save-all': async () => {
      const n = await commitEntryRows(state.entryDate, state.entryRows);
      if (n < 0) return;
      toast('Record saved.', 'ok');
      // Reset Daily Entry back to a single fresh row for the next record and stay
      // right here - no navigation away, so entering several records in a row is
      // quick.
      loadEntryRowsForDate();
      renderView();
    },

    // Bulk Add (AI)
    'entry-mode': (el) => { state.entryMode = el.dataset.mode; renderView(); },
    'bulk-add-row': () => {
      if (!state.bulkRows) state.bulkRows = [];
      state.bulkRows.push(blankEntryRow());
      renderView();
    },
    'bulk-remove-row': (el) => {
      if (!state.bulkRows) return;
      state.bulkRows = state.bulkRows.filter((r) => r.id !== el.dataset.row);
      renderView();
    },
    'bulk-discard': async () => {
      const ok = await confirmDialog('Discard the pasted text and parsed rows?', { okLabel: 'Discard', danger: true });
      if (!ok) return;
      state.bulkText = '';
      state.bulkRows = null;
      state.bulkError = '';
      renderView();
    },
    'bulk-parse': async () => {
      const text = (state.bulkText || '').trim();
      if (!text) return;
      state.bulkBusy = true;
      state.bulkError = '';
      renderView();
      try {
        const fallbackCompany = activeDeliveryCompanies()[0] ? activeDeliveryCompanies()[0].name : '';
        state.bulkRows = parseBulkTextLocally(text).map((r) => Object.assign(r, { companyName: companyByName(r.companyName) ? r.companyName : fallbackCompany }));
        if (!state.bulkRows.length) state.bulkError = 'No driver rows found. Put one driver per line, or paste a table with a Driver or Name column.';
      } catch (e) {
        state.bulkError = "That text couldn't be read. Check it has one driver per line and try again.";
      } finally {
        state.bulkBusy = false;
        renderView();
      }
    },
    'bulk-pic-ok': (el) => {
      const row = (state.bulkRows || []).find((r) => r.id === el.dataset.row);
      if (row) { row._issues = []; row._checked = false; renderView(); }
    },
    'bulk-save-all': async () => {
      if (!state.bulkRows || !state.bulkRows.length) return;
      if (state.bulkRows.some((r) => r._pic && r._issues && r._issues.length)) { toast('Check the highlighted rows first, then tap Looks right.', 'err'); return; }
      const n = await commitEntryRows(state.entryDate, state.bulkRows);
      if (n < 0) return;
      toast(`${n} record${n === 1 ? '' : 's'} saved.`, 'ok');
      state.bulkText = '';
      state.bulkRows = null;
      state.bulkError = '';
      renderView();
    },

    // Records
    'rec-select': (el) => {
      const key = el.dataset.date + '|' + el.dataset.id;
      if (el.checked) recordsUi.selected.add(key); else recordsUi.selected.delete(key);
      renderView();
    },
    'rec-select-all': (el) => {
      const shown = capRows(filteredRecords()).shown;
      shown.forEach((r) => { const key = r.date + '|' + r.id; if (el.checked) recordsUi.selected.add(key); else recordsUi.selected.delete(key); });
      renderView();
    },
    'rec-status-tab': (el) => { recordsUi.status = el.dataset.status; renderView(); },
    'rec-clear-selection': () => { recordsUi.selected.clear(); renderView(); },
    'rec-bulk-delete': async () => {
      const count = recordsUi.selected.size;
      if (!count) return;
      const ok = await confirmDialog(`Delete ${count} selected record${count === 1 ? '' : 's'}? This cannot be undone.`, { okLabel: `Delete ${count}`, danger: true });
      if (!ok) return;
      const byDate = {};
      recordsUi.selected.forEach((key) => { const i = key.indexOf('|'); const date = key.slice(0, i), id = key.slice(i + 1); (byDate[date] = byDate[date] || []).push(id); });
      let removed = 0;
      for (const date of Object.keys(byDate)) {
        const day = getDay(date); if (!day) continue;
        const keep = day.records.filter((r) => !byDate[date].includes(r.id));
        removed += day.records.length - keep.length;
        await saveDay(date, keep);
      }
      recordsUi.selected.clear();
      toast(`${removed} record${removed === 1 ? '' : 's'} deleted.`, 'ok');
      renderView();
    },
    'rec-edit': (el) => recordEditModal(el.dataset.date, el.dataset.id),
    'rec-del': async (el) => {
      const ok = await confirmDialog('Delete this record? This cannot be undone.', { okLabel: 'Delete', danger: true });
      if (!ok) return;
      const day = getDay(el.dataset.date);
      if (!day) return;
      await saveDay(el.dataset.date, day.records.filter((r) => r.id !== el.dataset.id));
      toast('Record deleted.', 'ok');
      renderView();
    },
    'rec-dup': async (el) => {
      const day = getDay(el.dataset.date);
      const rec = day && day.records.find((r) => r.id === el.dataset.id);
      if (!rec) return;
      const ref = await claimPaymentRef(el.dataset.date);
      const clone = Object.assign({}, rec, { id: genId(), paymentRef: ref, status: 'Pending', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      await saveDay(el.dataset.date, day.records.concat([clone]));
      toast('Record duplicated — edit as needed.', 'ok');
      renderView();
    },
    'rec-bulk-status': async () => {
      const sel = document.getElementById('bulkStatusSelect');
      const newStatus = sel ? sel.value : 'Pending';
      const byDate = {};
      recordsUi.selected.forEach((key) => { const [date, id] = key.split('|'); (byDate[date] = byDate[date] || []).push(id); });
      for (const date of Object.keys(byDate)) {
        const day = getDay(date); if (!day) continue;
        const records = day.records.map((r) => byDate[date].includes(r.id) ? Object.assign({}, r, { status: newStatus, updatedAt: new Date().toISOString() }) : r);
        await saveDay(date, records);
      }
      recordsUi.selected.clear();
      toast('Status updated.', 'ok');
      renderView();
    },

    // Drivers
    'driver-add': () => driverModal(null),
    'driver-edit': (el) => driverModal(state.drivers.find((d) => d.id === el.dataset.id)),
    'driver-history': (el) => { state.recordsFilter = { driver: el.dataset.name, search: '', from: '', to: '', vehicle: '', block: '' }; setRoute('records'); },
    'driver-deactivate': async (el) => {
      const ok = await confirmDialog('Deactivate this driver? Historical records are kept.', { okLabel: 'Deactivate', danger: true });
      if (!ok) return;
      await state.db.doc('drivers/' + el.dataset.id).update({ active: false });
      await loadDrivers(); toast('Driver deactivated.', 'ok'); renderView();
    },
    'driver-reactivate': async (el) => {
      await state.db.doc('drivers/' + el.dataset.id).update({ active: true });
      await loadDrivers(); toast('Driver reactivated.', 'ok'); renderView();
    },
    'driver-delete-account': async (el) => {
      if (!isAdmin()) { toast('Only Admin can delete Driver accounts.', 'err'); return; }
      const id = el.dataset.id;
      const driver = state.drivers.find((item) => item.id === id);
      if (!driver) return;
      const ok = await confirmDialog(
        `Delete ${driver.name}'s Driver profile and linked login? Historical delivery submissions and payment records will be retained; future assignments and the linked login will be removed. This cannot be undone.`,
        { okLabel: 'Delete account', danger: true }
      );
      if (!ok) return;
      await state.db.doc('drivers/' + id).delete();
      await loadDrivers(); await loadStaff(); await loadDriverAssignments();
      toast('Driver profile deleted; historical submissions and payments were retained.', 'ok');
      renderView();
    },
    'driver-tab': (el) => { driversUi.tab = el.dataset.tab; renderView(); },

    // Companies
    'company-add': () => companyModal(null),
    'company-edit': (el) => companyModal(state.companies.find((c) => c.id === el.dataset.id)),
    'company-tab': (el) => { companiesUi.tab = el.dataset.tab; renderView(); },
    'company-deactivate': async (el) => {
      const ok = await confirmDialog('Deactivate this company? Historical records and exports are kept.', { okLabel: 'Deactivate', danger: true });
      if (!ok) return;
      await state.db.doc('companies/' + el.dataset.id).update({ active: false });
      await loadCompanies(); toast('Company deactivated.', 'ok'); renderView();
    },
    'company-reactivate': async (el) => {
      await state.db.doc('companies/' + el.dataset.id).update({ active: true });
      await loadCompanies(); toast('Company reactivated.', 'ok'); renderView();
    },
    'company-manage-rates': (el) => { rateCardsUi.companyId = el.dataset.id; setRoute('rate-cards'); },

    // Summary
    'summary-range': (el) => { summaryUi.range = el.dataset.range; renderView(); },
    'summary-tab': (el) => { summaryUi.tab = el.dataset.tab; renderView(); },
    'payslip': async (el) => {
      const { from, to } = summaryRange();
      el.disabled = true;
      try { await downloadPaySlips([el.dataset.driver], from === '0000-01-01' ? firstRecordDate() : from, to === '9999-12-31' ? todayStr() : to); }
      catch (e) { toast(e.message || 'Could not make the pay slip.', 'err'); }
      finally { if (el.isConnected) el.disabled = false; }
    },
    'payslip-all': async (el) => {
      const { from, to } = summaryRange();
      const f = from === '0000-01-01' ? firstRecordDate() : from, t = to === '9999-12-31' ? todayStr() : to;
      const names = summaryData(f, t).rows.filter((r) => r.jobs).map((r) => r.name);
      el.disabled = true; el.textContent = 'Preparing…';
      try { await downloadPaySlips(names, f, t); }
      catch (e) { toast(e.message || 'Could not make the pay slips.', 'err'); }
      finally { if (el.isConnected) { el.disabled = false; el.textContent = 'All pay slips'; } }
    },

    // Dashboard
    'dash-range': (el) => { dashboardUi.range = el.dataset.range; renderView(); },

    // Export
    'export-mode': (el) => { exportUi.mode = el.dataset.mode; renderView(); },
    'export-run': runExport,

    // Staff
    'staff-add': () => openModal(`
      <div class="modal-head"><h3>Add staff</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      <form data-onsubmit="staff-save">
        <div class="field" style="margin-bottom:12px;"><label class="field-label">Name</label><input type="text" name="name" required></div>
        <div class="field" style="margin-bottom:12px;"><label class="field-label">Mobile number</label><input type="tel" inputmode="numeric" name="mobile" required></div>
        <div class="field" style="margin-bottom:12px;"><label class="field-label">4-digit PIN</label><input type="password" name="pin" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" required></div>
        <div class="field"><label class="field-label">Role</label><select name="role"><option value="staff">Staff</option><option value="manager">Manager</option><option value="admin">Admin</option></select></div>
        <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px;"><button type="button" class="btn" data-action="modal-close">Cancel</button><button type="submit" class="btn btn-primary">Add</button></div>
      </form>
    `),
    'staff-reset-pin': () => openModal(`
      <div class="modal-head"><h3>Reset PIN</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      <form data-onsubmit="staff-reset-pin-save" data-id="${document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.id : ''}">
        <div class="field"><label class="field-label">New 4-digit PIN</label><input type="password" name="pin" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" required></div>
        <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px;"><button type="button" class="btn" data-action="modal-close">Cancel</button><button type="submit" class="btn btn-primary">Save</button></div>
      </form>
    `),
    'staff-access': (el) => {
      const s = state.staff.find((x) => x.id === el.dataset.id); if (!s) return;
      const pages = staffPageList(s.pages);
      openModal(`
        <div class="modal-head"><h3>Role &amp; access — ${esc(s.name)}</h3><button class="modal-close" data-action="modal-close" aria-label="Close">×</button></div>
        <form data-onsubmit="staff-access-save" data-id="${s.id}" class="access-form">
          <div class="field"><label class="field-label">Role</label>
            ${choiceGroup('role', ['staff', 'manager', 'admin'], s.role, ['Staff', 'Manager', 'Admin'])}
            <p class="helptext">Admin: everything. Manager: everything except Settings and logins. Staff: only the pages you tick below.</p></div>
          <div class="field access-pages"><label class="field-label">Pages this Staff login can use</label>
            <div class="access-grid">${STAFF_PAGES.map((id) => { const n = NAV.find((x) => x.id === id); return `<label class="check-row"><input type="checkbox" name="pages" value="${id}" ${pages.includes(id) ? 'checked' : ''}><span>${esc(n ? n.label : id)}</span></label>`; }).join('')}</div>
            <p class="helptext">Bank and ABN details stay hidden unless Invoices is ticked. Settings and logins are Admin only.</p></div>
          <div class="modal-actions"><button type="button" class="btn" data-action="modal-close">Cancel</button><button class="btn btn-primary" type="submit">Save</button></div>
        </form>`);
    },
    'staff-deactivate': async (el) => {
      await state.db.doc('staff/' + el.dataset.id).update({ active: false });
      await loadStaff();
      if (state.session && state.session.staffId === el.dataset.id) { showLoginGate(); toast('This account has been deactivated.', 'err'); return; }
      renderView();
    },
    'staff-reactivate': async (el) => { await state.db.doc('staff/' + el.dataset.id).update({ active: true }); await loadStaff(); renderView(); },
    'staff-delete-account': async (el) => {
      if (!isAdmin()) { toast('Only Admin can delete login accounts.', 'err'); return; }
      const id = el.dataset.id;
      const staff = state.staff.find((item) => item.id === id);
      if (!staff || (state.session && state.session.staffId === id)) return;
      const ok = await confirmDialog(
        `Delete the ${staff.role} login for ${staff.name}? This revokes the login and all active sessions. The Driver/Labour profile and historical operations remain unless you delete that profile from its own page.`,
        { okLabel: 'Delete login', danger: true }
      );
      if (!ok) return;
      await state.db.doc('staff/' + id).delete();
      await loadStaff();
      toast('Login deleted and sessions revoked.', 'ok');
      renderView();
    },
    'settings-add-holiday': async () => {
      const input = document.getElementById('newPublicHoliday');
      const date = input ? input.value : '';
      if (!date) { toast('Pick a date first.', 'err'); return; }
      const list = (state.settings.publicHolidays || []).slice();
      if (!list.includes(date)) list.push(date);
      await saveSettings({ publicHolidays: list });
      renderView(); toast('Public holiday added.', 'ok');
    },
    'settings-remove-holiday': async (el) => {
      const list = (state.settings.publicHolidays || []).filter((d) => d !== el.dataset.date);
      await saveSettings({ publicHolidays: list });
      renderView(); toast('Public holiday removed.', 'ok');
    },
    'settings-add-failure-reason': async () => {
      const input = document.getElementById('newFailureReason');
      const reason = input ? input.value.trim() : '';
      if (!reason) { toast('Type a reason first.', 'err'); return; }
      const list = (state.settings.failureReasons || []).slice();
      if (!list.includes(reason)) list.push(reason);
      await saveSettings({ failureReasons: list });
      renderView(); toast('Failure reason added.', 'ok');
    },
    'settings-remove-failure-reason': async (el) => {
      const list = (state.settings.failureReasons || []).filter((r) => r !== el.dataset.reason);
      await saveSettings({ failureReasons: list });
      renderView(); toast('Failure reason removed.', 'ok');
    },

    // Mobile nav
    'entry-date-today': () => { state.entryDate = todayStr(); loadEntryRowsForDate(); renderView(); },
  };

  // fix staff-reset-pin to carry the id properly (button click target, not activeElement)
  ACTIONS['staff-reset-pin'] = (el) => openModal(`
    <div class="modal-head"><h3>Reset PIN</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
    <form data-onsubmit="staff-reset-pin-save" data-id="${el.dataset.id}">
      <div class="field"><label class="field-label">New 4-digit PIN</label><input type="password" name="pin" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" required></div>
      <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px;"><button type="button" class="btn" data-action="modal-close">Cancel</button><button type="submit" class="btn btn-primary">Save</button></div>
    </form>
  `);

  const CHANGE_HANDLERS = {
    'ai-fix-pick': (el) => { aiFix.pick = el.value; aiFix.pickTouched = true; },
    'route-photos': async (el) => {
      const files = [...(el.files || [])];
      el.value = '';
      if (!files.length) return;
      if (!routeUi.photo) routeUi.photo = { target: 'new', items: [] };
      if (routeUi.photo.items.length + files.length > 150) { toast('Up to 150 photos at a time.', 'err'); return; }
      if (files.length > 1) toast(`${files.length} photos added — reading them now.`, 'ok');
      for (const f of files) {
        try {
          const { tiles, thumb } = await photoTiles(f);
          routeUi.photo.items.push({ id: 'p' + genId(), tiles, thumb, status: 'queued', labels: [] });
          runPhotoQueue(); photoRender();
        } catch (e) { toast(`${f.name || 'Photo'}: ${e.message}`, 'err'); }
      }
      renderView();
    },
    'route-photo-edit': (el) => {
      const it = routeUi.photo && routeUi.photo.items.find((x) => x.id === el.dataset.item); if (!it) return;
      const l = it.labels[Number(el.dataset.j)]; if (!l) return;
      l[el.dataset.field] = el.value.trim();
      if (['address', 'suburb', 'postcode', 'state'].includes(el.dataset.field)) { l.verified = undefined; delete l.secondLook; verifyLabel(l).then(() => photoRender()); }
    },
    // Add the stops from a PDF / Excel / CSV run sheet to today's route.
    'route-add-file': async (el) => {
      const route = state.routes.find((r) => r.id === el.dataset.route); const file = el.files && el.files[0];
      if (!route || !file) return;
      const label = el.closest('label'); const setLabel = (t) => { if (label && label.firstChild) label.firstChild.textContent = t; };
      setLabel('Reading the file…');
      try {
        const r = await readRunSheet(file);
        if (r.scannedPages) {
          routeUi.photo = { target: route.id, items: [] };
          for (const pg of r.scannedPages) { const { tiles, thumb } = await photoTiles(pg); routeUi.photo.items.push({ id: 'p' + genId(), tiles, thumb, status: 'queued', labels: [] }); }
          renderView(); runPhotoQueue(); window.scrollTo(0, 0); return;
        }
        const list = draftStops(r);
        if (!list.length) throw new Error('No addresses found in this file.');
        setLabel(`Finding ${list.length} addresses…`);
        geoArea = areaFromRoute(route);
        const res = await geocodeForRoute(list.map((x) => x.address), (done, total) => setLabel(`Finding addresses… ${Math.min(done, total)} of ${total}`), list.map((x) => x.parts || null));
        const stops = route.stops.slice(); const unmatched = (route.unmatched || []).slice(); let added = 0;
        list.forEach((x, i) => {
          const g = res[i];
          if (!g || g.error) { unmatched.push(Object.assign({}, x, { error: g ? g.error : 'Address not found' })); return; }
          insertCheapest(route, stops, Object.assign({}, x, { id: 's' + genId(), lat: g.lat, lng: g.lng, formatted: g.formatted, precision: g.precision, partial: !!g.partial, access: g.access || '', status: 'pending', reason: '', doneAt: null }));
          added++;
        });
        setLabel('Re-planning the order…');
        const rp = added ? await replanWithNew(route, stops) : { stops, replanned: false };
        await applyStops(route, rp.stops, { unmatched });
        renderView();
        toast(`Added ${added} stop${added === 1 ? '' : 's'} from ${file.name}${rp.replanned ? ' and re-planned the order' : ''}${list.length - added ? `, ${list.length - added} need checking` : ''}.`, list.length - added ? 'err' : 'ok');
      } catch (e) { el.value = ''; setLabel('Add from PDF or Excel'); toast(e.message, 'err'); }
    },
    'route-file': async (el) => {
      const file = el.files && el.files[0]; if (!file) return;
      const isPdf = /\.pdf$/i.test(file.name || '') || file.type === 'application/pdf';
      if (isPdf) { routeUi.busy = 'Reading the PDF…'; renderView(); }
      try {
        const r = await readRunSheet(file);
        routeUi.busy = '';
        if (r.scannedPages) {
          // Scanned PDF: each page goes through the label-photo reader.
          routeUi.photo = { target: 'new', items: [] };
          for (const pg of r.scannedPages) {
            const { tiles, thumb } = await photoTiles(pg);
            routeUi.photo.items.push({ id: 'p' + genId(), tiles, thumb, status: 'queued', labels: [] });
          }
          toast(`This PDF is a scan — reading its ${r.scannedPages.length} page${r.scannedPages.length > 1 ? 's' : ''} like label photos.`, 'ok');
          renderView(); runPhotoQueue(); return;
        }
        routeUi.draft = r; renderView();
      } catch (e) { routeUi.busy = ''; el.value = ''; renderView(); toast(e.message, 'err'); }
    },
    'route-map': (el) => {
      if (!routeUi.draft) return;
      routeUi.draft.map[el.dataset.field] = Number(el.value);
      const form = el.closest('form'); const keep = form ? { startMode: form.startMode.value, finish: form.finish.value, startAddress: form.startAddress.value, endAddress: form.endAddress ? form.endAddress.value : '' } : null;
      renderView();
      const f2 = document.querySelector('form[data-onsubmit="route-plan"]');
      if (f2 && keep) { f2.startMode.value = keep.startMode; f2.finish.value = keep.finish; f2.startAddress.value = keep.startAddress; document.getElementById('routeStartAddress').style.display = keep.startMode === 'address' ? '' : 'none'; if (f2.endAddress) { f2.endAddress.value = keep.endAddress; document.getElementById('routeEndAddress').style.display = keep.finish === 'address' ? '' : 'none'; } }
    },
    'route-finish-mode': (el) => { const box = document.getElementById('routeEndAddress'); if (box) box.style.display = el.value === 'address' ? '' : 'none'; },
    'route-start-mode': (el) => { const box = document.getElementById('routeStartAddress'); if (box) box.style.display = el.value === 'address' ? '' : 'none'; },
    'route-admin-date': (el) => { routeUi.adminDate = el.value; routeUi.viewId = null; renderView(); },
    'entry-date-change': async (el) => { state.entryDate = el.value; loadEntryRowsForDate(state.entryDate); renderView(); },
    'entry-field': (el) => {
      const row = state.entryRows.find((r) => r.id === el.dataset.row);
      if (!row) return;
      // The driver name field is free text with <datalist> suggestions - any
      // brand-new name typed here is created quietly when the row is saved.
      row[el.dataset.field] = el.type === 'number' ? Number(el.value) : el.value;
      renderView();
    },
    'bulk-text-change': (el) => { state.bulkText = el.value; renderView(); },
    'bulk-field': (el) => {
      const row = (state.bulkRows || []).find((r) => r.id === el.dataset.row);
      if (!row) return;
      row[el.dataset.field] = el.type === 'number' ? Number(el.value) : el.value;
      if (row._pic && el.dataset.field === 'driverName') row._newDriver = !driverByNameLoose(el.value);
      renderView();
    },
    'bulk-all': (el) => { if (!el.value) return; (state.bulkRows || []).forEach((r) => { r[el.dataset.field] = el.value; }); toast(`${el.dataset.field === 'vehicle' ? 'Vehicle' : 'Company'} set to ${el.value} for all rows.`, 'ok'); renderView(); },
    'bulk-picture': (el) => { const files = el.files ? [...el.files] : []; el.value = ''; addRecordsFromPictures(files); },
    'rec-filter': (el) => { recordsUi[el.dataset.field] = el.value; renderView(); },
    'driver-search': (el) => { driversUi.search = el.value; renderView(); },
    'summary-custom': (el) => { summaryUi[el.dataset.field] = el.value; renderView(); },
    'summary-only-active': (el) => { summaryUi.onlyActive = el.checked; renderView(); },
    'dash-custom': (el) => { dashboardUi[el.dataset.field] = el.value; renderView(); },
    'rec-status': async (el) => {
      const day = getDay(el.dataset.date); if (!day) return;
      const records = day.records.map((r) => r.id === el.dataset.id ? Object.assign({}, r, { status: el.value, updatedAt: new Date().toISOString() }) : r);
      await saveDay(el.dataset.date, records);
      toast(`Marked ${el.value.toLowerCase()}.`, 'ok');
      renderView();
    },
    'export-field': (el) => { exportUi[el.dataset.field] = el.value; renderView(); },
    'edit-modal-recalc': (el) => {
      const form = el.closest('form');
      if (!form) return;
      const companySel = form.querySelector('[name="companyName"]');
      const vehicleSel = form.querySelector('[name="vehicle"]');
      const parcelsInput = form.querySelector('[name="parcels"]');
      const baseInput = form.querySelector('[name="baseRate"]');
      const company = companyByName(companySel.value);
      const perParcel = company && company.rateType === 'per_parcel';
      if (parcelsInput) parcelsInput.disabled = !perParcel;
      if (baseInput) baseInput.value = computeBaseRate(companySel.value, vehicleSel ? vehicleSel.value : 'Car', parcelsInput ? parcelsInput.value : 0);
    },
    'company-search': (el) => { companiesUi.search = el.value; renderView(); },
    'company-rate-type-change': (el) => {
      const form = el.closest('form');
      if (!form) return;
      const unit = el.value === 'per_parcel' ? '/parcel' : '/block';
      form.querySelectorAll('.rate-unit').forEach((x) => { x.textContent = unit; });
      updateCompanyMargin(form);
    },
    'company-type-change': (el) => {
      const form = el.closest('form');
      if (form) syncCompanySections(form);
    },
  };

  const SUBMIT_HANDLERS = {
    'staff-access-save': async (form) => {
      const s = state.staff.find((x) => x.id === form.dataset.id); if (!s) return;
      const fd = new FormData(form);
      const role = String(fd.get('role') || s.role);
      const pages = fd.getAll('pages').map(String).filter((p) => STAFF_PAGES.includes(p));
      if (role === 'staff' && !pages.length) { toast('Tick at least one page for this Staff login.', 'err'); return; }
      if (state.session && s.id === state.session.staffId && role !== 'admin') {
        const ok = await confirmDialog('This is your own login. You will lose Admin access. Continue?', { okLabel: 'Change my role', danger: true });
        if (!ok) return;
      }
      try { await state.db.doc('staff/' + s.id).update({ role, pages }); }
      catch (e) { toast(e.message || 'Could not save.', 'err'); return; }
      await loadStaff(); closeModal();
      if (state.session && state.session.staffId === s.id) {
        const me = state.staff.find((x) => x.id === s.id);
        if (me) { state.session = sessionFromStaff(me); if (!state.remoteDb) persistSession(state.session); }
        if (!roleAllowed(state.route, state.session.role)) state.route = homeRoute(state.session.role);
        renderSidebar();
      }
      toast(`${s.name}: ${role === 'staff' ? pages.length + ' page' + (pages.length === 1 ? '' : 's') : role}.`, 'ok');
      renderView();
    },
    'ai-help-send': async (form) => {
      const text = String(new FormData(form).get('text') || '').trim(); if (!text || aiHelp.busy) return;
      await aiHelpAsk(text);
    },
    'ai-fix-send': async (form) => {
      const text = String(new FormData(form).get('text') || '').trim(); if (!text || aiFix.busy) return;
      await aiFixAsk(text);
    },
    'route-plan': async (form) => { await planRoute(form); },
    'route-done-save': async (form) => {
      const route = state.routes.find((r) => r.id === form.dataset.route); if (!route) return;
      const stop = route.stops.find((x) => x.id === form.dataset.stop); if (!stop) return;
      const fd = new FormData(form);
      const pod = { leftAt: String(fd.get('leftAt') || '').trim(), receivedBy: String(fd.get('receivedBy') || '').trim(), photoId: '', signId: '' };
      form.querySelectorAll('button').forEach((b) => { b.disabled = true; });
      try {
        const file = form.elements.podPhoto && form.elements.podPhoto.files[0];
        if (file) {
          const image = await readAndCompressImage(file, 900);
          pod.photoId = (await state.db.collection('routePhotos').add({ driverId: route.driverId, routeId: route.id, stopId: stop.id, kind: 'pod', image, createdAt: new Date().toISOString() })).id;
        }
        const sign = document.getElementById('podSign');
        if (sign && sign.dataset.signed) {
          pod.signId = (await state.db.collection('routePhotos').add({ driverId: route.driverId, routeId: route.id, stopId: stop.id, kind: 'signature', image: sign.toDataURL('image/png'), createdAt: new Date().toISOString() })).id;
        }
        Object.keys(pod).forEach((k) => { if (!pod[k]) delete pod[k]; });
        await markDelivered(route, stop.id, Object.keys(pod).length ? pod : null);
        closeModal(); renderView(); window.scrollTo({ top: 0, behavior: 'smooth' });
      } catch (e) { form.querySelectorAll('button').forEach((b) => { b.disabled = false; }); toast(e.message, 'err'); }
    },
    'route-paste': (form) => {
      const rows = parsePastedStops(new FormData(form).get('list'));
      if (!rows.length) { toast('Type at least one address (with a house number), one per line.', 'err'); return; }
      routeUi.draft = { fileName: `${rows.length} typed address${rows.length > 1 ? 'es' : ''}`, headers: ['Address', 'Recipient', 'Phone', 'Notes'], rows,
        map: Object.assign(Object.fromEntries(ROUTE_FIELDS.map(([k]) => [k, -1])), { address: 0, name: 1, phone: 2, notes: 3 }), fixedMap: true };
      renderView(); window.scrollTo(0, 0);
    },
    'route-stop-save': async (form) => {
      const route = state.routes.find((r) => r.id === form.dataset.route); if (!route) return;
      const old = route.stops.find((x) => x.id === form.dataset.stop); if (!old) return;
      const fd = new FormData(form); const get = (k) => String(fd.get(k) || '').trim();
      const btn = form.querySelector('button[type="submit"]'); btn.disabled = true; btn.textContent = 'Saving…';
      try {
        const stop = Object.assign({}, old, {
          notes: get('notes'), access: get('access'), name: get('name'), phone: get('phone'), email: get('email'),
          parcels: Math.min(99, Math.max(1, Number(fd.get('parcels')) || 1)), refs: get('refs').split(',').map((x) => x.trim()).filter(Boolean),
          pkg: { size: get('pkgSize'), type: get('pkgType'), position: get('pkgPosition'), side: get('pkgSide'), surface: get('pkgSurface') },
          stopType: get('stopType') === 'pickup' ? 'pickup' : 'delivery', placement: ['first', 'last'].includes(get('placement')) ? get('placement') : 'auto',
          windowStart: get('windowStart'), windowEnd: get('windowEnd'), serviceMin: get('serviceMin') === '' ? null : Math.max(0, Number(get('serviceMin'))), colour: get('colour'),
        });
        const addressInput = form.querySelector('input[name="address"]');
        const newAddress = get('address');
        let moved = false;
        if (newAddress && newAddress !== old.address) {
          geoArea = areaFromRoute(route);
          const g = await lookupOne(addressInput);
          if (!g || g.error) { toast((g && g.error) || 'Address not found', 'err'); btn.disabled = false; btn.textContent = 'Save'; return; }
          Object.assign(stop, { address: newAddress, lat: g.lat, lng: g.lng, formatted: g.formatted, precision: g.precision, partial: !!g.partial, parts: null });
          moved = true;
        }
        const file = form.querySelector('input[name="photo"]').files[0];
        if (file) {
          const image = await readAndCompressImage(file, 900);
          const ref = await state.db.collection('routePhotos').add({ driverId: route.driverId, routeId: route.id, stopId: stop.id, image, createdAt: new Date().toISOString() });
          stop.photoId = ref.id;
        }
        if (fd.get('rememberAccess') && stop.access) {
          fetch('/api/route/address-note', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: stop.address, note: stop.access }) }).catch(() => {});
        }
        let stops = route.stops.map((x) => (x.id === stop.id ? stop : x));
        if (stop.status === 'pending' && stop.placement !== old.placement && stop.placement !== 'auto') {
          stops = stops.filter((x) => x.id !== stop.id);
          if (stop.placement === 'first') { const at = stops.findIndex((x) => x.status === 'pending'); stops.splice(at < 0 ? stops.length : at, 0, stop); }
          else stops.push(stop);
          moved = true;
        }
        const timing = stop.windowStart !== old.windowStart || stop.windowEnd !== old.windowEnd || stop.serviceMin !== old.serviceMin;
        if (moved || timing) await applyStops(route, stops); else await saveRouteStops(route, { stops });
        closeModal(); renderView();
        toast(timing && stop.status === 'pending' ? 'Saved. Tap Re-optimise to fit the new arrival time.' : 'Stop saved.', 'ok');
      } catch (e) { btn.disabled = false; btn.textContent = 'Save'; toast(e.message, 'err'); }
    },
    'route-stop-add-save': async (form) => {
      const route = state.routes.find((r) => r.id === form.dataset.route); if (!route) return;
      const fd = new FormData(form); const get = (k) => String(fd.get(k) || '').trim();
      const btn = form.querySelector('button[type="submit"]'); btn.disabled = true; btn.textContent = 'Finding address…';
      try {
        geoArea = areaFromRoute(route);
        const g = await lookupOne(form.querySelector('input[name="address"]'));
        if (!g || g.error) { toast((g && g.error) || 'Address not found', 'err'); btn.disabled = false; btn.textContent = 'Add to route'; return; }
        const stop = { id: 's' + genId(), address: get('address'), name: get('name'), phone: get('phone'), email: '', notes: get('notes'), access: g.access || '', refs: [],
          parcels: Math.min(99, Math.max(1, Number(fd.get('parcels')) || 1)), stopType: get('stopType') === 'pickup' ? 'pickup' : 'delivery', placement: 'auto',
          lat: g.lat, lng: g.lng, formatted: g.formatted, precision: g.precision, partial: !!g.partial, status: 'pending', reason: '', doneAt: null };
        const stops = route.stops.slice();
        insertCheapest(route, stops, stop);
        btn.textContent = 'Re-planning the order…';
        const rp = await replanWithNew(route, stops);
        await applyStops(route, rp.stops);
        closeModal(); renderView(); toast(`Added as stop ${stopNumber(rp.stops, stop.id)}.`, 'ok');
      } catch (e) { btn.disabled = false; btn.textContent = 'Add to route'; toast(e.message, 'err'); }
    },
    'route-fail-save': async (form) => {
      const route = state.routes.find((r) => r.id === form.dataset.route); if (!route) return;
      const fd = new FormData(form);
      const reason = [fd.get('reason'), String(fd.get('note') || '').trim()].filter(Boolean).join(' — ');
      const stops = route.stops.map((s) => s.id === form.dataset.stop ? Object.assign({}, s, { status: 'failed', reason, doneAt: new Date().toISOString() }) : s);
      try { await saveRouteStops(route, { stops }); closeModal(); renderView(); window.scrollTo({ top: 0, behavior: 'smooth' }); }
      catch (e) { toast(e.message, 'err'); }
    },
    'route-fix-address': async (form) => {
      const route = state.routes.find((r) => r.id === form.dataset.route); if (!route) return;
      const idx = Number(form.dataset.index); const u = (route.unmatched || [])[idx]; if (!u) return;
      const address = String(new FormData(form).get('address') || '').trim(); if (!address) return;
      try {
        geoArea = areaFromRoute(route);
        const [g] = await geocodeForRoute([address]);
        if (g.error) { toast(/not found/i.test(g.error) ? g.error + ' — try adding the suburb and postcode.' : g.error, 'err'); return; }
        const stop = Object.assign({}, u, { address, lat: g.lat, lng: g.lng, formatted: g.formatted, precision: g.precision, partial: g.partial, id: 's' + genId(), status: 'pending', reason: '', doneAt: null });
        delete stop.error;
        const stops = route.stops.slice();
        insertCheapest(route, stops, stop);
        const unmatched = route.unmatched.filter((_, i) => i !== idx);
        const rp = await replanWithNew(route, stops);
        const bestAt = stopNumber(rp.stops, stop.id) - 1;
        const m = await routeMetrics(Object.assign({}, route, { stops: rp.stops }), routeAnchor(route));
        await saveRouteStops(route, { stops: m.stops, unmatched, distanceKm: m.distanceKm, driveMin: m.driveMin, returnLegSec: m.returnLegSec, geometry: m.geometry, metricsSource: m.metricsSource });
        renderView(); toast(`Added as stop ${bestAt + 1}.`, 'ok');
      } catch (e) { toast(e.message, 'err'); }
    },
    'auth-login': async (form) => {
      const fd = new FormData(form);
      const identifier = String(fd.get('identifier') || '').trim();
      const secret = String(fd.get('secret') || '');
      gateUi.identifier = identifier; gateUi.message = '';
      if (!identifier || !secret) { gateUi.error = 'Enter your mobile, email or username and your password.'; return renderGate(); }
      gateUi.secret = secret; gateUi.busy = true; gateUi.error = ''; renderGate();
      try { handleAuthResult(await authCall('/api/auth/login', { identifier, secret })); }
      catch (e) { authFailed(null, 'Could not reach the server. Check your connection and try again.'); }
    },
    'auth-mfa': async (form) => {
      const code = String(new FormData(form).get('code') || '').replace(/\s+/g, '');
      if (!code) { gateUi.error = 'Enter the code.'; return renderGate(); }
      gateUi.busy = true; gateUi.error = ''; renderGate();
      handleAuthResult(await authCall('/api/auth/mfa', { ticket: gateUi.ticket, code }));
    },
    'auth-setup-password': async (form) => {
      const fd = new FormData(form);
      const password = String(fd.get('password') || ''), confirm = String(fd.get('confirm') || '');
      if (password !== confirm) { gateUi.error = 'The two passwords don\u2019t match.'; return renderGate(); }
      gateUi.busy = true; gateUi.error = ''; renderGate();
      handleAuthResult(await authCall('/api/auth/setup/password', { ticket: gateUi.ticket, password }));
    },
    'auth-need-email': async (form) => {
      const email = String(new FormData(form).get('email') || '').trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { gateUi.error = 'Enter a valid email address.'; return renderGate(); }
      gateUi.busy = true; gateUi.error = ''; renderGate();
      handleAuthResult(await authCall('/api/auth/mfa/email', { ticket: gateUi.ticket, email }));
    },
    'auth-forgot': async (form) => {
      const identifier = String(new FormData(form).get('identifier') || '').trim();
      if (!identifier) { gateUi.error = 'Enter your mobile, email or username.'; return renderGate(); }
      gateUi.identifier = identifier; gateUi.busy = true; gateUi.error = ''; renderGate();
      const r = await authCall('/api/auth/reset/request', { identifier });
      gateReset('reset', { identifier, message: (r.data && r.data.message) || 'If that account has an email address, a code is on its way.' });
      renderGate();
    },
    'auth-reset': async (form) => {
      const fd = new FormData(form);
      const password = String(fd.get('password') || ''), confirm = String(fd.get('confirm') || '');
      if (password !== confirm) { gateUi.error = 'The two passwords don\u2019t match.'; return renderGate(); }
      gateUi.busy = true; gateUi.error = ''; renderGate();
      const r = await authCall('/api/auth/reset/confirm', { identifier: gateUi.identifier, code: String(fd.get('code') || ''), password });
      if (!r.ok) return authFailed(r);
      gateReset('login', { identifier: gateUi.identifier, message: 'Password changed. Sign in with your new password.' });
      renderGate();
    },
    'auth-signup': async (form) => {
      const fd = new FormData(form);
      const password = String(fd.get('password') || ''), confirm = String(fd.get('confirm') || '');
      if (password !== confirm) { gateUi.error = 'The two passwords don\u2019t match.'; return renderGate(); }
      gateUi.busy = true; gateUi.error = ''; renderGate();
      handleAuthResult(await authCall('/api/auth/signup', { name: String(fd.get('name') || ''), mobile: String(fd.get('mobile') || ''), email: String(fd.get('email') || ''), password }));
    },
    'rec-save-edit': async (form) => {
      const fd = new FormData(form);
      const oldDate = form.dataset.date, id = form.dataset.id, newDate = fd.get('date');
      const oldDay = getDay(oldDate);
      const rec = oldDay.records.find((r) => r.id === id);
      // Driver is a free-text field with suggestions here too: reuse an existing
      // driver regardless of case/spacing, or quietly create a new one.
      const typedDriverName = (fd.get('driverName') || '').trim();
      const existingDriver = driverByNameLoose(typedDriverName);
      if (!existingDriver && typedDriverName) {
        await state.db.collection('drivers').add({ name: typedDriverName, vehicleType: fd.get('vehicle') || 'Car', active: true, companyIds: companyIdsForNewDriver(fd.get('companyName')), createdAt: new Date().toISOString() });
        await loadDrivers();
      }
      const finalDriverName = existingDriver ? existingDriver.name : typedDriverName;
      const updated = Object.assign({}, rec, {
        block: fd.get('block'), driverName: finalDriverName, vehicle: fd.get('vehicle'),
        companyName: fd.get('companyName') || '', parcels: Number(fd.get('parcels')) || 0,
        baseRate: Number(fd.get('baseRate')) || 0, bonus: Number(fd.get('bonus')) || 0, adjustment: Number(fd.get('adjustment')) || 0,
        status: fd.get('status'), notes: fd.get('notes'), updatedAt: new Date().toISOString(),
      });
      if (updated.companyName !== rec.companyName || updated.vehicle !== rec.vehicle || updated.parcels !== (Number(rec.parcels) || 0) || rec.charge == null) {
        updated.charge = computeCharge(updated.companyName, updated.vehicle, updated.parcels);
      }
      if (newDate !== oldDate) {
        await saveDay(oldDate, oldDay.records.filter((r) => r.id !== id));
        const newDay = getDay(newDate);
        await saveDay(newDate, (newDay ? newDay.records.slice() : []).concat([updated]));
      } else {
        await saveDay(oldDate, oldDay.records.map((r) => r.id === id ? updated : r));
      }
      closeModal(); toast('Record updated.', 'ok'); renderView();
    },
    'driver-save': async (form) => {
      const fd = new FormData(form);
      const id = form.dataset.id;
      const data = { name: fd.get('name').trim(), vehicleType: fd.get('vehicleType'), companyIds: fd.getAll('companyIds').map(String) };
      if (state.session.role === 'subadmin' && !data.companyIds.length) { toast('Choose at least one of your companies.', 'err'); return; }
      if (id) await state.db.doc('drivers/' + id).update(data);
      else await state.db.collection('drivers').add(Object.assign({ active: true, createdAt: new Date().toISOString() }, data));
      await loadDrivers(); closeModal(); toast('Driver saved.', 'ok'); renderView();
    },
    'company-save': async (form) => {
      const fd = new FormData(form);
      const id = form.dataset.id;
      const type = fd.get('type') || 'delivery';
      const num = (k) => Math.round((Number(fd.get(k)) || 0) * 100) / 100;
      const text = (k) => String(fd.get(k) || '').trim();
      const data = {
        name: text('name'), type,
        abn: text('abn'), contactPerson: text('contactPerson'), email: text('email'), phone: text('phone'), address: text('address'),
        termsDays: fd.get('termsDays') === '' || fd.get('termsDays') == null ? null : Math.max(0, Math.min(120, Number(fd.get('termsDays')) || 0)),
      };
      if (!data.name) { toast('Enter the company name.', 'err'); return; }
      const clash = state.companies.find((x) => x.id !== id && x.name.trim().toLowerCase() === data.name.toLowerCase());
      if (clash) { toast(`There's already a company called ${clash.name}.`, 'err'); return; }
      if (type === 'labour') {
        Object.assign(data, {
          rate: num('rate'), labourPayRate: num('labourPayRate'),
          rateType: 'fixed', carRate: 0, vanRate: 0, otherRate: 0, chargeCarRate: 0, chargeVanRate: 0, chargeOtherRate: 0,
          siteAddress: text('siteAddress'),
          contractStartDate: text('contractStartDate'), contractEndDate: text('contractEndDate'), contractStatus: text('contractStatus') || 'Active',
        });
        const coordsText = text('siteCoords');
        if (coordsText) {
          const pin = parseSiteCoords(coordsText);
          if (!pin) { toast('Site pin should look like: -33.86882, 151.20929', 'err'); return; }
          data.siteLat = pin.lat; data.siteLng = pin.lng;
        } else {
          data.siteLat = null; data.siteLng = null;
        }
        data.siteRadius = Math.min(5000, Math.max(25, Number(fd.get('siteRadius')) || 200));
      } else {
        Object.assign(data, {
          rateType: fd.get('rateType') === 'per_parcel' ? 'per_parcel' : 'fixed',
          chargeCarRate: num('chargeCar'), chargeVanRate: num('chargeVan'), chargeOtherRate: num('chargeOther'),
          carRate: num('payCar'), vanRate: num('payVan'), otherRate: num('payOther'),
          rate: 0, registrationOpen: fd.get('registrationOpen') === '1',
        });
      }
      if (id) await state.db.doc('companies/' + id).update(data);
      else await state.db.collection('companies').add(Object.assign({ active: true, createdAt: new Date().toISOString() }, data));
      await loadCompanies(); closeModal(); toast(id ? 'Company saved.' : 'Company added.', 'ok'); renderView();
      if (pendingInvoice && pendingInvoice.companyId === id) {
        const p = pendingInvoice; pendingInvoice = null;
        invoicePreviewModal(p.companyId, p.from, p.to, p.layout);
      }
    },
    'staff-save': async (form) => {
      const fd = new FormData(form);
      const mobile = normalizeMobile(fd.get('mobile'));
      if (!mobile) { toast('Enter a mobile number.', 'err'); return; }
      if (mobileTaken(mobile, null)) { toast('That mobile number is already used for another login.', 'err'); return; }
      await state.db.collection('staff').add({ name: fd.get('name').trim(), mobile, pin: fd.get('pin'), role: fd.get('role'), active: true, createdAt: new Date().toISOString() });
      await loadStaff(); closeModal(); toast('Staff added.', 'ok'); renderView();
    },
    'staff-reset-pin-save': async (form) => {
      const fd = new FormData(form);
      await state.db.doc('staff/' + form.dataset.id).update({ pin: fd.get('pin') });
      await loadStaff(); closeModal(); toast('PIN reset.', 'ok');
    },
    'settings-save-rates': async (form) => {
      const fd = new FormData(form);
      await saveSettings({ businessName: fd.get('businessName') });
      renderSidebar(); renderView(); toast('Business name saved.', 'ok');
    },
    'settings-save-route': async (form) => {
      await saveSettings({ routeDepotAddress: String(new FormData(form).get('routeDepotAddress') || '').trim() });
      renderView(); toast('Depot address saved.', 'ok');
    },
    'settings-save-invoice': async (form) => {
      const fd = new FormData(form);
      const get = (k) => String(fd.get(k) || '').trim();
      await saveSettings({
        invoiceAbn: get('invoiceAbn'), invoicePhone: get('invoicePhone'), invoiceEmail: get('invoiceEmail'),
        invoiceAddress: get('invoiceAddress'), invoiceGst: get('invoiceGst') === 'add10' ? 'add10' : 'none',
        invoiceTermsDays: Math.min(120, Math.max(0, Number(fd.get('invoiceTermsDays')) || 0)),
        invoiceBankName: get('invoiceBankName'), invoiceBsb: get('invoiceBsb'), invoiceAccount: get('invoiceAccount'),
        invoiceNote: get('invoiceNote'),
      });
      renderView(); toast('Invoice details saved.', 'ok');
    },
    'settings-save-prefix': async (form) => {
      const fd = new FormData(form);
      const ok = await confirmDialog('This changes how new payment references are generated. Existing references are not affected.', { okLabel: 'Save format' });
      if (!ok) return;
      await saveSettings({ prefixFormat: fd.get('prefixFormat'), nextPaymentNumber: Number(fd.get('nextPaymentNumber')) || 1 });
      renderView(); toast('Payment format saved.', 'ok');
    },
    'settings-save-tiers': async (form) => {
      const fd = new FormData(form);
      await saveSettings({
        overtimeThresholdHours: Number(fd.get('overtimeThresholdHours')) || 8,
        nightShiftStart: fd.get('nightShiftStart') || '18:00',
        nightShiftEnd: fd.get('nightShiftEnd') || '06:00',
      });
      renderView(); toast('Rate tier rules saved.', 'ok');
    },
    'settings-save-delivery': async (form) => {
      const fd = new FormData(form);
      await saveSettings({
        submissionPrefixFormat: fd.get('submissionPrefixFormat') || 'SUB-{NUMBER}',
        nextSubmissionNumber: Number(fd.get('nextSubmissionNumber')) || 1,
        screenshotRequired: fd.get('screenshotRequired') === 'on',
      });
      renderView(); toast('Delivery settings saved.', 'ok');
    },
  };

  // Address suggestions (works on every address box)
  // Any text input whose name ends in "address" (or has data-address) gets a
  // drop-down of Australian address suggestions from Photon, a free
  // OpenStreetMap search made for search-as-you-type. Picking one fills the
  // box; on a company form it also fills the clock-in site pin, and the
  // address is saved for the route planner so it never needs looking up again.
  const AU_STATES = { 'New South Wales': 'NSW', Victoria: 'VIC', Queensland: 'QLD', 'Western Australia': 'WA', 'South Australia': 'SA', Tasmania: 'TAS', 'Australian Capital Territory': 'ACT', 'Northern Territory': 'NT' };
  const addrUi = { input: null, box: null, items: [], active: -1, timer: null, ctl: null, cache: new Map() };
  const isAddressInput = (el) => el && el.tagName === 'INPUT' && !el.disabled && !el.readOnly && (el.type === 'text' || el.type === 'search' || !el.type) &&
    (el.hasAttribute('data-address') || /address$/i.test(el.name || ''));
  function addrLabel(p) {
    const street = p.housenumber && p.street ? `${p.housenumber} ${p.street}` : p.street ? (p.name && p.name !== p.street ? `${p.name}, ${p.street}` : p.street) : (p.name || '');
    const suburb = p.locality || p.district || p.city || p.county || '';
    const st = AU_STATES[p.state] || p.state || '';
    return [street, [suburb, st, p.postcode].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  }
  async function addrFetch(q) {
    const key = q.toLowerCase();
    if (addrUi.cache.has(key)) return addrUi.cache.get(key);
    if (addrUi.ctl) addrUi.ctl.abort();
    addrUi.ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const url = 'https://photon.komoot.io/api/?' + new URLSearchParams({ q, limit: '7', lang: 'en', bbox: '112.9,-43.7,153.7,-10.6' }).toString();
    const res = await fetch(url, addrUi.ctl ? { signal: addrUi.ctl.signal } : {});
    if (!res.ok) throw new Error('suggestions unavailable');
    const data = await res.json();
    const seen = new Set();
    const items = (data.features || []).filter((f) => !f.properties.countrycode || f.properties.countrycode === 'AU').map((f) => ({
      label: addrLabel(f.properties), lat: f.geometry.coordinates[1], lng: f.geometry.coordinates[0],
      exact: !!(f.properties.housenumber), type: f.properties.osm_value || f.properties.type || '',
    })).filter((it) => it.label && !seen.has(it.label) && seen.add(it.label));
    // Typed a house number the free map doesn't have? Check the NSW list for
    // that number on the streets it suggested and put an exact hit first.
    const h = splitHouse(splitUnit(q).rest.trim());
    if (h.num && !items.some((it) => it.exact && it.label.startsWith(h.num + ' '))) {
      const streets = (data.features || []).map((f) => f.properties).filter((p) => (p.street || (p.osm_key === 'highway' && p.name)) && (p.locality || p.city || p.district || p.postcode)).slice(0, 2);
      for (const p of streets) {
        if (!inNswArea(p.state)) continue;
        const n = await nswLookup(h.num, h.letter, p.street || p.name, p.locality || p.district || p.city, p.postcode);
        if (n && !n.partial && !seen.has(n.formatted)) { seen.add(n.formatted); items.unshift({ label: n.formatted, lat: n.lat, lng: n.lng, exact: true, type: 'house' }); break; }
      }
    }
    addrUi.cache.set(key, items);
    return items;
  }
  function addrClose() {
    if (addrUi.box) addrUi.box.remove();
    if (addrUi.input) { addrUi.input.setAttribute('aria-expanded', 'false'); addrUi.input.removeAttribute('aria-activedescendant'); }
    addrUi.box = null; addrUi.items = []; addrUi.active = -1;
  }
  function addrPosition() {
    if (!addrUi.box || !addrUi.input) return;
    const r = addrUi.input.getBoundingClientRect();
    if (!r.width) { addrClose(); return; }
    // Use the visible area (excludes a phone's on-screen keyboard) and open
    // above the box when there isn't room below it.
    const vv = window.visualViewport;
    const viewH = vv ? vv.height + vv.offsetTop : window.innerHeight;
    const below = viewH - r.bottom - 8, above = r.top - 8;
    const width = Math.min(Math.max(r.width, 260), window.innerWidth - 16);
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
    const style = { left: left + 'px', width: width + 'px', top: '', bottom: '' };
    if (below < 180 && above > below) {
      style.bottom = (window.innerHeight - r.top + 4) + 'px';
      style.maxHeight = Math.min(300, above) + 'px';
    } else {
      style.top = (r.bottom + 4) + 'px';
      style.maxHeight = Math.min(300, Math.max(120, below)) + 'px';
    }
    Object.assign(addrUi.box.style, style);
  }
  function addrRender(items, input) {
    addrUi.items = items; addrUi.active = -1;
    if (!addrUi.box) {
      addrUi.box = document.createElement('div');
      addrUi.box.className = 'addr-suggest'; addrUi.box.id = 'addrSuggest'; addrUi.box.setAttribute('role', 'listbox');
      addrUi.box.addEventListener('mousedown', (e) => e.preventDefault()); // keep focus in the input
      document.body.appendChild(addrUi.box);
    }
    input.setAttribute('aria-controls', 'addrSuggest'); input.setAttribute('aria-expanded', 'true');
    addrUi.box.innerHTML = items.length
      ? items.map((it, i) => `<div class="addr-option" role="option" id="addrOpt${i}" data-index="${i}">${esc(it.label)}${it.exact ? '' : '<span class="addr-hint">street / area</span>'}</div>`).join('') + '<div class="addr-credit">Suggestions © OpenStreetMap</div>'
      : '<div class="addr-empty">No matching addresses — keep typing, or enter it in full.</div>';
    addrUi.box.querySelectorAll('.addr-option').forEach((el) => el.addEventListener('click', () => addrPick(Number(el.dataset.index))));
    addrPosition();
  }
  function addrHighlight(i) {
    const opts = addrUi.box ? addrUi.box.querySelectorAll('.addr-option') : [];
    if (!opts.length) return;
    addrUi.active = (i + opts.length) % opts.length;
    opts.forEach((o, k) => o.setAttribute('aria-selected', k === addrUi.active ? 'true' : 'false'));
    addrUi.input.setAttribute('aria-activedescendant', 'addrOpt' + addrUi.active);
    opts[addrUi.active].scrollIntoView({ block: 'nearest' });
  }
  function addrPick(i) {
    const it = addrUi.items[i]; const input = addrUi.input;
    if (!it || !input) return;
    input.value = it.label;
    input.dataset.lat = it.lat; input.dataset.lng = it.lng;
    const form = input.form || input.closest('form');
    const pin = form && form.querySelector('input[name="siteCoords"]');
    if (pin && input.name === 'siteAddress' && it.exact) { pin.value = Number(it.lat).toFixed(6) + ', ' + Number(it.lng).toFixed(6); toast('Site pin filled in from the address.', 'ok'); }
    addrClose();
    input.dispatchEvent(new Event('change', { bubbles: true }));
    if (it.exact && state.session && ['admin', 'manager', 'staff', 'driver'].includes(state.session.role)) {
      fetch('/api/route/geocache', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items: [{ address: it.label, lat: it.lat, lng: it.lng, formatted: it.label, precision: 'house', partial: false }] }) }).catch(() => {});
    }
  }
  function setupAddressSuggestions() {
    document.addEventListener('input', (e) => {
      const el = e.target;
      if (!isAddressInput(el)) return;
      addrUi.input = el; el.setAttribute('autocomplete', 'off'); el.setAttribute('aria-autocomplete', 'list');
      delete el.dataset.lat; delete el.dataset.lng;
      clearTimeout(addrUi.timer);
      const q = el.value.trim();
      if (q.length < 3) { addrClose(); return; }
      addrUi.timer = setTimeout(async () => {
        try { const items = await addrFetch(q); if (addrUi.input === el && document.activeElement === el && el.value.trim() === q) addrRender(items, el); }
        catch (err) { if (err && err.name !== 'AbortError') addrClose(); }
      }, 300);
    });
    document.addEventListener('keydown', (e) => {
      if (!addrUi.box || e.target !== addrUi.input) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); addrHighlight(addrUi.active + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); addrHighlight(addrUi.active - 1); }
      else if (e.key === 'Enter' && addrUi.active >= 0) { e.preventDefault(); addrPick(addrUi.active); }
      else if (e.key === 'Escape') { addrClose(); }
    });
    document.addEventListener('focusout', (e) => { if (e.target === addrUi.input) setTimeout(() => { if (document.activeElement !== addrUi.input) addrClose(); }, 150); });
    window.addEventListener('resize', addrPosition);
    if (window.visualViewport) window.visualViewport.addEventListener('resize', addrPosition);
    document.addEventListener('scroll', addrPosition, true);
  }
  setupAddressSuggestions();

  document.addEventListener('click', async (e) => {
    const target = e.target;
    const el = target && target.closest ? target.closest('[data-action]') : null;
    if (!el) return;
    // The modal backdrop only reacts when the backdrop itself is clicked.
    if (el.dataset.action === 'modal-backdrop' && target !== el) return;
    const fn = ACTIONS[el.dataset.action];
    if (!fn) return;
    e.preventDefault();
    if (isViewOnly() && VIEW_ONLY_BLOCKED.test(el.dataset.action)) { toast('Your login is view only. Ask a Main Admin or Admin to make changes.', 'err'); return; }
    try {
      await fn(el, e);
    } catch (err) {
      console.error('UMA action failed:', err);
      toast((err && err.message) ? err.message : 'That action could not be completed. Please try again.', 'err');
    }
  });
  // Paste a screenshot (Ctrl/Cmd+V) on Daily Entry to read it.
  document.addEventListener('paste', (e) => {
    if (state.route !== 'entry' || state.bulkBusy) return;
    const files = [...((e.clipboardData && e.clipboardData.files) || [])].filter((f) => /^image\//.test(f.type));
    if (!files.length) return;
    e.preventDefault(); addRecordsFromPictures(files);
  });
  document.addEventListener('change', (e) => {
    const el = e.target.closest('[data-onchange]');
    if (!el) return;
    if (isViewOnly() && VIEW_ONLY_CHANGES.test(el.dataset.onchange)) { toast('Your login is view only.', 'err'); return; }
    const fn = CHANGE_HANDLERS[el.dataset.onchange];
    if (fn) fn(el, e);
  });
  // Settings: driver documents, notifications, security (Main Admins)
  const platformUi = { data: null, loading: false, error: '', running: false, types: null };
  const prefsUi = { data: null, loading: false };
  async function apiJson(path, method, body) {
    const r = await fetch(path, { method: method || 'GET', headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'That did not work.');
    return data;
  }
  async function loadPlatform(force) {
    if (platformUi.loading || (platformUi.data && !force)) return;
    platformUi.loading = true;
    try { platformUi.data = await apiJson('/api/settings/platform'); platformUi.types = platformUi.data.compliance.documentTypes.map((t) => Object.assign({}, t)); platformUi.error = ''; }
    catch (e) { platformUi.error = e.message; }
    finally { platformUi.loading = false; }
    if (state.route === 'settings') renderView();
  }
  async function savePlatform(part, okMsg) {
    try { platformUi.data = await apiJson('/api/settings/platform', 'PUT', part); platformUi.types = platformUi.data.compliance.documentTypes.map((t) => Object.assign({}, t)); toast(okMsg, 'ok'); renderView(); }
    catch (e) { toast(e.message, 'err'); }
  }
  function checkSummary(c) {
    if (!c) return 'The check hasn\u2019t run yet. It runs by itself every morning.';
    const how = { schedule: 'automatically', cron: 'automatically', manual: 'by hand' }[c.trigger] || '';
    return `Last run ${fmtWhen(c.ranAt)} ${how}: ${checkCounts(c)}`;
  }
  function checkCounts(c) {
    return `${c.reminders} reminder${c.reminders === 1 ? '' : 's'} sent, ${c.expiredMarked} document${c.expiredMarked === 1 ? '' : 's'} expired, ${c.driversOverdue} driver${c.driversOverdue === 1 ? '' : 's'} overdue.`;
  }
  function platformSettingsCards() {
    if (!(state.session && state.session.role === 'admin' && hasPerm('settings.manage'))) return '';
    if (!platformUi.data) {
      loadPlatform();
      return `<div class="card" style="margin-bottom:18px;"><h3>Driver documents, notifications &amp; security</h3><p class="helptext">${platformUi.error ? esc(platformUi.error) : 'Loading…'}</p></div>`;
    }
    const d = platformUi.data, c = d.compliance, sec = d.security, types = platformUi.types || c.documentTypes;
    const expirySel = (t, i) => `<select data-onchange="ps-type-field" data-i="${i}" data-k="expiry" aria-label="Expiry date">
      ${[['required', 'Expiry date required'], ['optional', 'Expiry date optional'], ['none', 'No expiry date']].map(([v, l]) => `<option value="${v}" ${t.expiry === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
    const typeRows = types.map((t, i) => `<tr>
        <td><input type="text" value="${esc(t.label)}" data-onchange="ps-type-field" data-i="${i}" data-k="label" aria-label="Document name" style="min-width:180px;"></td>
        <td><label class="inline-check"><input type="checkbox" ${t.required ? 'checked' : ''} data-onchange="ps-type-field" data-i="${i}" data-k="required"> Required</label></td>
        <td>${expirySel(t, i)}</td>
        <td><button class="btn btn-sm btn-danger" data-action="ps-type-remove" data-i="${i}" aria-label="Remove ${esc(t.label)}">Remove</button></td>
      </tr>`).join('');
    const def = d.notifications.defaults, T = d.notifications.types;
    const on = (ch, k) => (typeof (def[ch] || {})[k] === 'boolean' ? def[ch][k] : !!T[k][ch]);
    const notifRows = Object.entries(T).map(([k, t]) => `<tr><td>${esc(t.label)}</td>
        <td class="num"><input type="checkbox" name="email.${k}" ${on('email', k) ? 'checked' : ''} aria-label="Email: ${esc(t.label)}"></td>
        <td class="num"><input type="checkbox" name="sms.${k}" ${on('sms', k) ? 'checked' : ''} ${d.smsAvailable ? '' : 'disabled'} aria-label="Text: ${esc(t.label)}"></td></tr>`).join('');
    return `
      <div class="card" style="margin-bottom:18px;" id="ps-documents">
        <h3 style="margin-bottom:4px;">Driver documents</h3>
        <p class="helptext" style="margin:0 0 14px;">The documents drivers upload when they register. Required documents must be approved before a driver can be approved.</p>
        <div class="table-wrap" style="margin-bottom:10px;"><table class="data"><thead><tr><th>Document</th><th>Required</th><th>Expiry</th><th></th></tr></thead><tbody>${typeRows}</tbody></table></div>
        <div class="manage-actions" style="margin-bottom:18px;">
          <button class="btn btn-sm" data-action="ps-type-add">+ Add document type</button>
          <button class="btn btn-sm btn-primary" data-action="ps-types-save">Save document types</button>
        </div>
        <form data-onsubmit="ps-compliance-save">
          <div class="field-row" style="margin-bottom:12px;">
            <div class="field"><label class="field-label">Send reminders this many days before expiry</label><input type="text" name="reminderDays" value="${esc(c.reminderDays.join(', '))}" inputmode="numeric"><div class="helptext">Separate with commas. 0 means on the day it expires.</div></div>
            <div class="field"><label class="field-label">After expiry, remind every (days)</label><input type="number" name="overdueEveryDays" min="1" max="60" value="${c.overdueEveryDays}"></div>
          </div>
          <div class="field"><label class="inline-check"><input type="checkbox" name="registrationOpen" ${c.registrationOpen ? 'checked' : ''}> Let new drivers register themselves (only for companies with registration turned on)</label></div>
          <div class="field" style="margin-bottom:12px;"><label class="inline-check"><input type="checkbox" name="blockOverdueDrivers" ${c.blockOverdueDrivers ? 'checked' : ''}> Stop drivers with an expired required document from recording work</label></div>
          <button class="btn btn-primary" type="submit">Save reminder settings</button>
        </form>
        <div style="margin-top:18px;padding-top:16px;border-top:1px solid var(--line);display:flex;gap:12px;align-items:center;flex-wrap:wrap;">
          <p class="helptext" style="margin:0;flex:1;min-width:240px;" id="ps-last-check">${esc(checkSummary(d.lastCheck))}</p>
          <button class="btn btn-sm" data-action="ps-run-check" ${platformUi.running ? 'disabled' : ''}>${platformUi.running ? 'Checking…' : 'Run the check now'}</button>
        </div>
      </div>

      <div class="card" style="margin-bottom:18px;" id="ps-notifications">
        <h3 style="margin-bottom:4px;">Notification defaults</h3>
        <p class="helptext" style="margin:0 0 14px;">What everyone gets by email or text unless they change it on their My account page. Notices always appear in the app.${d.smsAvailable ? '' : ' Text messages are off (they cost about 5c each).'}</p>
        ${d.emailAvailable
          ? `<div class="banner ${d.email && d.email.testSender ? 'banner-warn' : 'banner-ok'}"><strong>${d.email && d.email.testSender ? 'Emails only reach your own Resend inbox for now' : `Emails are sent from ${esc(d.email ? d.email.from : '')}`}</strong><span>${d.email && d.email.testSender ? 'Verify your domain in Resend and set MAIL_FROM in Cloudflare (for example office@yourdomain.com) so drivers and staff get them.' : 'Sent through Resend.'}</span></div>`
          : '<div class="banner banner-warn"><strong>Email isn\u2019t set up yet</strong><span>Add your Resend API key in Cloudflare as RESEND_API_KEY. Until then sign-in codes and reminders can\u2019t be emailed.</span></div>'}
        <div style="margin:0 0 14px;"><button type="button" class="btn btn-sm" data-action="ps-test-email">Send a test email to me</button></div>
        <form data-onsubmit="ps-notifications-save">
          <div class="table-wrap" style="margin-bottom:12px;"><table class="data compact-table"><thead><tr><th>When</th><th class="num">Email</th><th class="num">Text</th></tr></thead><tbody>${notifRows}</tbody></table></div>
          <button class="btn btn-primary" type="submit">Save notification defaults</button>
        </form>
      </div>

      <div class="card" style="margin-bottom:18px;" id="ps-security">
        <h3 style="margin-bottom:4px;">Sign-in security</h3>
        <p class="helptext" style="margin:0 0 14px;">Everyone enters a 6-digit code after their password or PIN, emailed to them or from an authenticator app. Main Admins, Admins, Managers and Staff also need a strong password.</p>
        <form data-onsubmit="ps-security-save">
          <div class="field-row" style="margin-bottom:12px;">
            <div class="field"><label class="field-label">Sign out after inactivity (minutes)</label><input type="number" name="idleMinutes" min="5" max="240" value="${sec.idleMinutes}"></div>
            <div class="field"><label class="field-label">Admin and staff sessions last (hours)</label><input type="number" name="elevatedSessionHours" min="1" max="24" value="${sec.elevatedSessionHours}"></div>
            <div class="field"><label class="field-label">Driver and labour sessions last (days)</label><input type="number" name="portalSessionDays" min="1" max="60" value="${sec.portalSessionDays}"></div>
          </div>
          <div class="field-row" style="margin-bottom:12px;">
            <div class="field"><label class="field-label">Lock a login after this many wrong attempts</label><input type="number" name="maxFailedAttempts" min="3" max="10" value="${sec.maxFailedAttempts}"></div>
            <div class="field"><label class="field-label">Keep it locked for (minutes)</label><input type="number" name="lockMinutes" min="5" max="1440" value="${sec.lockMinutes}"></div>
          </div>
          <p class="helptext">Changes apply from the next sign-in or page load.</p>
          <button class="btn btn-primary" type="submit">Save security settings</button>
        </form>
      </div>`;
  }

  // My Account: which notifications reach me by email / text
  async function loadPrefs(force) {
    if (prefsUi.loading || (prefsUi.data && !force)) return;
    prefsUi.loading = true;
    try { prefsUi.data = await apiJson('/api/notifications/preferences'); } catch (e) { prefsUi.data = { error: e.message }; }
    finally { prefsUi.loading = false; }
    if (state.route === 'account') renderView();
  }
  const PORTAL_TYPES = ['document_approved', 'document_rejected', 'document_expiring', 'document_expired', 'info_requested', 'driver_approved', 'driver_rejected', 'driver_suspended', 'security'];
  function notificationPrefsCard() {
    if (!prefsUi.data) { loadPrefs(); return '<div class="card" style="margin-top:16px;"><h3>Notifications</h3><p class="helptext">Loading…</p></div>'; }
    const d = prefsUi.data;
    if (d.error) return `<div class="card" style="margin-top:16px;"><h3>Notifications</h3><p class="helptext">${esc(d.error)}</p></div>`;
    const portal = ['driver', 'labour'].includes((state.session || {}).role);
    const keys = Object.keys(d.types).filter((k) => !portal || PORTAL_TYPES.includes(k));
    const on = (ch, k) => {
      const own = (d.prefs[ch] || {})[k]; if (typeof own === 'boolean') return own;
      const g = (d.defaults[ch] || {})[k]; if (typeof g === 'boolean') return g;
      return !!d.types[k][ch];
    };
    const rows = keys.map((k) => `<tr><td>${esc(d.types[k].label)}</td>
      <td class="num"><input type="checkbox" name="email.${k}" ${on('email', k) ? 'checked' : ''} ${d.email ? '' : 'disabled'} aria-label="Email: ${esc(d.types[k].label)}"></td>
      ${d.smsAvailable ? `<td class="num"><input type="checkbox" name="sms.${k}" ${on('sms', k) ? 'checked' : ''} aria-label="Text: ${esc(d.types[k].label)}"></td>` : ''}</tr>`).join('');
    return `<div class="card" style="margin-top:16px;">
      <h3 style="margin-bottom:4px;">Notifications</h3>
      <p class="helptext" style="margin:0 0 14px;">Everything appears under the bell. Choose what also comes ${d.smsAvailable ? 'by email or text' : 'by email'}.${d.email ? ` Emails go to ${esc(d.email)}.` : ' Ask a Main Admin to add your email address to get emails.'}</p>
      <form data-onsubmit="account-prefs-save">
        <div class="table-wrap" style="margin-bottom:12px;"><table class="data compact-table"><thead><tr><th>When</th><th class="num">Email</th>${d.smsAvailable ? '<th class="num">Text</th>' : ''}</tr></thead><tbody>${rows}</tbody></table></div>
        <button class="btn btn-primary" type="submit">Save my notification choices</button>
      </form></div>`;
  }
  function checkboxPrefs(form, keys) {
    const out = { email: {}, sms: {} };
    form.querySelectorAll('input[type=checkbox][name]').forEach((cb) => {
      const [ch, k] = cb.name.split('.');
      if (out[ch] && (!keys || keys.includes(k)) && !cb.disabled) out[ch][k] = cb.checked;
    });
    return out;
  }
  const PLATFORM_ACTIONS = {
    'ps-type-add': () => { platformUi.types.push({ key: '', label: '', required: false, expiry: 'optional' }); renderView(); },
    'ps-type-remove': (el) => { platformUi.types.splice(Number(el.dataset.i), 1); renderView(); },
    'ps-types-save': () => {
      if (platformUi.types.some((t) => !String(t.label || '').trim())) { toast('Give every document type a name.', 'err'); return; }
      savePlatform({ compliance: { documentTypes: platformUi.types } }, 'Document types saved.');
    },
    'ps-test-email': async (el) => {
      el.disabled = true;
      try { const r = await apiJson('/api/settings/test-email', 'POST', {}); toast(`Test email sent to ${r.to}.`, 'ok'); }
      catch (e) { toast(e.message, 'err'); }
      finally { el.disabled = false; }
    },
    'ps-run-check': async () => {
      platformUi.running = true; renderView();
      try { const r = await apiJson('/api/jobs/compliance', 'POST', {}); platformUi.data.lastCheck = r.summary; toast('Done: ' + checkCounts(r.summary), 'ok'); }
      catch (e) { toast(e.message, 'err'); }
      finally { platformUi.running = false; renderView(); }
    },
  };
  const PLATFORM_CHANGES = {
    'ps-type-field': (el) => {
      const t = platformUi.types[Number(el.dataset.i)]; if (!t) return;
      t[el.dataset.k] = el.type === 'checkbox' ? el.checked : el.value;
    },
  };
  const PLATFORM_SUBMITS = {
    'ps-compliance-save': (form) => {
      const fd = new FormData(form);
      savePlatform({ compliance: { reminderDays: String(fd.get('reminderDays') || ''), overdueEveryDays: Number(fd.get('overdueEveryDays')), registrationOpen: fd.has('registrationOpen'), blockOverdueDrivers: fd.has('blockOverdueDrivers') } }, 'Reminder settings saved.');
    },
    'ps-notifications-save': (form) => savePlatform({ notifications: checkboxPrefs(form) }, 'Notification defaults saved.'),
    'ps-security-save': (form) => {
      const fd = new FormData(form), security = {};
      ['idleMinutes', 'elevatedSessionHours', 'portalSessionDays', 'maxFailedAttempts', 'lockMinutes'].forEach((k) => { security[k] = Number(fd.get(k)); });
      savePlatform({ security }, 'Security settings saved.');
    },
    'account-prefs-save': async (form) => {
      const d = prefsUi.data;
      // Keep choices for types this page doesn't show (e.g. admin-only ones).
      // Store only choices that differ from the default, so later changes to
      // the defaults still reach this person for everything else.
      const shown = checkboxPrefs(form);
      const merged = { email: Object.assign({}, d.prefs.email), sms: Object.assign({}, d.prefs.sms) };
      ['email', 'sms'].forEach((ch) => Object.entries(shown[ch]).forEach(([k, v]) => {
        const g = (d.defaults[ch] || {})[k];
        const def = typeof g === 'boolean' ? g : !!d.types[k][ch];
        if (v === def) delete merged[ch][k]; else merged[ch][k] = v;
      }));
      try { const r = await apiJson('/api/notifications/preferences', 'PUT', merged); d.prefs = r.prefs; toast('Notification choices saved.', 'ok'); }
      catch (e) { toast(e.message, 'err'); }
    },
  };
  Object.assign(ACTIONS, USER_ACTIONS, ONB_ACTIONS, PLATFORM_ACTIONS, ENQ_ACTIONS);
  Object.assign(SUBMIT_HANDLERS, USER_SUBMITS, ONB_SUBMITS, PLATFORM_SUBMITS);
  Object.assign(CHANGE_HANDLERS, USER_CHANGES, ONB_CHANGES, PLATFORM_CHANGES);
  // Remember the Start/Finish choices on an unfinished route too.
  ['input', 'change'].forEach((type) => document.addEventListener(type, (e) => {
    const f = e.target && e.target.closest && e.target.closest('form[data-onsubmit="route-plan"]');
    if (!f || !routeUi.draft || !e.target.name) return;
    routeUi.draft.form = Object.assign(routeUi.draft.form || {}, { [e.target.name]: e.target.value });
    saveRouteDraftSoon();
  }));
  document.addEventListener('input', (e) => {
    const f = e.target && e.target.closest && e.target.closest('#gate form');
    if (f) updatePasswordRules(f);
  });
  document.addEventListener('submit', async (e) => {
    const form = e.target && e.target.closest ? e.target.closest('[data-onsubmit]') : null;
    if (!form) return;
    e.preventDefault();
    const fn = SUBMIT_HANDLERS[form.dataset.onsubmit];
    if (!fn || form.dataset.submitting === 'true') return;
    form.dataset.submitting = 'true';
    const submitButton = form.querySelector('button[type="submit"]');
    if (submitButton) {
      submitButton.disabled = true;
      submitButton.setAttribute('aria-busy', 'true');
      submitButton.dataset.originalLabel = submitButton.textContent;
      submitButton.textContent = 'Please wait…';
    }
    try {
      await fn(form);
    } catch (err) {
      console.error('UMA form submission failed:', err);
      toast((err && err.message) ? err.message : 'Unable to complete this action. Please try again.', 'err');
    } finally {
      if (form.isConnected) {
        delete form.dataset.submitting;
        if (submitButton && submitButton.isConnected) {
          submitButton.disabled = false;
          submitButton.removeAttribute('aria-busy');
          if (submitButton.dataset.originalLabel) submitButton.textContent = submitButton.dataset.originalLabel;
          delete submitButton.dataset.originalLabel;
        }
      }
    }
  });
  document.getElementById('hamburgerBtn') && document.getElementById('hamburgerBtn').addEventListener('click', () => {
    document.getElementById('mobilenav').classList.remove('hidden');
    document.getElementById('drawer-backdrop').classList.remove('hidden');
  });
  document.getElementById('drawer-backdrop').addEventListener('click', () => {
    document.getElementById('mobilenav').classList.add('hidden');
    document.getElementById('drawer-backdrop').classList.add('hidden');
  });
  window.addEventListener('hashchange', () => {
    const r = location.hash.replace('#', '');
    if (!state.session) { if (state.remoteDb && !/^(setup|register)/.test(r)) routeSignedOut(); return; }
    if (r) { state.route = r; renderSidebar(); renderView(); }
  });

  // A switch/logout in another tab should not leave this tab showing the
  // previous account's dashboard.
  window.addEventListener('storage', (event) => {
    if (event.key === SESSION_KEY && !event.newValue && state.session) showLoginGate();
  });

  // Public home page for signed-out visitors (markup in index.html).
  const homeEl = () => document.getElementById('home');
  const HOME_ANCHORS = ['about', 'services', 'contact'];
  function showHome(anchor) {
    const home = homeEl(); if (!home) return false;
    document.getElementById('shell').classList.add('hidden');
    document.getElementById('gate').classList.add('hidden');
    home.hidden = false;
    document.title = 'The Big Box Group | Labour hire and recruitment';
    const y = home.querySelector('[data-home-year]'); if (y) y.textContent = String(new Date().getFullYear());
    const target = anchor && document.getElementById(anchor);
    if (target) target.scrollIntoView(); else window.scrollTo(0, 0);
    homeMotion(home);
    return true;
  }
  // Home page motion: heading words rise in, sections settle as they scroll
  // into view, counters count up, the header firms up once you scroll.
  let homeMotionDone = false;
  function homeMotion(home) {
    if (homeMotionDone) return; homeMotionDone = true;
    const calm = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
    const h1 = home.querySelector('[data-home-words]');
    if (h1 && !calm) {
      const words = h1.textContent.trim().split(/\s+/);
      h1.setAttribute('aria-label', h1.textContent.trim());
      h1.innerHTML = words.map((w, i) => `<span class="u-word" aria-hidden="true" style="animation-delay:${0.15 + i * 0.09}s">${esc(w)}</span>`).join(' ');
    }
    const head = home.querySelector('.u-head');
    const onScroll = () => { if (head) head.classList.toggle('is-scrolled', window.scrollY > 40); };
    window.addEventListener('scroll', onScroll, { passive: true }); onScroll();
    const groups = [
      ['.u-hire-grid', 0], ['.u-about-media', 0], ['.u-about-grid > div:last-child', 0.12], ['.u-band h2', 0], ['.u-cta .u-wrap', 0],
      ['.u-svc-head', 0], ['.u-card', 0.07], ['.u-why-list li', 0.1], ['.u-why-grid > div:first-child h2', 0], ['.u-why-media', 0.1],
      ['.u-areas h2', 0], ['.u-areas-box', 0.1], ['.u-foot-grid > div', 0.08],
    ];
    const els = [];
    groups.forEach(([sel, step]) => home.querySelectorAll(sel).forEach((el, i) => { el.classList.add('u-reveal'); el.style.setProperty('--u-d', `${(i % 3) * step}s`); els.push(el); }));
    const fmt = (n) => Math.round(n).toLocaleString('en-AU');
    const countUp = (el) => {
      const target = Number(el.getAttribute('data-count')) || 0;
      if (calm) { el.textContent = fmt(target); return; }
      const t0 = performance.now(), dur = 1800;
      const step = (now) => { const k = Math.min(1, (now - t0) / dur); el.textContent = fmt(target * (1 - Math.pow(1 - k, 3))); if (k < 1) requestAnimationFrame(step); };
      el.textContent = '0'; requestAnimationFrame(step);
    };
    if (!('IntersectionObserver' in window) || calm) { els.forEach((el) => el.classList.add('is-in')); home.querySelectorAll('[data-count]').forEach(countUp); return; }
    const io = new IntersectionObserver((entries) => {
      entries.forEach((en) => {
        if (!en.isIntersecting) return;
        en.target.classList.add('is-in');
        en.target.querySelectorAll && en.target.querySelectorAll('[data-count]').forEach(countUp);
        if (en.target.hasAttribute && en.target.hasAttribute('data-count')) countUp(en.target);
        io.unobserve(en.target);
      });
    }, { threshold: 0.15, rootMargin: '0px 0px -40px 0px' });
    els.forEach((el) => io.observe(el));
    home.querySelectorAll('.u-hero-chips [data-count]').forEach((el) => io.observe(el));
  }
  function hideHome() { const home = homeEl(); if (home) home.hidden = true; }
  function openLoginFromHome() {
    hideHome();
    document.title = 'The Big Box Group';
    document.getElementById('gate').classList.remove('hidden');
    gateReset(state.accountSetupRequired ? 'signup' : 'login');
    renderGate();
    window.scrollTo(0, 0);
  }
  // What a signed-out visitor sees for a given address.
  function routeSignedOut() {
    const h = location.hash.replace('#', '');
    if (h === 'login' || state.accountSetupRequired || !homeEl()) return openLoginFromHome();
    showHome(HOME_ANCHORS.includes(h) ? h : '');
  }
  // Website pop-up forms ("Hire a labourer" from a service card, "Register for work").
  function openHomeModal(which, service) {
    const m = document.getElementById('homeModal'); if (!m) return;
    m.querySelectorAll('[data-modal]').forEach((d) => { d.hidden = d.getAttribute('data-modal') !== which; });
    m.querySelector('.u-modal-card').classList.toggle('light', which === 'job');
    const form = m.querySelector(`[data-modal="${which}"] form`);
    const msg = form.querySelector('.u-form-msg'); msg.textContent = ''; msg.className = 'u-form-msg';
    if (service) { const sel = form.querySelector('[name=service]'); if (sel) sel.value = service; }
    m.hidden = false; document.body.style.overflow = 'hidden';
    const first = form.querySelector('input:not(.u-hp), select'); if (first) first.focus();
  }
  function closeHomeModal() { const m = document.getElementById('homeModal'); if (m && !m.hidden) { m.hidden = true; document.body.style.overflow = ''; } }
  const HOME_OK = {
    hire: 'Thank you. Your request has been sent and our team will contact you shortly.',
    job: 'Thank you for registering. Our team will be in touch when a suitable role comes up.',
    newsletter: 'Thanks, you\u2019re subscribed.',
  };
  document.addEventListener('submit', async (e) => {
    const form = e.target.closest && e.target.closest('[data-home-form]');
    if (!form) return;
    e.preventDefault();
    const kind = form.getAttribute('data-home-form');
    const msg = form.querySelector('.u-form-msg'); const btn = form.querySelector('button[type=submit]');
    const bad = Array.from(form.querySelectorAll('[required]')).find((i) => !String(i.value).trim() || (i.type === 'email' && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(i.value.trim())));
    if (bad) { msg.className = 'u-form-msg err'; msg.textContent = `Please fill in ${(bad.getAttribute('aria-label') || bad.placeholder || (bad.closest('label') && bad.closest('label').firstChild.textContent) || 'this field').replace(/[:#]/g, '').trim().toLowerCase()}.`; bad.focus(); return; }
    const fields = {}; form.querySelectorAll('input[name], select[name], textarea[name]').forEach((i) => { if (i.name !== 'website') fields[i.name] = i.value; });
    btn.disabled = true; msg.className = 'u-form-msg'; msg.textContent = 'Sending\u2026';
    let r = null, data = {};
    try { r = await fetch('/api/public/enquiry', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-requested-with': 'uma' }, body: JSON.stringify({ kind, fields, website: (form.querySelector('[name=website]') || {}).value || '' }) }); data = await r.json().catch(() => ({})); } catch (err) { r = null; }
    btn.disabled = false;
    if (r && r.ok) { form.reset(); msg.className = 'u-form-msg ok'; msg.textContent = HOME_OK[kind]; }
    else { msg.className = 'u-form-msg err'; msg.textContent = (data && data.error) || 'Could not send. Please call us on 0401106029.'; }
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeHomeModal(); });
  document.addEventListener('click', (e) => {
    if (e.target && e.target.id === 'homeModal') { closeHomeModal(); return; }
    const t = e.target.closest && e.target.closest('[data-home-jump], [data-home-login], [data-home-top], [data-home-back], [data-home-menu], [data-home-job], [data-home-hire], [data-home-close], [data-home-city]');
    if (!t) return;
    if (t.hasAttribute('data-home-menu')) {
      const nav = document.getElementById('homeNav'); const open = nav.classList.toggle('open');
      t.setAttribute('aria-expanded', open ? 'true' : 'false'); return;
    }
    if (t.hasAttribute('data-home-close')) { closeHomeModal(); return; }
    if (t.hasAttribute('data-home-job')) { e.preventDefault(); openHomeModal('job'); return; }
    if (t.hasAttribute('data-home-hire')) { e.preventDefault(); openHomeModal('hire', t.getAttribute('data-home-hire')); return; }
    if (t.hasAttribute('data-home-city')) {
      const city = t.getAttribute('data-home-city');
      document.querySelectorAll('[data-home-city]').forEach((b) => { const on = b === t; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); });
      const map = document.querySelector('#home .u-map');
      if (map) { map.src = `https://www.google.com/maps?q=${encodeURIComponent(city + ', Australia')}&output=embed`; map.title = `Map of ${city}`; }
      return;
    }
    e.preventDefault();
    closeHomeModal();
    const nav = document.getElementById('homeNav'); if (nav) nav.classList.remove('open');
    if (t.hasAttribute('data-home-login')) { if (location.hash !== '#login') location.hash = 'login'; else openLoginFromHome(); return; }
    if (t.hasAttribute('data-home-back') || t.hasAttribute('data-home-top')) {
      try { history.pushState(null, '', location.pathname + location.search); } catch (err) { location.hash = ''; }
      showHome(''); return;
    }
    const id = (t.getAttribute('href') || '').replace('#', '');
    const target = document.getElementById(id);
    if (target) target.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  });
  window.addEventListener('popstate', () => { if (!state.session && state.remoteDb && !/^#(setup|register)/.test(location.hash)) routeSignedOut(); });

  // Boot
  async function boot2() {
    hideHome();
    document.getElementById('shell').classList.remove('hidden');
    startNotifications();
    const initialRoute = location.hash.replace('#', '') || 'dashboard';
    const first = initialRoute.split('/')[0];
    state.route = VIEWS[first] || MOVED_ROUTES[first] ? initialRoute : 'dashboard';
    const restored = await restoreRouteDraft();
    renderSidebar();
    renderView();
    if (restored) toast('Your unfinished route was brought back. Carry on where you left off.', 'ok');
  }

  async function boot() {
    await initDb();
    if (!state.remoteDb) {
      document.getElementById('shell').classList.add('hidden');
      document.getElementById('gate').classList.remove('hidden');
      document.getElementById('gate').innerHTML = `<div class="auth-wrap"><div class="auth-main"><div class="auth-card"><h1 class="auth-title">Can’t reach the server</h1><p class="auth-sub">The Big Box Group couldn’t connect. Check your internet connection, then try again.</p><button class="btn btn-primary auth-submit" type="button" id="gateRetry">Try again</button></div></div></div>`;
      document.getElementById('gateRetry').addEventListener('click', () => location.reload());
      return;
    }
    // An invite / setup link: #setup=<token>
    const setupToken = (location.hash.match(/^#setup=([^&]+)/) || [])[1];
    if (setupToken) {
      try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
      document.getElementById('shell').classList.add('hidden');
      document.getElementById('gate').classList.remove('hidden');
      const token = decodeURIComponent(setupToken);
      const r = await authCall('/api/auth/setup', { ticket: token });
      if (!r.ok) { gateReset('login', { error: r.data.error || 'This link has expired. Ask your administrator for a new one.' }); renderGate(); return; }
      if (r.data.needs.includes('password')) gateReset('setup-password', { ticket: token, needs: r.data.needs, name: r.data.name || '' });
      else gateReset('login', { message: 'Your login is ready. Sign in below.' });
      renderGate();
      return;
    }
    try {
      const status = await state.db.authStatus();
      state.accountSetupRequired = !status.hasAccounts;
      state.registrationAvailable = !!status.registrationOpen;
      const result = await state.db.authMe();
      state.session = sessionFromStaff(result.user);
      await loadAll();
      document.getElementById('gate').innerHTML = '';
      document.getElementById('gate').classList.add('hidden');
      boot2();
      startIdleTimer();
    } catch (error) {
      // A 401 is the normal signed-out state. Other errors are shown, never hidden.
      if (error && /Sign in required|401/i.test(error.message || '')) {
        state.session = null;
        state.staff = [];
        document.getElementById('shell').classList.add('hidden');
        document.getElementById('gate').classList.remove('hidden');
        if (/^#(register|invite=)/.test(location.hash) && typeof startRegistration === 'function') { hideHome(); startRegistration(); return; }
        routeSignedOut();
      } else {
        console.error('UMA startup failed:', error);
        document.getElementById('shell').classList.add('hidden');
        document.getElementById('gate').classList.remove('hidden');
        document.getElementById('gate').innerHTML = `<div class="auth-wrap"><div class="auth-main"><div class="auth-card"><h1 class="auth-title">Something went wrong</h1><p class="auth-sub">The Big Box Group couldn’t start. Please try again, or contact your administrator if this keeps happening.</p><button class="btn btn-primary auth-submit" type="button" id="gateRetry">Try again</button></div></div></div>`;
        document.getElementById('gateRetry').addEventListener('click', () => location.reload());
      }
    }
  }

  // Labour roster (simple, separate from Drivers)
  //
  // A Labour entry is a name + mobile number + one or both work types
  // (Delivery Person / Warehouse - the same person can be "multipurpose")
  // + a Company link. Creating one also creates its own mobile-number +
  // PIN login in the same step - unlike Drivers, there's no separate
  // "grant login" action, since a Labour record without a login isn't
  // useful yet. Once logged in, a Labour person's "operation" is logging
  // their hours each day (see the Labour Work Log section below), which
  // feeds both Labour Logs review and the Invoice generator.
  const labourUi = { search: '', tab: 'active' };
  const LABOUR_TYPE_LABEL = { delivery_person: 'Delivery Person', warehouse: 'Warehouse' };
  function labourCompanyLabel(l) {
    const c = state.companies.find((x) => x.id === l.companyId);
    return c ? c.name : '—';
  }
  // Two independent rates exist per work type, and they are never the same
  // figure: the Company's rate is the BILL rate (what the invoice charges
  // that company), while the Labour person's own rate is the PAY rate (what
  // they're actually paid). A log's hours get multiplied by both, so an
  // invoice always bills at the company's rate while cost-visibility views
  // can show the worker's pay and the resulting margin alongside it.
  // A Labour-type company has one hourly bill rate (what it's charged),
  // regardless of what kind of work happens on a given day; a labour person
  // has their own single hourly pay rate (what they're paid) - the two are
  // never the same figure, and the difference is the margin. `workType` is
  // accepted (and ignored) on the *ForType helpers purely so existing call
  // sites that still pass it keep working unchanged.
  function companyBillRate(company) {
    if (!company) return 0;
    if (company.rate !== undefined) return Number(company.rate) || 0;
    // backward-compat fallback for companies saved before the single-rate model
    return Number(company.deliveryRate) || Number(company.warehouseRate) || 0;
  }
  function labourPayRate(labour) {
    if (!labour) return 0;
    if (labour.payRate !== undefined) return Number(labour.payRate) || 0;
    // backward-compat fallback for labour saved before the single-rate model
    return Number(labour.deliveryPayRate) || Number(labour.warehousePayRate) || 0;
  }

  // Rate Cards - per-company, per-labour-category, effective-dated rate
  // tiers (Standard/Overtime/Saturday/Sunday/Public Holiday/Night/Casual),
  // tracked on BOTH sides (worker pay vs client billing) so margin can
  // always be shown. Each rateCards doc is one immutable version; adding a
  // new one (rather than editing an old one) IS the rate-history record -
  // resolveRateCard() always picks the version whose effectiveDate is the
  // latest one on/before the date the work happened, so a rate change
  // never rewrites an already-logged shift (that log snapshotted its own
  // amounts at clock-out time - see 'labour-clock-out').
  // When a company/category has no rate card at all yet, everything below
  // falls back to the flat companyBillRate()/labourPayRate() figures so a
  // simple one-rate setup (the common case) still works with zero setup.
  const TIER_KEYS = ['standard', 'overtime', 'saturday', 'sunday', 'publicHoliday', 'night', 'casual'];
  const TIER_LABEL = { standard: 'Standard', overtime: 'Overtime', saturday: 'Saturday', sunday: 'Sunday', publicHoliday: 'Public Holiday', night: 'Night', casual: 'Casual' };
  function companyCategories(companyId) {
    const cats = ['Standard'];
    state.rateCards.filter((r) => r.companyId === companyId).forEach((r) => { if (!cats.includes(r.category)) cats.push(r.category); });
    return cats;
  }
  function rateCardsFor(companyId, category) {
    return state.rateCards.filter((r) => r.companyId === companyId && r.category === category).sort((a, b) => (a.effectiveDate || '').localeCompare(b.effectiveDate || ''));
  }
  function resolveRateCard(companyId, category, dateStr) {
    let cards = rateCardsFor(companyId, category || 'Standard').filter((r) => r.effectiveDate <= dateStr);
    if (!cards.length && category && category !== 'Standard') cards = rateCardsFor(companyId, 'Standard').filter((r) => r.effectiveDate <= dateStr);
    return cards.length ? cards[cards.length - 1] : null;
  }
  function tierRateValue(card, tier, side) {
    const key = side + tier.charAt(0).toUpperCase() + tier.slice(1);
    return Number(card[key]) || 0;
  }
  // Which tier applies for a given calendar date, before any OT/night/casual
  // refinement - a public holiday or weekend always wins over those.
  function resolveDayTier(dateStr) {
    if ((state.settings.publicHolidays || []).includes(dateStr)) return 'publicHoliday';
    const dow = new Date(dateStr + 'T00:00:00').getDay();
    if (dow === 6) return 'saturday';
    if (dow === 0) return 'sunday';
    return 'standard';
  }
  function isNightShift(startTime) {
    if (!startTime) return false;
    const s = timeToDecimal(state.settings.nightShiftStart || '18:00');
    const e = timeToDecimal(state.settings.nightShiftEnd || '06:00');
    const t = timeToDecimal(startTime);
    return s > e ? (t >= s || t < e) : (t >= s && t < e);
  }
  // Splits a block of hours into one or more tier segments. A weekday
  // "standard" block itself splits further into Standard + Overtime once it
  // crosses settings.overtimeThresholdHours. Casual/Night only apply on an
  // otherwise-standard weekday (a public holiday or weekend rate always wins).
  function computeHourBreakdown(dateStr, startTime, hours, employmentType) {
    const dayTier = resolveDayTier(dateStr);
    if (dayTier !== 'standard') return [{ tier: dayTier, hours }];
    if (employmentType === 'Casual') return [{ tier: 'casual', hours }];
    if (isNightShift(startTime)) return [{ tier: 'night', hours }];
    const otThreshold = Number(state.settings.overtimeThresholdHours) || 8;
    if (hours > otThreshold) {
      return [{ tier: 'standard', hours: otThreshold }, { tier: 'overtime', hours: Math.round((hours - otThreshold) * 100) / 100 }];
    }
    return [{ tier: 'standard', hours }];
  }
  // The one function shifts/logs/invoices all go through to get pay & bill
  // amounts. Returns { lines, payAmount, billAmount, marginAmount, usedRateCard }.
  // `lines` is null when no rate card exists yet (flat-rate fallback mode).
  function summarizeShiftCost(company, labour, category, dateStr, startTime, hours) {
    const companyId = company ? company.id : null;
    const employmentType = labour ? (labour.employmentType || 'Standard') : 'Standard';
    const segments = computeHourBreakdown(dateStr, startTime, hours, employmentType);
    const card = companyId ? resolveRateCard(companyId, category, dateStr) : null;
    if (!card) {
      const payAmount = Math.round(hours * (labourPayRate(labour) || Number(company && company.labourPayRate) || 0) * 100) / 100;
      const billAmount = Math.round(hours * companyBillRate(company) * 100) / 100;
      return { lines: null, payAmount, billAmount, marginAmount: Math.round((billAmount - payAmount) * 100) / 100, usedRateCard: false };
    }
    let payAmount = 0, billAmount = 0;
    const lines = segments.map((seg) => {
      const payRate = tierRateValue(card, seg.tier, 'pay');
      const billRate = tierRateValue(card, seg.tier, 'bill');
      const payAmt = Math.round(seg.hours * payRate * 100) / 100;
      const billAmt = Math.round(seg.hours * billRate * 100) / 100;
      payAmount += payAmt; billAmount += billAmt;
      return { tier: seg.tier, hours: seg.hours, payRate, billRate, payAmount: payAmt, billAmount: billAmt };
    });
    payAmount = Math.round(payAmount * 100) / 100; billAmount = Math.round(billAmount * 100) / 100;
    return { lines, payAmount, billAmount, marginAmount: Math.round((billAmount - payAmount) * 100) / 100, usedRateCard: true, card };
  }
  function tierBreakdownLabel(lines) {
    if (!lines || !lines.length) return '';
    return lines.map((l) => `${TIER_LABEL[l.tier] || l.tier} ${l.hours}h`).join(' + ');
  }

  function labourRateLabel(l) {
    const c = state.companies.find((x) => x.id === l.companyId);
    return c ? `${fmtMoney(companyBillRate(c))}/hr` : '—';
  }
  function labourPayRateLabel(l) {
    return `${fmtMoney(labourPayRate(l))}/hr`;
  }
  function labourCompanyOptions() {
    return activeCompanies().filter((c) => (c.type || 'delivery') === 'labour');
  }
  function viewLabour() {
    let rows = state.labour.filter((l) => (labourUi.tab === 'active' ? l.active !== false : l.active === false));
    if (labourUi.search.trim()) {
      const q = labourUi.search.toLowerCase();
      rows = rows.filter((l) => (l.name || '').toLowerCase().includes(q) || (l.mobile || '').includes(q));
    }
    const body = rows.length ? rows.map((l) => `
      <tr>
        <td><div class="avatar" style="width:26px;height:26px;font-size:.68rem;">${esc((l.name || '?').slice(0, 2).toUpperCase())}</div></td>
        <td>${esc(l.name)}</td>
        <td>${esc(l.mobile || '—')}</td>
        <td>${(l.labourTypes || []).map((t) => `<span class="pill pill-other">${esc(LABOUR_TYPE_LABEL[t] || t)}</span>`).join(' ') || '—'}</td>
        <td>${esc(labourCompanyLabel(l))}</td>
        <td class="tnum" style="white-space:nowrap;">${esc(labourRateLabel(l))}</td>
        <td class="tnum" style="white-space:nowrap;">${esc(labourPayRateLabel(l))}</td>
        <td>${l.active !== false ? '<span class="pill pill-paid">Active</span>' : '<span class="pill pill-cancelled">Inactive</span>'}</td>
        <td style="white-space:nowrap;">
          <button class="btn btn-sm" data-action="labour-edit" data-id="${l.id}">Edit</button>
          <button class="btn btn-sm" data-action="labour-reset-pin" data-id="${l.id}">Reset PIN</button>
          ${l.active !== false
            ? `<button class="btn btn-sm btn-danger" data-action="labour-deactivate" data-id="${l.id}">Deactivate</button>`
            : `<button class="btn btn-sm" data-action="labour-reactivate" data-id="${l.id}">Reactivate</button>`}
          ${isAdmin() ? `<button class="btn btn-sm btn-danger" data-action="labour-delete-account" data-id="${l.id}">Delete account</button>` : ''}
        </td>
      </tr>
    `).join('') : `<tr><td colspan="9"><div class="empty-state">No ${labourUi.tab} labour found.</div></td></tr>`;
    return `
      <div class="view-header">
        <div><h1>Labour</h1><div class="sub">${state.labour.length} total — each has their own mobile-number login and logs their own hours</div></div>
        <button class="btn btn-primary" data-action="labour-add">+ Add labour</button>
      </div>
      <div class="toolbar">
        <button class="btn btn-sm ${labourUi.tab === 'active' ? 'btn-primary' : ''}" data-action="labour-tab" data-tab="active">Active</button>
        <button class="btn btn-sm ${labourUi.tab === 'inactive' ? 'btn-primary' : ''}" data-action="labour-tab" data-tab="inactive">Inactive</button>
        <div class="search-input grow"><span class="ic">⌕</span><input type="text" placeholder="Search name or mobile…" value="${esc(labourUi.search)}" data-onchange="labour-search"></div>
      </div>
      <div class="table-wrap">
        <table class="data"><thead><tr><th></th><th>Name</th><th>Mobile</th><th>Type</th><th>Company</th><th>Bill Rate</th><th>Pay Rate</th><th>Status</th><th>Actions</th></tr></thead><tbody>${body}</tbody></table>
      </div>
      <p class="helptext" style="margin-top:12px;">Bill Rate is what the company is charged; Pay Rate is what this person is paid — the difference is your margin. A labour person logs in on their own phone and logs their hours each day — see Labour Logs to review and approve them, and Invoices to bill the company for approved hours.</p>
    `;
  }
  function labourModal(labour) {
    const isEdit = !!labour;
    const types = isEdit ? (labour.labourTypes || []) : ['warehouse'];
    const companies = labourCompanyOptions();
    const companyOpts = companies.map((c) => `<option value="${c.id}" ${isEdit && labour.companyId === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
    openModal(`
      <div class="modal-head"><h3>${isEdit ? 'Edit labour' : 'Add labour'}</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      <form data-onsubmit="labour-save" data-id="${isEdit ? labour.id : ''}">
        <div class="field" style="margin-bottom:12px;"><label class="field-label">Name</label><input type="text" name="name" value="${isEdit ? esc(labour.name) : ''}" required></div>
        <div class="field" style="margin-bottom:12px;"><label class="field-label">Mobile number</label><input type="tel" inputmode="numeric" name="mobile" value="${isEdit ? esc(labour.mobile || '') : ''}" required></div>
        <div class="field" style="margin-bottom:12px;">
          <label class="field-label">Type (select one or both — a "multipurpose" labour can do either)</label>
          <div class="checkbox-row"><label><input type="checkbox" name="labourTypes" value="delivery_person" ${types.includes('delivery_person') ? 'checked' : ''}> Delivery Person</label></div>
          <div class="checkbox-row"><label><input type="checkbox" name="labourTypes" value="warehouse" ${types.includes('warehouse') ? 'checked' : ''}> Warehouse</label></div>
        </div>
        <div class="field" style="margin-bottom:12px;">
          <label class="field-label">Company</label>
          ${companies.length ? `<select name="companyId"><option value="">— None —</option>${companyOpts}</select>` : `<p class="helptext" style="margin:0;">No Labour-type companies yet — add one on the Companies page first, then assign it here.</p>`}
        </div>
        <div class="field" style="margin-bottom:12px;">
          <label class="field-label">Pay rate ($/hr) — fallback, used only where no rate card applies; separate from what the company is billed</label>
          <input type="number" step="0.01" min="0" name="payRate" value="${isEdit ? (labourPayRate(labour) || 0) : ''}">
        </div>
        <div class="field" style="margin-bottom:12px;">
          <label class="field-label">Employment type</label>
          <select name="employmentType"><option value="Standard" ${isEdit && (labour.employmentType || 'Standard') === 'Standard' ? 'selected' : ''}>Standard</option><option value="Casual" ${isEdit && labour.employmentType === 'Casual' ? 'selected' : ''}>Casual</option></select>
          <p class="helptext" style="margin:4px 0 0;">Drives which rate-card tier applies on an otherwise-standard weekday (Casual rate vs Standard/Overtime).</p>
        </div>
        <div class="field"><label class="field-label">${isEdit ? 'New 4-digit PIN (leave blank to keep current)' : '4-digit PIN for login'}</label><input type="password" name="pin" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" ${isEdit ? '' : 'required'}></div>
        <p class="helptext" style="margin:10px 0 0;">${isEdit ? "This person's login uses the mobile number above." : "This mobile number + PIN becomes this person's own login."}</p>
        <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px;">
          <button type="button" class="btn" data-action="modal-close">Cancel</button>
          <button type="submit" class="btn btn-primary">${isEdit ? 'Save changes' : 'Add labour & create login'}</button>
        </div>
      </form>
    `);
  }
  function labourResetPinModal(labourId) {
    openModal(`
      <div class="modal-head"><h3>Reset PIN</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      <form data-onsubmit="labour-reset-pin-save" data-id="${labourId}">
        <div class="field"><label class="field-label">New 4-digit PIN</label><input type="password" name="pin" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" required></div>
        <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px;"><button type="button" class="btn" data-action="modal-close">Cancel</button><button type="submit" class="btn btn-primary">Save</button></div>
      </form>
    `);
  }

  Object.assign(ACTIONS, {
    'labour-add': () => labourModal(null),
    'labour-edit': (el) => labourModal(state.labour.find((l) => l.id === el.dataset.id)),
    'labour-tab': (el) => { labourUi.tab = el.dataset.tab; renderView(); },
    'labour-reset-pin': (el) => labourResetPinModal(el.dataset.id),
    'labour-deactivate': async (el) => {
      const ok = await confirmDialog('Deactivate this labour entry? Their login stops working too.', { okLabel: 'Deactivate', danger: true });
      if (!ok) return;
      await state.db.doc('labour/' + el.dataset.id).update({ active: false });
      const linked = state.staff.find((s) => s.labourId === el.dataset.id);
      if (linked) await state.db.doc('staff/' + linked.id).update({ active: false });
      await loadLabour(); await loadStaff(); toast('Labour deactivated.', 'ok'); renderView();
    },
    'labour-reactivate': async (el) => {
      await state.db.doc('labour/' + el.dataset.id).update({ active: true });
      const linked = state.staff.find((s) => s.labourId === el.dataset.id);
      if (linked) await state.db.doc('staff/' + linked.id).update({ active: true });
      await loadLabour(); await loadStaff(); toast('Labour reactivated.', 'ok'); renderView();
    },
    'labour-delete-account': async (el) => {
      if (!isAdmin()) { toast('Only Admin can delete Labour accounts.', 'err'); return; }
      const id = el.dataset.id;
      const labour = state.labour.find((item) => item.id === id);
      if (!labour) return;
      const ok = await confirmDialog(
        `Delete ${labour.name}'s Labour profile and linked login? Historical Labour Logs and invoices will be retained; future rostered shifts and the linked login will be removed. This cannot be undone.`,
        { okLabel: 'Delete account', danger: true }
      );
      if (!ok) return;
      await state.db.doc('labour/' + id).delete();
      await loadLabour(); await loadStaff(); await loadLabourShifts();
      toast('Labour profile deleted; historical logs and invoices were retained.', 'ok');
      renderView();
    },
  });
  Object.assign(CHANGE_HANDLERS, {
    'labour-search': (el) => { labourUi.search = el.value; renderView(); },
  });
  Object.assign(SUBMIT_HANDLERS, {
    'labour-save': async (form) => {
      const fd = new FormData(form);
      const id = form.dataset.id;
      const mobile = normalizeMobile(fd.get('mobile'));
      if (!mobile) { toast('Enter a mobile number.', 'err'); return; }
      const labourTypes = fd.getAll('labourTypes');
      if (!labourTypes.length) { toast('Select at least one type — Delivery Person, Warehouse, or both.', 'err'); return; }
      const linked = id ? state.staff.find((s) => s.labourId === id) : null;
      if (mobileTaken(mobile, linked ? linked.id : null)) { toast('That mobile number is already used for another login.', 'err'); return; }
      const data = {
        name: fd.get('name').trim(),
        mobile,
        labourTypes,
        companyId: fd.get('companyId') || '',
        payRate: Number(fd.get('payRate')) || 0,
        employmentType: fd.get('employmentType') || 'Standard',
      };
      if (id) {
        await state.db.doc('labour/' + id).update(data);
        if (linked) {
          const patch = { name: data.name, mobile };
          if (fd.get('pin')) patch.pin = fd.get('pin');
          await state.db.doc('staff/' + linked.id).update(patch);
        }
        await loadLabour(); await loadStaff(); closeModal(); toast('Labour updated.', 'ok'); renderView();
      } else {
        const pin = fd.get('pin');
        if (!pin) { toast('Set a 4-digit PIN for this login.', 'err'); return; }
        const ref = await claimLabourRef();
        const labourDocRef = await state.db.collection('labour').add(Object.assign({ labourRef: ref, active: true, createdAt: new Date().toISOString() }, data));
        await state.db.collection('staff').add({ name: data.name, mobile, pin, role: 'labour', labourId: labourDocRef.id, active: true, createdAt: new Date().toISOString() });
        await loadLabour(); await loadStaff(); closeModal(); toast('Labour added — login created.', 'ok'); renderView();
      }
    },
    'labour-reset-pin-save': async (form) => {
      const fd = new FormData(form);
      const labourId = form.dataset.id;
      const linked = state.staff.find((s) => s.labourId === labourId);
      if (!linked) { toast('No login found for this labour entry.', 'err'); closeModal(); return; }
      await state.db.doc('staff/' + linked.id).update({ pin: fd.get('pin') });
      await loadStaff(); closeModal(); toast('PIN reset.', 'ok');
    },
  });

  // Rate Cards - dated, per-company, per-labour-category rate tiers (see
  // the big comment above summarizeShiftCost()). Each version is immutable
  // once saved; adding a new one for the same company+category is how you
  // record a rate change, and the list of versions IS the rate history.
  const rateCardsUi = { companyId: '' };
  function rateCardHistoryRows(companyId, category) {
    return rateCardsFor(companyId, category);
  }
  function viewRateCards() {
    const companies = labourCompanyOptions();
    if (rateCardsUi.companyId && !companies.find((c) => c.id === rateCardsUi.companyId)) rateCardsUi.companyId = '';
    let rows = state.rateCards.slice();
    if (rateCardsUi.companyId) rows = rows.filter((r) => r.companyId === rateCardsUi.companyId);
    rows.sort((a, b) => (a.companyName + a.category).localeCompare(b.companyName + b.category) || b.effectiveDate.localeCompare(a.effectiveDate));
    const body = rows.length ? rows.map((r) => {
      const history = rateCardHistoryRows(r.companyId, r.category);
      const idx = history.findIndex((h) => h.id === r.id);
      const prev = idx > 0 ? history[idx - 1] : null;
      const deltaHtml = prev
        ? `<span class="helptext">was ${fmtMoney(prev.payStandard)}/${fmtMoney(prev.billStandard)}</span>`
        : `<span class="helptext">first version</span>`;
      return `<tr>
        <td>${esc(r.companyName)}</td><td>${esc(r.category)}</td><td>${r.effectiveDate}</td>
        <td class="tnum" style="white-space:nowrap;">${fmtMoney(r.payStandard)} / ${fmtMoney(r.billStandard)}</td>
        <td class="tnum" style="white-space:nowrap;">${fmtMoney(r.payOvertime)} / ${fmtMoney(r.billOvertime)}</td>
        <td class="tnum" style="white-space:nowrap;">${fmtMoney(r.paySaturday)} / ${fmtMoney(r.billSaturday)}</td>
        <td class="tnum" style="white-space:nowrap;">${fmtMoney(r.paySunday)} / ${fmtMoney(r.billSunday)}</td>
        <td class="tnum" style="white-space:nowrap;">${fmtMoney(r.payPublicHoliday)} / ${fmtMoney(r.billPublicHoliday)}</td>
        <td class="tnum" style="white-space:nowrap;">${fmtMoney(r.payNight)} / ${fmtMoney(r.billNight)}</td>
        <td class="tnum" style="white-space:nowrap;">${fmtMoney(r.payCasual)} / ${fmtMoney(r.billCasual)}</td>
        <td>${deltaHtml}</td>
        <td>${esc(r.createdBy || '—')}</td>
        <td style="white-space:nowrap;">
          <button class="btn btn-sm" data-action="rate-card-edit" data-id="${r.id}">Edit</button>
          <button class="btn btn-sm btn-danger" data-action="rate-card-delete" data-id="${r.id}">Delete</button>
        </td>
      </tr>`;
    }).join('') : `<tr><td colspan="12"><div class="empty-state">No rate cards yet${rateCardsUi.companyId ? ' for this company' : ''} — add one below, or the flat "Hourly bill rate" / "Pay rate" on Companies/Labour is used instead.</div></td></tr>`;
    return `
      <div class="view-header">
        <div><h1>Rate cards</h1><div class="sub">Effective-dated Standard/Overtime/Saturday/Sunday/Public Holiday/Night/Casual rates, per company and labour category — shown as Worker Pay / Client Bill</div></div>
        <button class="btn btn-primary" data-action="rate-card-add">+ Add rate card</button>
      </div>
      <div class="toolbar">
        <select data-onchange="rate-card-company-filter"><option value="">All labour companies</option>${companies.map((c) => `<option value="${c.id}" ${rateCardsUi.companyId === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>
      </div>
      <div class="table-wrap">
        <table class="data"><thead><tr><th>Company</th><th>Category</th><th>Effective</th><th>Standard</th><th>Overtime</th><th>Saturday</th><th>Sunday</th><th>Public Holiday</th><th>Night</th><th>Casual</th><th>vs previous</th><th>Changed by</th><th>Actions</th></tr></thead><tbody>${body}</tbody></table>
      </div>
      <p class="helptext" style="margin-top:12px;">Each row is Pay/hr ÷ Bill/hr for that tier. Adding a new version for a company+category is how you change a rate — it applies from its Effective date onward; work already logged keeps the rate that was live when it was clocked out, so nothing historical changes. Min shift hours, break minutes, allowances and charges are editable per version too.</p>
    `;
  }
  function rateCardModal(rateCard) {
    const isEdit = !!rateCard;
    const companies = labourCompanyOptions();
    const defaultCompanyId = isEdit ? rateCard.companyId : (rateCardsUi.companyId || (companies[0] ? companies[0].id : ''));
    const cats = defaultCompanyId ? companyCategories(defaultCompanyId) : ['Standard'];
    const tierField = (label, key) => `
      <div class="field-row" style="margin-bottom:8px;align-items:center;">
        <div style="flex:0 0 120px;font-size:0.82rem;font-weight:600;">${label}</div>
        <div class="field"><label class="field-label">Worker pay $/hr</label><input type="number" step="0.01" min="0" name="pay${key}" value="${isEdit ? (rateCard['pay' + key] || 0) : 0}"></div>
        <div class="field"><label class="field-label">Client bill $/hr</label><input type="number" step="0.01" min="0" name="bill${key}" value="${isEdit ? (rateCard['bill' + key] || 0) : 0}"></div>
      </div>`;
    openModal(`
      <div class="modal-head"><h3>${isEdit ? 'Edit rate card version' : 'Add rate card'}</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      ${companies.length ? `
      <form data-onsubmit="rate-card-save" data-id="${isEdit ? rateCard.id : ''}">
        <div class="field-row" style="margin-bottom:12px;">
          <div class="field"><label class="field-label">Company</label><select name="companyId" data-onchange="rate-card-company-change" ${isEdit ? 'disabled' : ''}>${companies.map((c) => `<option value="${c.id}" ${defaultCompanyId === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>${isEdit ? `<input type="hidden" name="companyId" value="${rateCard.companyId}">` : ''}</div>
          <div class="field"><label class="field-label">Effective date</label><input type="date" name="effectiveDate" value="${isEdit ? rateCard.effectiveDate : todayStr()}" required></div>
        </div>
        <div class="field" style="margin-bottom:12px;">
          <label class="field-label">Labour category</label>
          <input type="text" name="category" list="rateCardCategoryList" value="${isEdit ? esc(rateCard.category) : 'Standard'}" required>
          <datalist id="rateCardCategoryList">${cats.map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
          <p class="helptext" style="margin:4px 0 0;">Pick an existing category or type a new one (e.g. "Warehouse Picker", "Forklift Operator", "Supervisor").</p>
        </div>
        <p class="eyebrow" style="margin:4px 0 8px;">Rate tiers</p>
        ${tierField('Standard', 'Standard')}
        ${tierField('Overtime', 'Overtime')}
        ${tierField('Saturday', 'Saturday')}
        ${tierField('Sunday', 'Sunday')}
        ${tierField('Public Holiday', 'PublicHoliday')}
        ${tierField('Night', 'Night')}
        ${tierField('Casual', 'Casual')}
        <p class="eyebrow" style="margin:14px 0 8px;">Other terms</p>
        <div class="field-row" style="margin-bottom:12px;">
          <div class="field"><label class="field-label">Minimum shift hours</label><input type="number" step="0.5" min="0" name="minimumShiftHours" value="${isEdit ? (rateCard.minimumShiftHours || 0) : 0}"></div>
          <div class="field"><label class="field-label">Break (minutes)</label><input type="number" step="1" min="0" name="breakMinutes" value="${isEdit ? (rateCard.breakMinutes || 0) : 0}"></div>
        </div>
        <div class="field-row" style="margin-bottom:12px;">
          <div class="field"><label class="field-label">Other allowances ($)</label><input type="number" step="0.01" min="0" name="otherAllowances" value="${isEdit ? (rateCard.otherAllowances || 0) : 0}"></div>
          <div class="field"><label class="field-label">Other charges ($)</label><input type="number" step="0.01" min="0" name="otherCharges" value="${isEdit ? (rateCard.otherCharges || 0) : 0}"></div>
        </div>
        <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px;">
          <button type="button" class="btn" data-action="modal-close">Cancel</button>
          <button type="submit" class="btn btn-primary">${isEdit ? 'Save changes' : 'Add rate card'}</button>
        </div>
      </form>` : `<p class="helptext">No Labour-type companies yet — add one on the Companies page first.</p>`}
    `, { wide: true });
  }
  Object.assign(ACTIONS, {
    'rate-card-add': () => rateCardModal(null),
    'rate-card-edit': (el) => rateCardModal(state.rateCards.find((r) => r.id === el.dataset.id)),
    'rate-card-delete': async (el) => {
      const ok = await confirmDialog('Delete this rate card version? Hours already logged against it are unaffected (they keep their own snapshotted amounts).', { okLabel: 'Delete', danger: true });
      if (!ok) return;
      await state.db.doc('rateCards/' + el.dataset.id).delete();
      await loadRateCards(); toast('Rate card deleted.', 'ok'); renderView();
    },
  });
  Object.assign(CHANGE_HANDLERS, {
    'rate-card-company-filter': (el) => { rateCardsUi.companyId = el.value; renderView(); },
    'rate-card-company-change': (el) => {
      const form = el.closest('form');
      if (!form) return;
      const dl = form.querySelector('#rateCardCategoryList');
      if (dl) dl.innerHTML = companyCategories(el.value).map((c) => `<option value="${esc(c)}">`).join('');
    },
  });
  Object.assign(SUBMIT_HANDLERS, {
    'rate-card-save': async (form) => {
      const fd = new FormData(form);
      const id = form.dataset.id;
      const companyId = fd.get('companyId');
      const company = state.companies.find((c) => c.id === companyId);
      if (!company) { toast('Select a company.', 'err'); return; }
      const category = (fd.get('category') || 'Standard').trim() || 'Standard';
      const data = { companyId, companyName: company.name, category, effectiveDate: fd.get('effectiveDate') };
      TIER_KEYS.forEach((t) => {
        const key = t.charAt(0).toUpperCase() + t.slice(1);
        data['pay' + key] = Number(fd.get('pay' + key)) || 0;
        data['bill' + key] = Number(fd.get('bill' + key)) || 0;
      });
      data.minimumShiftHours = Number(fd.get('minimumShiftHours')) || 0;
      data.breakMinutes = Number(fd.get('breakMinutes')) || 0;
      data.otherAllowances = Number(fd.get('otherAllowances')) || 0;
      data.otherCharges = Number(fd.get('otherCharges')) || 0;
      if (id) {
        await state.db.doc('rateCards/' + id).update(data);
      } else {
        data.createdBy = state.session ? state.session.name : '';
        await state.db.collection('rateCards').add(Object.assign({ createdAt: new Date().toISOString() }, data));
      }
      await loadRateCards(); closeModal(); toast('Rate card saved.', 'ok'); renderView();
    },
  });

  // Labour Shifts (rostering) - modelled on how Employment Hero's Rostering
  // module works: an admin/manager schedules a labour person onto a shift
  // (date + start/end time + work type) ahead of time, with a live estimated
  // cost, and the shift stays a Draft until explicitly Published. Only a
  // Published shift for today shows up on the labour person's own Today
  // screen for them to clock in against - a shift itself never carries
  // hours/pay, that only happens once someone clocks in and out (see the
  // Labour Work Log section below).
  function timeToDecimal(t) {
    if (!t) return 0;
    const parts = String(t).split(':').map(Number);
    return (parts[0] || 0) + (parts[1] || 0) / 60;
  }
  function shiftDurationHours(startTime, endTime) {
    const diff = timeToDecimal(endTime) - timeToDecimal(startTime);
    return diff > 0 ? Math.round(diff * 100) / 100 : 0;
  }
  function eligibleShiftLabour() {
    return state.labour.filter((l) => l.active !== false && l.companyId);
  }
  function shiftDynamicFieldsHtml(labour, selectedWorkType, selectedCategory) {
    if (!labour) return '<p class="helptext">Add labour with an assigned company first.</p>';
    const company = state.companies.find((c) => c.id === labour.companyId);
    const types = labour.labourTypes && labour.labourTypes.length ? labour.labourTypes : [];
    const typeField = types.length > 1
      ? `<div class="field" style="margin-bottom:12px;"><label class="field-label">Work type</label><select name="workType" data-onchange="shift-recalc">${types.map((t) => `<option value="${t}" ${selectedWorkType === t ? 'selected' : ''}>${esc(LABOUR_TYPE_LABEL[t] || t)}</option>`).join('')}</select></div>`
      : `<input type="hidden" name="workType" value="${types[0] || ''}">`;
    const cats = company ? companyCategories(company.id) : ['Standard'];
    const cat = selectedCategory || 'Standard';
    const categoryField = `<div class="field" style="margin-bottom:12px;"><label class="field-label">Labour category</label><select name="category" data-onchange="shift-recalc">${cats.map((c) => `<option value="${esc(c)}" ${cat === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></div>`;
    return `<p class="helptext" style="margin:0 0 12px;">Company: <strong>${esc(company ? company.name : '— none assigned —')}</strong></p>${typeField}${categoryField}`;
  }
  function updateShiftEstCostDisplay() {
    const form = document.querySelector('form[data-onsubmit="shift-save"]');
    if (!form) return;
    const fd = new FormData(form);
    const labour = state.labour.find((l) => l.id === fd.get('labourId'));
    const company = labour ? state.companies.find((c) => c.id === labour.companyId) : null;
    const category = fd.get('category') || 'Standard';
    const date = fd.get('date') || todayStr();
    const startTime = fd.get('startTime');
    const hours = shiftDurationHours(startTime, fd.get('endTime'));
    const el = form.querySelector('#shiftEstCost');
    if (!el) return;
    if (!hours) { el.textContent = 'Set a start and end time to see the estimated cost.'; return; }
    const cost = summarizeShiftCost(company, labour, category, date, startTime, hours);
    const tierNote = cost.usedRateCard ? ` <span class="helptext">(${esc(tierBreakdownLabel(cost.lines))})</span>` : ' <span class="helptext">(flat fallback rate — no rate card set up for this category yet)</span>';
    el.innerHTML = `${hours} hrs — Bill (to company): <strong>${fmtMoney(cost.billAmount)}</strong> · Pay (to worker): <strong>${fmtMoney(cost.payAmount)}</strong> · Margin: <strong>${fmtMoney(cost.marginAmount)}</strong>${tierNote}`;
  }
  const labourShiftsUi = { from: todayStr(), to: '', companyId: '' };
  function labourShiftsRange() {
    if (!labourShiftsUi.to) {
      const d = new Date(); d.setDate(d.getDate() + 13);
      labourShiftsUi.to = toDateStr(d);
    }
    return { from: labourShiftsUi.from || todayStr(), to: labourShiftsUi.to };
  }
  function viewLabourShifts() {
    const { from, to } = labourShiftsRange();
    let rows = state.labourShifts.filter((s) => s.date >= from && s.date <= to);
    if (labourShiftsUi.companyId) rows = rows.filter((s) => s.companyId === labourShiftsUi.companyId);
    rows.sort((a, b) => (a.date === b.date ? (a.startTime || '').localeCompare(b.startTime || '') : a.date.localeCompare(b.date)));
    const companies = labourCompanyOptions();
    const totals = rows.reduce((acc, s) => ({
      hours: acc.hours + (Number(s.estHours) || 0),
      bill: acc.bill + (Number(s.estBillCost) || 0),
      pay: acc.pay + (Number(s.estPayCost) || 0),
    }), { hours: 0, bill: 0, pay: 0 });
    const body = rows.length ? rows.map((s) => `
      <tr>
        <td>${s.date}</td><td>${esc(s.labourName)}</td><td>${esc(s.companyName)}</td>
        <td>${esc(LABOUR_TYPE_LABEL[s.workType] || s.workType)}</td>
        <td>${esc(s.category || 'Standard')}</td>
        <td class="tnum" style="white-space:nowrap;">${esc(s.startTime)}–${esc(s.endTime)}</td>
        <td class="tnum">${s.estHours}</td>
        <td class="tnum" style="font-weight:700;">${fmtMoney(s.estBillCost)}</td>
        <td class="tnum">${fmtMoney(s.estPayCost)}</td>
        <td class="tnum">${fmtMoney((Number(s.estBillCost) || 0) - (Number(s.estPayCost) || 0))}</td>
        <td>${s.published ? '<span class="pill pill-paid">Published</span>' : '<span class="pill pill-pending">Draft</span>'}</td>
        <td style="white-space:nowrap;">
          <button class="btn btn-sm" data-action="shift-edit" data-id="${s.id}">Edit</button>
          ${s.published
            ? `<button class="btn btn-sm" data-action="shift-unpublish" data-id="${s.id}">Unpublish</button>`
            : `<button class="btn btn-sm btn-primary" data-action="shift-publish" data-id="${s.id}">Publish</button>`}
          <button class="btn btn-sm btn-danger" data-action="shift-delete" data-id="${s.id}">Delete</button>
        </td>
      </tr>
    `).join('') : `<tr><td colspan="12"><div class="empty-state">No shifts in this range.</div></td></tr>`;
    return `
      <div class="view-header">
        <div><h1>Labour shifts</h1><div class="sub">Roster labour ahead of time — a shift must be Published before it shows on their phone</div></div>
        <button class="btn btn-primary" data-action="shift-add">+ Add shift</button>
      </div>
      <div class="card date-section" style="margin-bottom:16px;">
        <div class="date-section-inner">
          <div class="field-row">
            <div class="field"><label class="field-label">From</label><input type="date" value="${from}" data-onchange="shift-range" data-field="from"></div>
            <div class="field"><label class="field-label">To</label><input type="date" value="${to}" data-onchange="shift-range" data-field="to"></div>
            <div class="field"><label class="field-label">Company</label><select data-onchange="shift-company-filter"><option value="">All labour companies</option>${companies.map((c) => `<option value="${c.id}" ${labourShiftsUi.companyId === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div>
          </div>
        </div>
      </div>
      <div class="table-wrap">
        <table class="data">
          <thead><tr><th>Date</th><th>Labour</th><th>Company</th><th>Type</th><th>Category</th><th>Time</th><th>Est Hours</th><th>Est Bill</th><th>Est Pay</th><th>Est Margin</th><th>Status</th><th>Actions</th></tr></thead>
          <tbody>${body}</tbody>
          <tfoot><tr><td colspan="6">TOTAL (this range)</td><td class="tnum">${Math.round(totals.hours * 100) / 100}</td><td class="tnum" style="font-weight:700;">${fmtMoney(totals.bill)}</td><td class="tnum">${fmtMoney(totals.pay)}</td><td class="tnum">${fmtMoney(totals.bill - totals.pay)}</td><td colspan="2"></td></tr></tfoot>
        </table>
      </div>
      <p class="helptext" style="margin-top:12px;">Bill = what the company will be charged. Pay = what the labour person earns. Margin = the difference — the same figures a shift's actual clock-in/out will be compared against once worked.</p>
    `;
  }
  function shiftModal(shift) {
    const isEdit = !!shift;
    const eligible = eligibleShiftLabour();
    const selectedLabourId = isEdit ? shift.labourId : (eligible[0] ? eligible[0].id : '');
    const selectedLabour = eligible.find((l) => l.id === selectedLabourId) || null;
    const labourOpts = eligible.map((l) => {
      const c = state.companies.find((x) => x.id === l.companyId);
      return `<option value="${l.id}" ${selectedLabourId === l.id ? 'selected' : ''}>${esc(l.name)}${c ? ' — ' + esc(c.name) : ''}</option>`;
    }).join('');
    openModal(`
      <div class="modal-head"><h3>${isEdit ? 'Edit shift' : 'Add shift'}</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      ${eligible.length ? `
      <form data-onsubmit="shift-save" data-id="${isEdit ? shift.id : ''}">
        <div class="field" style="margin-bottom:12px;"><label class="field-label">Labour person</label><select name="labourId" data-onchange="shift-labour-change">${labourOpts}</select></div>
        <div id="shiftDynamicFields">${shiftDynamicFieldsHtml(selectedLabour, isEdit ? shift.workType : '', isEdit ? shift.category : '')}</div>
        <div class="field" style="margin-bottom:12px;"><label class="field-label">Date</label><input type="date" name="date" value="${isEdit ? shift.date : todayStr()}" required></div>
        <div class="field-row" style="margin-bottom:12px;">
          <div class="field"><label class="field-label">Start time</label><input type="time" name="startTime" value="${isEdit ? (shift.startTime || '') : '09:00'}" data-onchange="shift-recalc" required></div>
          <div class="field"><label class="field-label">End time</label><input type="time" name="endTime" value="${isEdit ? (shift.endTime || '') : '17:00'}" data-onchange="shift-recalc" required></div>
        </div>
        <p class="helptext" id="shiftEstCost" style="margin:0 0 12px;font-weight:600;"></p>
        <div class="field"><label class="field-label">Notes (optional)</label><textarea name="notes" rows="2">${isEdit ? esc(shift.notes || '') : ''}</textarea></div>
        <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px;">
          <button type="button" class="btn" data-action="modal-close">Cancel</button>
          <button type="submit" class="btn btn-primary">${isEdit ? 'Save changes' : 'Add shift'}</button>
        </div>
      </form>` : `<p class="helptext">No labour with an assigned Labour-type company yet — add labour and assign a company first.</p>`}
    `);
    if (eligible.length) updateShiftEstCostDisplay();
  }
  Object.assign(ACTIONS, {
    'shift-add': () => shiftModal(null),
    'shift-edit': (el) => shiftModal(state.labourShifts.find((s) => s.id === el.dataset.id)),
    'shift-publish': async (el) => {
      await state.db.doc('labourShifts/' + el.dataset.id).update({ published: true, updatedAt: new Date().toISOString() });
      await loadLabourShifts(); toast('Shift published — the labour person can now see it.', 'ok'); renderView();
    },
    'shift-unpublish': async (el) => {
      await state.db.doc('labourShifts/' + el.dataset.id).update({ published: false, updatedAt: new Date().toISOString() });
      await loadLabourShifts(); toast('Shift unpublished.', 'ok'); renderView();
    },
    'shift-delete': async (el) => {
      const ok = await confirmDialog('Delete this shift? This cannot be undone.', { okLabel: 'Delete', danger: true });
      if (!ok) return;
      await state.db.doc('labourShifts/' + el.dataset.id).delete();
      await loadLabourShifts(); toast('Shift deleted.', 'ok'); renderView();
    },
  });
  Object.assign(CHANGE_HANDLERS, {
    'shift-range': (el) => { labourShiftsUi[el.dataset.field] = el.value; renderView(); },
    'shift-company-filter': (el) => { labourShiftsUi.companyId = el.value; renderView(); },
    'shift-labour-change': (el) => {
      const form = el.closest('form');
      if (!form) return;
      const labour = state.labour.find((l) => l.id === el.value);
      const container = form.querySelector('#shiftDynamicFields');
      if (container) container.innerHTML = shiftDynamicFieldsHtml(labour, '', '');
      updateShiftEstCostDisplay();
    },
    'shift-recalc': () => updateShiftEstCostDisplay(),
  });
  Object.assign(SUBMIT_HANDLERS, {
    'shift-save': async (form) => {
      const fd = new FormData(form);
      const id = form.dataset.id;
      const labour = state.labour.find((l) => l.id === fd.get('labourId'));
      if (!labour) { toast('Select a labour person.', 'err'); return; }
      const company = state.companies.find((c) => c.id === labour.companyId);
      const startTime = fd.get('startTime'), endTime = fd.get('endTime');
      const estHours = shiftDurationHours(startTime, endTime);
      if (!estHours) { toast('End time must be after start time.', 'err'); return; }
      const workType = fd.get('workType');
      const category = fd.get('category') || 'Standard';
      const date = fd.get('date');
      const cost = summarizeShiftCost(company, labour, category, date, startTime, estHours);
      const data = {
        labourId: labour.id, labourName: labour.name,
        companyId: labour.companyId, companyName: company ? company.name : '',
        date, startTime, endTime, workType, category,
        estHours,
        estBillCost: cost.billAmount,
        estPayCost: cost.payAmount,
        estLines: cost.lines,
        notes: fd.get('notes') || '', updatedAt: new Date().toISOString(),
      };
      if (id) {
        await state.db.doc('labourShifts/' + id).update(data);
      } else {
        await state.db.collection('labourShifts').add(Object.assign({ published: false, createdAt: new Date().toISOString() }, data));
      }
      await loadLabourShifts(); closeModal();
      toast(id ? 'Shift updated.' : 'Shift added — publish it so the labour person can see it.', 'ok');
      renderView();
    },
  });

  // Labour Work Log (how labour "operates" once logged in) + Invoices
  //
  // A labour person logs their hours for the day - work type (only asked
  // when they're set up as both Delivery Person and Warehouse), hours,
  // optional notes. A manager/admin reviews and approves/rejects it on
  // the Labour Logs page, the same Pending/Approved/Rejected pattern as
  // Driver Submissions. Approved, not-yet-invoiced logs are exactly what
  // the Invoice generator pulls together to bill the Labour company -
  // this is the connected chain: Labour login -> Log Work -> Approval ->
  // Invoice.
  function overdueInvoicesBanner() {
    const late = overdueInvoices();
    if (!late.length) return '';
    const total = late.reduce((t, i) => t + invoiceTotals(i).total, 0);
    return `<li><span><strong class="tnum">${late.length}</strong> invoice${late.length === 1 ? ' is' : 's are'} overdue (${fmtMoney(total)})</span><button class="btn btn-sm" data-action="invoice-show-overdue">Chase up</button></li>`;
  }
  function labourLogsBanner() {
    const pending = state.labourLogs.filter((g) => g.status === 'Pending').length;
    if (!pending) return '';
    return `<li><span><strong class="tnum">${pending}</strong> labour log${pending === 1 ? '' : 's'} to approve</span><button class="btn btn-sm" data-action="nav" data-route="labour-logs">Review</button></li>`;
  }
  function fmtTimeHuman(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }
  function viewLabourLog() {
    const labourId = currentLabourId();
    const l = state.labour.find((x) => x.id === labourId);
    if (!l) {
      return `<div class="view-header"><div><h1>Today</h1></div></div><div class="card empty-state"><p>No labour record found for this login.</p></div>`;
    }
    const company = state.companies.find((c) => c.id === l.companyId);
    if (!company) {
      return `
        <div class="view-header"><div><h1>Hi, ${esc(l.name)}</h1></div></div>
        <div class="card empty-state"><p>No company assigned yet — ask your admin to assign one before clocking in.</p></div>
      `;
    }

    const types = l.labourTypes && l.labourTypes.length ? l.labourTypes : ['warehouse'];
    const today = todayStr();
    const todayLogs = state.labourLogs
      .filter((g) => g.labourId === labourId && g.date === today)
      .sort((a, b) => (b.clockInAt || b.createdAt || '').localeCompare(a.clockInAt || a.createdAt || ''));
    const activeLog = todayLogs.find((g) => g.status === 'InProgress' && g.clockInAt && !g.clockOutAt) || null;

    // A rostered shift can be used once. After it is clocked, the Labour
    // person can select another unused rostered shift or choose other work.
    const usedShiftIds = new Set(todayLogs.map((g) => g.shiftId).filter(Boolean));
    const availableShifts = state.labourShifts
      .filter((s) => s.labourId === labourId && s.date === today && s.published && !usedShiftIds.has(s.id))
      .sort((a, b) => (a.startTime || '').localeCompare(b.startTime || ''));

    const todayHistory = todayLogs.length ? `
      <div class="card" style="margin-top:16px;">
        <h3 style="margin:0 0 12px;">Today's work entries (${todayLogs.length})</h3>
        <div class="table-wrap"><table class="data">
          <thead><tr><th>Work</th><th>Clocked</th><th>Hours</th><th>Status</th></tr></thead>
          <tbody>${todayLogs.map((g) => `<tr>
            <td>${esc(LABOUR_TYPE_LABEL[g.workType] || g.workType || 'Work')}${g.shiftId ? '<div class="helptext">Rostered shift</div>' : ''}</td>
            <td style="white-space:nowrap;">${g.clockInAt ? fmtTimeHuman(g.clockInAt) + (g.clockOutAt ? '–' + fmtTimeHuman(g.clockOutAt) : '– In progress') : '—'}</td>
            <td class="tnum">${Number(g.hours || 0).toFixed(2)}</td>
            <td>${g.status === 'Approved' ? '<span class="pill pill-paid">Approved</span>' : g.status === 'Rejected' ? '<span class="pill pill-cancelled">Rejected</span>' : g.status === 'InProgress' ? '<span class="pill pill-other">In progress</span>' : '<span class="pill pill-pending">Pending</span>'}</td>
          </tr>`).join('')}</tbody>
        </table></div>
      </div>
    ` : '';

    const header = `<div class="view-header"><div><h1>Hi, ${esc(l.name)}</h1><div class="sub">${fmtDateHuman(today)}</div></div></div>`;

    if (activeLog) {
      return `
        ${header}
        <div class="card" style="text-align:center;padding:28px 20px;">
          <p class="helptext" style="margin:0;">Current work — clocked in at</p>
          <p style="font-size:1.4rem;font-weight:700;margin:6px 0 20px;">${fmtTimeHuman(activeLog.clockInAt)}</p>
          <p class="helptext">${esc(LABOUR_TYPE_LABEL[activeLog.workType] || activeLog.workType)}${activeLog.shiftId ? ' · rostered shift' : ''}</p>
          <form data-onsubmit="labour-clock-out" data-id="${activeLog.id}">
            <div class="field" style="margin-bottom:16px;text-align:left;"><label class="field-label">Notes (optional)</label><textarea name="notes" rows="2" placeholder="Anything the manager should know">${esc(activeLog.notes || '')}</textarea></div>
            <button class="btn btn-primary" type="submit" style="width:100%;font-size:1.2rem;padding:18px;">CLOCK OUT</button>
          </form>
        </div>
        ${todayHistory}
      `;
    }

    const shiftOptions = availableShifts.map((s) =>
      `<option value="${s.id}">${esc(company.name)} — ${esc(LABOUR_TYPE_LABEL[s.workType] || s.workType)} · ${esc(s.startTime)}–${esc(s.endTime)}</option>`
    ).join('');
    const shiftPicker = availableShifts.length
      ? `<div class="field" style="margin-bottom:16px;"><label class="field-label">Rostered shift (optional)</label><select name="shiftId"><option value="">Other / unrostered work</option>${shiftOptions}</select></div>`
      : `<input type="hidden" name="shiftId" value="">`;

    const needsTypePick = types.length > 1;
    const workTypePicker = needsTypePick
      ? `<div class="field" style="margin-bottom:16px;"><label class="field-label">Type of work (for other / unrostered work)</label><select name="workType" required>${types.map((t) => `<option value="${t}">${esc(LABOUR_TYPE_LABEL[t] || t)}</option>`).join('')}</select></div>`
      : `<input type="hidden" name="workType" value="${types[0]}">`;

    return `
      ${header}
      <div class="card">
        <h3 style="margin:0 0 8px;">${todayLogs.length ? 'Start another work entry' : "Today's work"}</h3>
        <p class="helptext" style="margin:0 0 16px;">You can record multiple separate work periods today. Clock out of the current one before starting another. Each entry is sent separately for approval.</p>
        ${hasSitePin(company) ? `<p class="helptext" style="margin:0 0 16px;">You need to be at ${esc(company.siteAddress || company.name)} to clock in and out. Your phone will ask to share your location.</p>` : ''}
        <form data-onsubmit="labour-clock-in">
          ${shiftPicker}
          ${workTypePicker}
          <button class="btn btn-primary" type="submit" style="width:100%;font-size:1.2rem;padding:18px;">CLOCK IN</button>
        </form>
      </div>
      ${todayHistory}
    `;
  }
  function viewLabourMyShifts() {
    const labourId = currentLabourId();
    const today = todayStr();
    const rows = state.labourShifts.filter((s) => s.labourId === labourId && s.published && s.date >= today).sort((a, b) => a.date.localeCompare(b.date));
    const body = rows.length ? rows.map((s) => `<tr>
      <td>${fmtDateHuman(s.date)}</td><td>${esc(s.companyName)}</td><td>${esc(LABOUR_TYPE_LABEL[s.workType] || s.workType)}</td>
      <td class="tnum" style="white-space:nowrap;">${esc(s.startTime)}–${esc(s.endTime)}</td><td class="tnum">${s.estHours} hrs</td><td class="tnum">${fmtMoney(s.estPayCost)}</td>
    </tr>`).join('') : `<tr><td colspan="6"><div class="empty-state">No upcoming shifts scheduled.</div></td></tr>`;
    return `
      <div class="view-header"><div><h1>My shifts</h1></div></div>
      <div class="table-wrap"><table class="data"><thead><tr><th>Date</th><th>Company</th><th>Type</th><th>Time</th><th>Hours</th><th>Est. Pay</th></tr></thead><tbody>${body}</tbody></table></div>
    `;
  }
  function viewLabourMyHistory() {
    const labourId = currentLabourId();
    const rows = state.labourLogs.filter((g) => g.labourId === labourId && g.status !== 'InProgress').sort((a, b) => b.date.localeCompare(a.date));
    const body = rows.length ? rows.map((g) => `<tr>
      <td>${g.date}</td><td>${esc(LABOUR_TYPE_LABEL[g.workType] || g.workType)}</td>
      <td class="tnum" style="white-space:nowrap;">${g.clockInAt ? fmtTimeHuman(g.clockInAt) + '–' + fmtTimeHuman(g.clockOutAt) : '—'}</td>
      <td class="tnum">${g.hours}</td><td class="tnum">${fmtMoney(g.payAmount)}</td>
      <td>${g.status === 'Approved' ? '<span class="pill pill-paid">Approved</span>' : g.status === 'Rejected' ? '<span class="pill pill-cancelled">Rejected</span>' : '<span class="pill pill-pending">Pending</span>'}</td>
    </tr>`).join('') : `<tr><td colspan="6"><div class="empty-state">No logs yet.</div></td></tr>`;
    return `
      <div class="view-header"><div><h1>My logs</h1></div></div>
      <div class="table-wrap"><table class="data"><thead><tr><th>Date</th><th>Type</th><th>Clocked</th><th>Hours</th><th>Pay</th><th>Status</th></tr></thead><tbody>${body}</tbody></table></div>
    `;
  }

  const labourLogsUi = { status: 'Pending' };
  function viewLabourLogs() {
    let rows = state.labourLogs.filter((g) => g.status !== 'InProgress');
    if (labourLogsUi.status) rows = rows.filter((g) => g.status === labourLogsUi.status);
    rows.sort((a, b) => b.date.localeCompare(a.date));
    const cap = capRows(rows);
    rows = cap.shown;
    const body = rows.length ? rows.map((g) => {
      const scheduledHours = (g.scheduledStart && g.scheduledFinish) ? shiftDurationHours(g.scheduledStart, g.scheduledFinish) : null;
      const variance = scheduledHours != null ? Math.round((g.hours - scheduledHours) * 100) / 100 : null;
      const varianceHtml = variance == null ? '—' : (variance === 0 ? '<span class="helptext">On time</span>' : `<span style="color:${variance > 0 ? '#b45309' : '#dc2626'};font-weight:600;">${variance > 0 ? '+' : ''}${variance} hrs</span>`);
      const margin = (Number(g.amount) || 0) - (Number(g.payAmount) || 0);
      const tierHtml = g.tierLines && g.tierLines.length ? esc(tierBreakdownLabel(g.tierLines)) : (g.usedRateCard === false ? '<span class="helptext">flat rate</span>' : '—');
      return `<tr>
      <td>${g.date}</td><td>${esc(g.labourName)}</td><td>${esc(g.companyName)}</td><td>${esc(LABOUR_TYPE_LABEL[g.workType] || g.workType)}</td>
      <td>${esc(g.category || 'Standard')}<br>${tierHtml}</td>
      <td class="tnum">${scheduledHours != null ? scheduledHours : '—'}</td>
      <td class="tnum" style="white-space:nowrap;">${g.clockInAt ? `${fmtTimeHuman(g.clockInAt)} – ${g.clockOutAt ? fmtTimeHuman(g.clockOutAt) : 'In progress'}` : '—'}${g.clockInLocation || g.clockOutLocation ? `<div class="helptext">${g.clockInLocation ? 'In: ' + g.clockInLocation.distance + ' m' : ''}${g.clockInLocation && g.clockOutLocation ? ' · ' : ''}${g.clockOutLocation ? 'Out: ' + g.clockOutLocation.distance + ' m' : ''} from site</div>` : ''}</td>
      <td class="tnum">${g.hours}</td>
      <td>${varianceHtml}</td>
      <td class="tnum" style="font-weight:700;">${fmtMoney(g.amount)}</td>
      <td class="tnum">${fmtMoney(g.payAmount)}</td>
      <td class="tnum">${fmtMoney(margin)}</td>
      <td class="wrap">${esc(g.notes || '')}${g.overridden ? ' <span class="pill pill-other">Overridden</span>' : ''}</td>
      <td>${g.status === 'Approved' ? '<span class="pill pill-paid">Approved</span>' : g.status === 'Rejected' ? '<span class="pill pill-cancelled">Rejected</span>' : '<span class="pill pill-pending">Pending</span>'}</td>
      <td style="white-space:nowrap;">
        ${isAdmin() && !g.invoiceId ? `<button class="btn btn-sm" data-action="labour-log-edit-times" data-id="${g.id}">Edit times</button><br>` : ''}
        ${g.status === 'Pending'
        ? `<button class="btn btn-sm btn-primary" data-action="labour-log-approve" data-id="${g.id}">Approve</button> <button class="btn btn-sm btn-danger" data-action="labour-log-reject" data-id="${g.id}">Reject</button><br><button class="btn btn-sm" style="margin-top:4px;" data-action="labour-log-override" data-id="${g.id}">Override rate</button>`
        : g.status === 'Rejected' ? `<span class="helptext">${esc(g.rejectionReason || '')}</span>` : (g.invoiceId ? '<span class="helptext">Invoiced — time edits locked</span>' : `<span class="helptext">Ready to invoice</span><br><button class="btn btn-sm" style="margin-top:4px;" data-action="labour-log-override" data-id="${g.id}">Override rate</button>`)}</td>
    </tr>`;
    }).join('') : `<tr><td colspan="15"><div class="empty-state">No logs.</div></td></tr>`;
    const recentAudit = state.auditLog.filter((a) => a.entityType === 'labourLog').slice(0, 15);
    const auditHtml = recentAudit.length ? `
      <div class="section-title"><h2>Recent rate overrides</h2></div>
      <div class="table-wrap"><table class="data"><thead><tr><th>When</th><th>Changed by</th><th>Field</th><th>Old</th><th>New</th><th>Reason</th></tr></thead><tbody>
        ${recentAudit.map((a) => `<tr><td>${new Date(a.changedAt).toLocaleString()}</td><td>${esc(a.changedBy)}</td><td>${esc(a.field)}</td><td class="tnum">${fmtMoney(a.oldValue)}</td><td class="tnum">${fmtMoney(a.newValue)}</td><td class="wrap">${esc(a.reason)}</td></tr>`).join('')}
      </tbody></table></div>` : '';
    return `
      <div class="view-header"><div><h1>Labour logs</h1><div class="sub">Clocked hours, compared against the rostered shift where one exists</div></div></div>
      <div class="toolbar">
        <select data-onchange="labour-log-filter">
          <option value="Pending" ${labourLogsUi.status === 'Pending' ? 'selected' : ''}>Pending</option>
          <option value="Approved" ${labourLogsUi.status === 'Approved' ? 'selected' : ''}>Approved</option>
          <option value="Rejected" ${labourLogsUi.status === 'Rejected' ? 'selected' : ''}>Rejected</option>
          <option value="" ${labourLogsUi.status === '' ? 'selected' : ''}>All</option>
        </select>
      </div>
      ${capNoticeHtml(cap)}
      <div class="table-wrap"><table class="data"><thead><tr><th>Date</th><th>Labour</th><th>Company</th><th>Type</th><th>Category / Tiers</th><th>Scheduled</th><th>Clock times</th><th>Actual hours</th><th>Variance</th><th>Bill Amount</th><th>Pay Amount</th><th>Margin</th><th>Notes</th><th>Status</th><th>Actions</th></tr></thead><tbody>${body}</tbody></table></div>
      <p class="helptext" style="margin-top:12px;">Bill Amount is what will be invoiced to the company; Pay Amount is what the labour person earns. Approving a log makes those hours billable — generate an invoice for the company to include them. "Override rate" lets an authorised manager adjust the computed amounts, with a mandatory reason recorded below.</p>
      ${auditHtml}
    `;
  }
  function labourLogRejectModal(logId) {
    openModal(`
      <div class="modal-head"><h3>Reject log</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      <form data-onsubmit="labour-log-reject-save" data-id="${logId}">
        <div class="field"><label class="field-label">Reason (shown to the labour person)</label><textarea name="reason" rows="2" required></textarea></div>
        <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px;">
          <button type="button" class="btn" data-action="modal-close">Cancel</button>
          <button type="submit" class="btn btn-danger">Reject</button>
        </div>
      </form>
    `);
  }
  function labourDateTimeInputValue(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return '';
    const local = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
    return local.toISOString().slice(0, 16);
  }
  function labourLogEditTimesModal(logId) {
    if (!isAdmin()) { toast('Only Admin can edit Labour clock times.', 'err'); return; }
    const log = state.labourLogs.find((g) => g.id === logId);
    if (!log) return;
    if (log.invoiceId) { toast('This log is invoiced; its clock times are locked.', 'err'); return; }
    openModal(`
      <div class="modal-head"><h3>Clock times for ${esc(log.labourName)}, ${esc(log.date)}</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      <p class="helptext" style="margin-bottom:12px;">Times are shown in your device's local timezone. Actual hours, bill amount and worker pay are recalculated. A reason is required and the changes are recorded in the audit log.</p>
      <form data-onsubmit="labour-log-edit-times-save" data-id="${logId}">
        <div class="field-row" style="margin-bottom:12px;">
          <div class="field"><label class="field-label">Clock-in</label><input type="datetime-local" name="clockInAt" value="${esc(labourDateTimeInputValue(log.clockInAt))}" required></div>
          <div class="field"><label class="field-label">Clock-out</label><input type="datetime-local" name="clockOutAt" value="${esc(labourDateTimeInputValue(log.clockOutAt))}" required></div>
        </div>
        <div class="field"><label class="field-label">Reason for correction</label><textarea name="reason" rows="2" required placeholder="Explain why the recorded times are being corrected"></textarea></div>
        <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px;">
          <button type="button" class="btn" data-action="modal-close">Cancel</button>
          <button type="submit" class="btn btn-primary">Save times</button>
        </div>
      </form>
    `, { wide: true });
  }

  // Writes one immutable auditLog entry per changed field - used whenever an
  // authorised manager manually overrides a computed rate/amount.
  async function writeAuditEntry(entityType, entityId, field, oldValue, newValue, reason) {
    await state.db.collection('auditLog').add({
      entityType, entityId, field, oldValue, newValue, reason,
      changedBy: state.session ? state.session.name : '', changedAt: new Date().toISOString(),
    });
  }
  function labourLogOverrideModal(logId) {
    const log = state.labourLogs.find((g) => g.id === logId);
    if (!log) return;
    openModal(`
      <div class="modal-head"><h3>Rate for ${esc(log.labourName)}, ${esc(log.date)}</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      <p class="helptext" style="margin-bottom:12px;">Computed from ${log.hours} hrs${log.tierLines ? ' (' + esc(tierBreakdownLabel(log.tierLines)) + ')' : ''}. Overriding replaces the amounts below and is recorded in the audit log with your name, the old and new values, and your reason.</p>
      <form data-onsubmit="labour-log-override-save" data-id="${logId}">
        <div class="field-row" style="margin-bottom:12px;">
          <div class="field"><label class="field-label">Bill amount ($, charged to company)</label><input type="number" step="0.01" min="0" name="amount" value="${log.amount || 0}" required></div>
          <div class="field"><label class="field-label">Pay amount ($, paid to worker)</label><input type="number" step="0.01" min="0" name="payAmount" value="${log.payAmount || 0}" required></div>
        </div>
        <div class="field"><label class="field-label">Reason for override (required, authorised managers only)</label><textarea name="reason" rows="2" required></textarea></div>
        <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px;">
          <button type="button" class="btn" data-action="modal-close">Cancel</button>
          <button type="submit" class="btn btn-primary">Save override</button>
        </div>
      </form>
    `);
  }

  // Invoices (bills a Labour company for approved hours)
  let invoiceDraft = null;
  // Set when someone is sent to add a charge rate in the middle of making an invoice.
  let pendingInvoice = null;
  const invoicesUi = { tab: 'unpaid' };
  function invoiceStatus(inv) {
    if (inv.status === 'Paid') return 'Paid';
    if (inv.status === 'Sent' && invoiceDates(inv).due < todayStr()) return 'Overdue';
    return inv.status || 'Draft';
  }
  function invoiceStatusPill(inv) {
    const st = invoiceStatus(inv);
    const cls = { Paid: 'pill-paid', Overdue: 'pill-cancelled', Sent: 'pill-approved', Draft: 'pill-pending' }[st] || 'pill-pending';
    return `<span class="pill ${cls}">${st}</span>`;
  }
  function overdueInvoices() { return state.invoices.filter((inv) => invoiceStatus(inv) === 'Overdue'); }

  function viewInvoices() {
    const all = state.invoices.slice().sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    const tabs = [['unpaid', 'Unpaid'], ['overdue', 'Overdue'], ['paid', 'Paid'], ['all', 'All']];
    const match = { unpaid: (i) => invoiceStatus(i) !== 'Paid', overdue: (i) => invoiceStatus(i) === 'Overdue', paid: (i) => invoiceStatus(i) === 'Paid', all: () => true };
    const rows = all.filter(match[invoicesUi.tab] || match.all);
    const sum = (list) => list.reduce((t, i) => t + invoiceTotals(i).total, 0);
    const owed = all.filter((i) => invoiceStatus(i) !== 'Paid' && i.status !== 'Draft');
    const overdue = all.filter((i) => invoiceStatus(i) === 'Overdue');
    const drafts = all.filter((i) => (i.status || 'Draft') === 'Draft');
    const body = rows.length ? rows.map((inv) => {
      const d = invoiceDates(inv);
      const st = invoiceStatus(inv);
      return `<tr class="${st === 'Overdue' ? 'row-alert' : ''}">
      <td><div class="cell-title tnum">${esc(inv.invoiceRef)}</div><div class="cell-sub">${(inv.type || 'labour') === 'delivery' ? 'Deliveries' : 'Labour hours'}</div></td>
      <td>${esc(inv.companyName)}</td>
      <td class="nowrap">${pdfDate(inv.periodFrom)} to ${pdfDate(inv.periodTo)}</td>
      <td class="nowrap">${pdfDate(d.due)}${st === 'Overdue' ? `<div class="cell-sub txt-bad">${daysBetween(d.due, todayStr())} days late</div>` : ''}</td>
      <td class="num"><strong>${fmtMoney(invoiceTotals(inv).total)}</strong></td>
      <td class="num">${fmtMoney((Number(inv.subtotal != null ? inv.subtotal : inv.total) || 0) - (Number(inv.payTotal) || 0))}</td>
      <td>${invoiceStatusPill(inv)}</td>
      <td class="cell-actions">
        <button class="btn btn-sm" data-action="invoice-view" data-id="${inv.id}">View</button>
        <button class="btn btn-sm" data-action="invoice-pdf" data-id="${inv.id}">PDF</button>
        ${(inv.status || 'Draft') === 'Draft' ? `<button class="btn btn-sm" data-action="invoice-mark-sent" data-id="${inv.id}">Mark sent</button>` : ''}
        ${inv.status === 'Sent' ? `<button class="btn btn-sm" data-action="invoice-mark-paid" data-id="${inv.id}">Mark paid</button>` : ''}
      </td>
    </tr>`;
    }).join('') : `<tr><td colspan="8"><div class="empty-state">${invoicesUi.tab === 'overdue' ? 'Nothing overdue.' : invoicesUi.tab === 'paid' ? 'No paid invoices yet.' : 'No invoices here. Make one from a company\u2019s records with New invoice.'}</div></td></tr>`;
    return `
      <div class="view-header">
        <div><h1>Invoices</h1><div class="sub">Bill each company for its deliveries or labour hours at the rate you charge them.</div></div>
        <button class="btn btn-primary" data-action="invoice-generate">New invoice</button>
      </div>
      <div class="grid-stats">
        <div class="stat-tile"><div class="stat-label">Waiting to be paid</div><div class="stat-value">${fmtMoney(sum(owed))}</div><div class="stat-sub">${owed.length} invoice${owed.length === 1 ? '' : 's'} sent</div></div>
        <div class="stat-tile ${overdue.length ? 'tone-bad' : ''}"><div class="stat-label">Overdue</div><div class="stat-value ${overdue.length ? 'txt-bad' : ''}">${fmtMoney(sum(overdue))}</div><div class="stat-sub">${overdue.length ? `${overdue.length} past the due date` : 'All on time'}</div></div>
        <div class="stat-tile"><div class="stat-label">Drafts not sent</div><div class="stat-value">${fmtMoney(sum(drafts))}</div><div class="stat-sub">${drafts.length} draft${drafts.length === 1 ? '' : 's'}</div></div>
      </div>
      <div class="tabs" role="tablist">${tabs.map(([k, l]) => `<button class="tab ${invoicesUi.tab === k ? 'active' : ''}" data-action="invoice-tab" data-tab="${k}">${l}${k === 'overdue' && overdue.length ? `<span class="tab-count">${overdue.length}</span>` : ''}</button>`).join('')}</div>
      <div class="table-wrap"><table class="data"><thead><tr><th>Invoice</th><th>Company</th><th>Period</th><th>Due</th><th class="num">Total</th><th class="num">Profit</th><th>Status</th><th></th></tr></thead><tbody>${body}</tbody></table></div>
    `;
  }
  function daysBetween(a, b) { return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000); }
  function invoicePeriods() {
    const t = new Date();
    const ymd = (d) => toDateStr(d);
    const lastWeekStart = startOfWeek(new Date(t.getFullYear(), t.getMonth(), t.getDate() - 7));
    const lastWeekEnd = new Date(lastWeekStart.getFullYear(), lastWeekStart.getMonth(), lastWeekStart.getDate() + 6);
    const thisWeek = startOfWeek(t);
    return [
      ['last-week', 'Last week', ymd(lastWeekStart), ymd(lastWeekEnd)],
      ['this-week', 'This week', ymd(thisWeek), todayStr()],
      ['last-month', 'Last month', ymd(new Date(t.getFullYear(), t.getMonth() - 1, 1)), ymd(new Date(t.getFullYear(), t.getMonth(), 0))],
      ['this-month', 'This month', monthStart(), todayStr()],
    ];
  }
  function invoiceGenerateModal(companyId) {
    const companies = activeCompanies().slice().sort((a, b) => a.name.localeCompare(b.name));
    const missing = companies.filter((c) => !hasChargeRates(c));
    const periods = invoicePeriods();
    const label = (c) => `${esc(c.name)}${(c.type || 'delivery') === 'labour' ? ' (labour hours)' : ' (deliveries)'}${hasChargeRates(c) ? '' : ', no charge rate yet'}`;
    const [, , from, to] = periods[0];
    openModal(`
      <div class="modal-head"><h3>New invoice</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      ${companies.length ? `
      <form data-onsubmit="invoice-preview">
        <div class="field" style="margin-bottom:12px;"><label class="field-label">Company</label><select name="companyId" required><option value="">Choose a company</option>${companies.map((c) => `<option value="${c.id}" ${c.id === companyId ? 'selected' : ''}>${label(c)}</option>`).join('')}</select></div>
        <div class="field" style="margin-bottom:8px;"><span class="field-label">Period</span>
          <div class="seg-choice">${periods.map(([k, label, f, t], i) => `<label class="seg-option"><input type="radio" name="period" value="${k}" data-from="${f}" data-to="${t}" data-onchange="invoice-period" ${i === 0 ? 'checked' : ''}><span>${label}</span></label>`).join('')}</div>
        </div>
        <div class="field-row" style="margin-bottom:12px;">
          <div class="field"><label class="field-label">From</label><input type="date" name="from" value="${from}" required></div>
          <div class="field"><label class="field-label">To</label><input type="date" name="to" value="${to}" required></div>
        </div>
        <div class="field" style="margin-bottom:12px;"><span class="field-label">Show on the invoice</span>
          <div class="seg-choice">
            <label class="seg-option"><input type="radio" name="layout" value="daily" checked><span>Daily totals</span></label>
            <label class="seg-option"><input type="radio" name="layout" value="lines"><span>Every record</span></label>
          </div>
          <p class="helptext">Daily totals put one line per day on the invoice (blocks or hours, and the amount). Every record lists each block or shift.</p></div>
        ${missing.length ? `<p class="helptext">${missing.length === 1 ? `${esc(missing[0].name)} has` : `${missing.length} companies have`} no charge rate yet. You can pick ${missing.length === 1 ? 'it' : 'them'} and add the rate before the invoice is made.</p>` : ''}
        <div class="modal-actions">
          <button type="button" class="btn" data-action="modal-close">Cancel</button>
          <button type="submit" class="btn btn-primary">Preview</button>
        </div>
      </form>` : `<p class="helptext">No companies yet. Add one on the Companies page first.</p>`}
    `);
  }
  // Collects what can go on an invoice: approved, uninvoiced labour hours, or
  // delivery records that aren't on another invoice yet.
  function invoiceCandidates(company, from, to) {
    if ((company.type || 'delivery') === 'labour') {
      const logs = state.labourLogs.filter((g) => g.companyId === company.id && g.status === 'Approved' && !g.invoiceId && g.date >= from && g.date <= to);
      return logs.map((g) => ({ logId: g.id, labourName: g.labourName, date: g.date, workType: g.workType, category: g.category || 'Standard', tierSummary: tierBreakdownLabel(g.tierLines), hours: g.hours, rate: g.rate, amount: g.amount, payRate: g.payRate, payAmount: g.payAmount }));
    }
    const unitRate = (r) => Number(company[VEHICLE_CHARGE_FIELD[r.vehicle || 'Car'] || 'chargeOtherRate']) || 0;
    return allRecordsFlat()
      .filter((r) => sameCompany(r, company) && !r.invoiceId && r.status !== 'Cancelled' && r.date >= from && r.date <= to)
      .sort((a, b) => (a.date + a.block).localeCompare(b.date + b.block))
      .map((r) => ({ recordId: r.id, date: r.date, driverName: r.driverName, block: r.block || '', vehicle: r.vehicle || 'Car', parcels: Number(r.parcels) || 0, rate: unitRate(r), amount: recordCharge(r), payAmount: finalPay(r) }));
  }
  function invoicePreviewModal(companyId, from, to, layout) {
    layout = layout === 'lines' ? 'lines' : 'daily';
    const company = state.companies.find((c) => c.id === companyId);
    if (!company) return;
    if (!hasChargeRates(company)) {
      pendingInvoice = { companyId, from, to, layout };
      openModal(`
        <div class="modal-head"><h3>Invoice for ${esc(company.name)}</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
        <div class="banner banner-warn"><strong>${esc(company.name)} has no charge rate yet</strong><span>Add what you charge them${(company.type || 'delivery') === 'labour' ? ' per hour' : ' for each vehicle'}. The invoice is worked out from it, and you'll come straight back here.</span></div>
        <div class="modal-actions">
          <button class="btn" data-action="invoice-generate" data-company="${company.id}">Back</button>
          <button class="btn btn-primary" data-action="invoice-add-rate" data-id="${company.id}">Add charge rate</button>
        </div>`);
      return;
    }
    const delivery = (company.type || 'delivery') !== 'labour';
    const items = invoiceCandidates(company, from, to);
    const total = Math.round(items.reduce((t, li) => t + (Number(li.amount) || 0), 0) * 100) / 100;
    const payTotal = Math.round(items.reduce((t, li) => t + (Number(li.payAmount) || 0), 0) * 100) / 100;
    const zero = items.filter((li) => !Number(li.amount)).length;
    invoiceDraft = { type: delivery ? 'delivery' : 'labour', companyId, companyName: company.name, from, to, lineItems: items, total, payTotal, layout };
    if (layout === 'daily' && items.length) {
      const view = invoiceTable({ type: invoiceDraft.type, layout, lineItems: items }, true);
      const totals0 = invoiceTotals({ subtotal: total });
      openModal(`
        <div class="modal-head"><h3>Invoice for ${esc(company.name)}</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
        <p class="helptext" style="margin-bottom:10px;">${pdfDate(from)} to ${pdfDate(to)}: ${view.rows.length} day${view.rows.length === 1 ? '' : 's'}, ${items.length} ${delivery ? 'record' : 'shift'}${items.length === 1 ? '' : 's'}. One line per day on the invoice.</p>
        ${zero ? `<div class="banner banner-warn"><strong>${zero} ${delivery ? 'record' : 'shift'}${zero === 1 ? ' has' : 's have'} no charge</strong><span>Check the company's rate for that vehicle${company.rateType === 'per_parcel' ? ', or the parcels on those records' : ''}.</span></div>` : ''}
        <div class="table-wrap" style="max-height:340px;overflow-y:auto;"><table class="data"><thead><tr>${view.head.map((h, i) => `<th class="${i >= view.numFrom ? 'num' : ''}">${esc(h)}</th>`).join('')}</tr></thead>
          <tbody>${view.rows.map((r) => `<tr>${r.map((v, i) => `<td class="${i >= view.numFrom ? 'num' : ''}">${esc(v)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
        <dl class="kv invoice-sum">
          <dt>${delivery ? 'Driver pay' : 'Worker pay'}</dt><dd class="num">${fmtMoney(payTotal)}</dd>
          <dt>Profit</dt><dd class="num ${total - payTotal < 0 ? 'txt-bad' : ''}">${fmtMoney(total - payTotal)}</dd>
          ${totals0.hasGst ? `<dt>Subtotal</dt><dd class="num">${fmtMoney(totals0.subtotal)}</dd><dt>GST</dt><dd class="num">${fmtMoney(totals0.gst)}</dd>` : ''}
          <dt><strong>Invoice total</strong></dt><dd class="num"><strong>${fmtMoney(totals0.total)}</strong></dd>
        </dl>
        <p class="helptext" style="text-align:right;">Pay and profit are only shown to you, not on the invoice.</p>
        <div class="modal-actions">
          <button class="btn" data-action="invoice-generate" data-company="${company.id}">Back</button>
          <button class="btn btn-primary" data-action="invoice-commit">Create invoice</button>
        </div>
      `, { wide: true });
      return;
    }
    const head = delivery
      ? '<th>Date</th><th>Driver</th><th>Block</th><th>Vehicle</th><th class="num">Parcels</th><th class="num">Charge</th><th class="num">Driver pay</th>'
      : '<th>Date</th><th>Worker</th><th>Work</th><th class="num">Hours</th><th class="num">Rate</th><th class="num">Charge</th><th class="num">Worker pay</th>';
    const rowsHtml = items.length ? items.map((li) => delivery
      ? `<tr class="${!Number(li.amount) ? 'row-alert' : ''}"><td>${pdfDate(li.date)}</td><td>${esc(li.driverName)}</td><td>${esc(li.block)}</td><td>${esc(li.vehicle)}</td><td class="num">${li.parcels || ''}</td><td class="num">${fmtMoney(li.amount)}</td><td class="num">${fmtMoney(li.payAmount)}</td></tr>`
      : `<tr><td>${pdfDate(li.date)}</td><td>${esc(li.labourName)}</td><td>${esc(LABOUR_TYPE_LABEL[li.workType] || li.workType)}</td><td class="num">${li.hours}</td><td class="num">${fmtMoney(li.rate)}</td><td class="num">${fmtMoney(li.amount)}</td><td class="num">${fmtMoney(li.payAmount)}</td></tr>`).join('')
      : `<tr><td colspan="7"><div class="empty-state">${delivery ? 'No records for this company in that period that aren\u2019t already invoiced.' : 'No approved hours in that period that aren\u2019t already invoiced.'}</div></td></tr>`;
    const totals = invoiceTotals({ subtotal: total });
    openModal(`
      <div class="modal-head"><h3>Invoice for ${esc(company.name)}</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      <p class="helptext" style="margin-bottom:10px;">${pdfDate(from)} to ${pdfDate(to)}, ${items.length} ${delivery ? 'record' : 'shift'}${items.length === 1 ? '' : 's'}</p>
      ${zero ? `<div class="banner banner-warn"><strong>${zero} line${zero === 1 ? ' has' : 's have'} no charge</strong><span>Check the company's rate for that vehicle${company.rateType === 'per_parcel' ? ', or the parcels on those records' : ''}.</span></div>` : ''}
      <div class="table-wrap" style="max-height:340px;overflow-y:auto;"><table class="data"><thead><tr>${head}</tr></thead><tbody>${rowsHtml}</tbody></table></div>
      <dl class="kv invoice-sum">
        <dt>${delivery ? 'Driver pay' : 'Worker pay'}</dt><dd class="num">${fmtMoney(payTotal)}</dd>
        <dt>Profit</dt><dd class="num ${total - payTotal < 0 ? 'txt-bad' : ''}">${fmtMoney(total - payTotal)}</dd>
        ${totals.hasGst ? `<dt>Subtotal</dt><dd class="num">${fmtMoney(totals.subtotal)}</dd><dt>GST</dt><dd class="num">${fmtMoney(totals.gst)}</dd>` : ''}
        <dt><strong>Invoice total</strong></dt><dd class="num"><strong>${fmtMoney(totals.total)}</strong></dd>
      </dl>
      <p class="helptext" style="text-align:right;">Pay and profit are only shown to you, not on the invoice.</p>
      <div class="modal-actions">
        <button class="btn" data-action="invoice-generate" data-company="${company.id}">Back</button>
        <button class="btn btn-primary" data-action="invoice-commit" ${items.length ? '' : 'disabled'}>Create invoice</button>
      </div>
    `, { wide: true });
  }
  // Invoice PDF
  // jsPDF + AutoTable are served from /vendor and loaded only when needed.
  const scriptLoads = {};
  // The Excel library is large, so it is only loaded the first time it's needed.
  async function excelLib() {
    if (window.ExcelJS) return window.ExcelJS;
    try { await loadScriptOnce('vendor/exceljs.min.js'); } catch (e) { throw new Error('Could not load the Excel tool. Check your connection and try again.'); }
    return window.ExcelJS;
  }
  function loadScriptOnce(src) {
    if (!scriptLoads[src]) {
      scriptLoads[src] = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = src; s.async = true;
        s.onload = () => resolve();
        s.onerror = () => { delete scriptLoads[src]; reject(new Error('Could not load the PDF tool. Check your connection and try again.')); };
        document.head.appendChild(s);
      });
    }
    return scriptLoads[src];
  }
  async function loadPdfLib() {
    await loadScriptOnce('vendor/jspdf.umd.min.js');
    await loadScriptOnce('vendor/jspdf.plugin.autotable.min.js');
    if (!window.jspdf || !window.jspdf.jsPDF) throw new Error('The PDF tool did not load. Refresh the page and try again.');
    if (pdfLogoData === null) {
      try {
        const blob = await (await fetch('brand/big-box-group-logo-pdf.jpg', { cache: 'force-cache' })).blob();
        pdfLogoData = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(blob); });
      } catch (e) { pdfLogoData = ''; }
    }
    return window.jspdf.jsPDF;
  }
  // The Big Box Group logo at the top of invoices and pay slips (a small JPEG keeps the PDF light).
  let pdfLogoData = null;
  function pdfHeaderBrand(doc, s, x, INK, size) {
    const name = s.businessName || 'The Big Box Group';
    if (pdfLogoData && /^(the )?big box group$/i.test(name.trim())) { doc.addImage(pdfLogoData, 'JPEG', x, 9, 54, 15.9, 'bbg-logo', 'FAST'); return; }
    doc.setFont('helvetica', 'bold'); doc.setFontSize(size); doc.setTextColor(...INK);
    doc.text(name, x, 22);
  }
  function invoiceDates(inv) {
    const issued = String(inv.issuedDate || inv.createdAt || todayStr()).slice(0, 10);
    const terms = inv.termsDays != null ? Number(inv.termsDays) || 0 : Number(state.settings.invoiceTermsDays != null ? state.settings.invoiceTermsDays : 14) || 0;
    if (inv.dueDate) return { issued, due: inv.dueDate, terms };
    const [y, m, d] = issued.split('-').map(Number);
    return { issued, due: toDateStr(new Date(y, m - 1, d + terms)), terms };
  }
  function invoiceTotals(inv) {
    const subtotal = Math.round((Number(inv.subtotal != null ? inv.subtotal : inv.total) || 0) * 100) / 100;
    const gst = state.settings.invoiceGst === 'add10' ? Math.round(subtotal * 10) / 100 : 0;
    return { subtotal, gst, total: Math.round((subtotal + gst) * 100) / 100, hasGst: state.settings.invoiceGst === 'add10' };
  }
  function pdfDate(dateStr) {
    if (!dateStr) return '';
    const [y, m, d] = String(dateStr).slice(0, 10).split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' });
  }
  async function downloadInvoicePdf(invId) {
    const inv = state.invoices.find((i) => i.id === invId);
    if (!inv) { toast('Invoice not found.', 'err'); return; }
    const JsPDF = await loadPdfLib();
    const s = state.settings;
    const company = state.companies.find((c) => c.id === inv.companyId) || {};
    const { issued, due } = invoiceDates(inv);
    const totals = invoiceTotals(inv);
    const BRAND = [223, 93, 28], INK = [19, 31, 60], MUTED = [71, 81, 106], LINE = [221, 225, 232], TINT = [247, 248, 250];
    const money = (n) => fmtMoney(n);

    const doc = new JsPDF({ unit: 'mm', format: 'a4' });
    const W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight(), M = 16;

    // Header
    pdfHeaderBrand(doc, s, M, INK, 18);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.setTextColor(...MUTED);
    const fromBits = [s.invoiceAbn ? 'ABN ' + s.invoiceAbn : '', s.invoicePhone, s.invoiceEmail].filter(Boolean).join('   ');
    if (fromBits) doc.text(fromBits, M, 29);
    if (s.invoiceAddress) doc.text(s.invoiceAddress, M, 34);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(16); doc.setTextColor(...BRAND);
    doc.text(totals.hasGst ? 'Tax invoice' : 'Invoice', W - M, 22, { align: 'right' });
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9.5); doc.setTextColor(...INK);
    doc.text(inv.invoiceRef || '', W - M, 29, { align: 'right' });
    doc.setDrawColor(...BRAND); doc.setLineWidth(0.8); doc.line(M, 40, W - M, 40);

    // Bill to + invoice facts
    let y = 52;
    doc.setFont('helvetica', 'bold'); doc.setFontSize(8.5); doc.setTextColor(...MUTED);
    doc.text('Bill to', M, y);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(12); doc.setTextColor(...INK);
    doc.text(inv.companyName || company.name || '', M, y + 7);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(...MUTED);
    const billLines = [company.contactPerson ? 'Attn: ' + company.contactPerson : '', company.abn ? 'ABN ' + company.abn : '', company.address || company.siteAddress || '', company.email || ''].filter(Boolean);
    billLines.forEach((line, i) => doc.text(doc.splitTextToSize(line, 90)[0], M, y + 13 + i * 5));

    const facts = [['Invoice number', inv.invoiceRef || ''], ['Issue date', pdfDate(issued)], ['Due date', pdfDate(due)], ['Work period', pdfDate(inv.periodFrom) + ' – ' + pdfDate(inv.periodTo)]];
    facts.forEach(([k, v], i) => {
      const fy = y + i * 6.5;
      doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.setTextColor(...MUTED); doc.text(k, W - M - 62, fy);
      doc.setFont('helvetica', 'bold'); doc.setTextColor(...INK); doc.text(v, W - M, fy, { align: 'right' });
    });

    // Line items: what the client is billed, never pay or profit
    const startY = Math.max(y + 16 + billLines.length * 5, y + facts.length * 6.5 + 6);
    const table = invoiceTable(inv, false);
    const numFrom = table.numFrom, lastCol = table.head.length - 1;
    doc.autoTable({
      startY,
      margin: { left: M, right: M },
      head: [table.head],
      body: table.rows,
      theme: 'plain',
      styles: { font: 'helvetica', fontSize: 9, textColor: INK, cellPadding: { top: 2.6, bottom: 2.6, left: 3, right: 3 }, lineColor: LINE, lineWidth: { bottom: 0.2 } },
      headStyles: { fillColor: TINT, textColor: MUTED, fontStyle: 'bold', fontSize: 8.5, lineWidth: { bottom: 0.4 }, lineColor: LINE },
      columnStyles: Object.fromEntries([...Array(table.head.length).keys()].filter((i) => i >= numFrom).map((i) => [i, { halign: 'right' }]).concat([[lastCol, { halign: 'right', fontStyle: 'bold' }]])),
      didParseCell: (data) => { if (data.section === 'head' && data.column.index >= numFrom) data.cell.styles.halign = 'right'; },
    });

    // Totals
    y = doc.lastAutoTable.finalY + 8;
    if (y > H - 70) { doc.addPage(); y = 24; }
    const tx = W - M - 70;
    const totalRows = [['Subtotal', money(totals.subtotal)]];
    if (totals.hasGst) totalRows.push(['GST (10%)', money(totals.gst)]);
    doc.setFontSize(9.5);
    totalRows.forEach(([k, v], i) => {
      doc.setFont('helvetica', 'normal'); doc.setTextColor(...MUTED); doc.text(k, tx, y + i * 6.5);
      doc.setTextColor(...INK); doc.text(v, W - M, y + i * 6.5, { align: 'right' });
    });
    y += totalRows.length * 6.5;
    doc.setDrawColor(...BRAND); doc.setLineWidth(0.5); doc.line(tx, y + 1, W - M, y + 1);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(11); doc.setTextColor(...INK); doc.text('Total due', tx, y + 8);
    doc.setTextColor(...BRAND); doc.text(money(totals.total) + ' AUD', W - M, y + 8, { align: 'right' });
    if (totals.hasGst) { doc.setFont('helvetica', 'normal'); doc.setFontSize(7.5); doc.setTextColor(...MUTED); doc.text('Total includes GST of ' + money(totals.gst), W - M, y + 17, { align: 'right' }); }

    // Payment details
    if (s.invoiceBankName || s.invoiceBsb || s.invoiceAccount) {
      let py = y + 26;
      doc.setDrawColor(...LINE); doc.setLineWidth(0.3); doc.line(M, py - 6, W - M, py - 6);
      doc.setFont('helvetica', 'bold'); doc.setFontSize(9); doc.setTextColor(...INK); doc.text('How to pay', M, py);
      doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(...INK);
      const payLines = [['Account name', s.invoiceBankName], ['BSB', s.invoiceBsb], ['Account number', s.invoiceAccount], ['Reference', inv.invoiceRef], ['Pay by', pdfDate(due)]].filter((r) => r[1]);
      payLines.forEach(([k, v], i) => { doc.setTextColor(...MUTED); doc.text(k, M, py + 7 + i * 5.5); doc.setTextColor(...INK); doc.text(String(v), M + 34, py + 7 + i * 5.5); });
    }

    // Footer on every page
    const pages = doc.getNumberOfPages();
    for (let p = 1; p <= pages; p++) {
      doc.setPage(p);
      doc.setDrawColor(...LINE); doc.setLineWidth(0.3); doc.line(M, H - 16, W - M, H - 16);
      doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(...MUTED);
      doc.text(s.invoiceNote || 'Thank you for your business.', M, H - 10);
      doc.text(`${inv.invoiceRef || ''}, page ${p} of ${pages}`, W - M, H - 10, { align: 'right' });
    }

    const safeName = `${inv.invoiceRef || 'Invoice'} ${inv.companyName || ''}`.replace(/[\\/:*?"<>|]+/g, '').trim();
    doc.save(safeName + '.pdf');
    toast('Invoice PDF downloaded.', 'ok');
  }

  // What the client sees on the invoice: one line per day (layout 'daily', the
  // default for new invoices) or every record. Older invoices have no layout and keep every record.
  function invoiceTable(inv, isNew) {
    const delivery = (inv.type || 'labour') === 'delivery';
    const items = (inv.lineItems || []).slice().sort((a, b) => String(a.date).localeCompare(String(b.date)));
    const layout = inv.layout || (isNew ? 'daily' : 'lines');
    if (layout !== 'daily') return { head: invoiceLineHead(inv), rows: items.map((li) => invoiceLineCells(inv, li)), numFrom: delivery ? 4 : 3 };
    const byDay = new Map();
    for (const li of items) {
      const d = byDay.get(li.date) || { n: 0, people: new Set(), vehicles: {}, parcels: 0, hours: 0, amount: 0 };
      d.n++; d.amount += Number(li.amount) || 0;
      if (delivery) { d.people.add(li.driverName); d.vehicles[li.vehicle || 'Car'] = (d.vehicles[li.vehicle || 'Car'] || 0) + 1; d.parcels += Number(li.parcels) || 0; }
      else { d.people.add(li.labourName); d.hours += Number(li.hours) || 0; }
      byDay.set(li.date, d);
    }
    const rows = [...byDay.entries()].map(([date, d]) => delivery
      ? [pdfDate(date), Object.entries(d.vehicles).map(([v, n]) => `${n} ${v}`).join(', '), String(d.n), String(d.people.size), d.parcels ? String(d.parcels) : '', fmtMoney(Math.round(d.amount * 100) / 100)]
      : [pdfDate(date), String(d.people.size), String(d.n), d.hours.toFixed(2), fmtMoney(Math.round(d.amount * 100) / 100)]);
    return { head: delivery ? ['Date', 'Vehicles', 'Blocks', 'Drivers', 'Parcels', 'Amount'] : ['Date', 'Workers', 'Shifts', 'Hours', 'Amount'], rows, numFrom: delivery ? 2 : 1 };
  }
  function invoiceLineCells(inv, li) {
    if ((inv.type || 'labour') === 'delivery') return [pdfDate(li.date), li.driverName || '', li.block || '', li.vehicle || '', li.parcels ? String(li.parcels) : '', fmtMoney(li.amount)];
    return [pdfDate(li.date), li.labourName || '', LABOUR_TYPE_LABEL[li.workType] || li.workType || '', (Number(li.hours) || 0).toFixed(2), fmtMoney(li.rate), fmtMoney(li.amount)];
  }
  function invoiceLineHead(inv) {
    return (inv.type || 'labour') === 'delivery' ? ['Date', 'Driver', 'Block', 'Vehicle', 'Parcels', 'Amount'] : ['Date', 'Worker', 'Work', 'Hours', 'Rate', 'Amount'];
  }
  // Pay slips: what each driver earned in a period, record by record.
  function drawPaySlip(doc, driverName, from, to) {
    const s = state.settings;
    const BRAND = [223, 93, 28], INK = [19, 31, 60], MUTED = [71, 81, 106], LINE = [221, 225, 232], TINT = [247, 248, 250];
    const W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight(), M = 16;
    const recs = allRecordsFlat().filter((r) => coName(r.driverName) === coName(driverName) && r.date >= from && r.date <= to && r.status !== 'Cancelled')
      .sort((a, b) => (a.date + (a.block || '')).localeCompare(b.date + (b.block || '')));
    const driver = state.drivers.find((d) => d.name === driverName) || {};
    pdfHeaderBrand(doc, s, M, INK, 16);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.setTextColor(...MUTED);
    const fromBits = [s.invoiceAbn ? 'ABN ' + s.invoiceAbn : '', s.invoicePhone, s.invoiceEmail].filter(Boolean).join('   ');
    if (fromBits) doc.text(fromBits, M, 29);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(15); doc.setTextColor(...BRAND);
    doc.text('Pay slip', W - M, 22, { align: 'right' });
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(...INK);
    doc.text(`${pdfDate(from)} to ${pdfDate(to)}`, W - M, 29, { align: 'right' });
    doc.setDrawColor(...BRAND); doc.setLineWidth(0.8); doc.line(M, 36, W - M, 36);

    doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.setTextColor(...MUTED); doc.text('Driver', M, 46);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(12.5); doc.setTextColor(...INK); doc.text(driverName, M, 53);
    if (driver.abn) { doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(...MUTED); doc.text('ABN ' + driver.abn, M, 59); }

    const sum = (f) => recs.reduce((t, r) => t + (Number(r[f]) || 0), 0);
    const total = recs.reduce((t, r) => t + finalPay(r), 0);
    const paid = recs.filter((r) => r.status === 'Paid').reduce((t, r) => t + finalPay(r), 0);
    const facts = [['Jobs', String(recs.length)], ['Parcels', String(sum('parcels'))], ['Paid so far', fmtMoney(paid)], ['Still to pay', fmtMoney(total - paid)]];
    facts.forEach(([k, v], i) => {
      doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.setTextColor(...MUTED); doc.text(k, W - M - 58, 46 + i * 6);
      doc.setFont('helvetica', 'bold'); doc.setTextColor(...INK); doc.text(v, W - M, 46 + i * 6, { align: 'right' });
    });

    doc.autoTable({
      startY: 74,
      margin: { left: M, right: M },
      head: [['Date', 'Ref', 'Block', 'Company', 'Vehicle', 'Parcels', 'Base', 'Bonus', 'Adj.', 'Pay']],
      body: recs.map((r) => [pdfDate(r.date), r.paymentRef || '', r.block || '', r.companyName || '', r.vehicle || '', r.parcels ? String(r.parcels) : '', fmtMoney(r.baseRate), Number(r.bonus) ? fmtMoney(r.bonus) : '', Number(r.adjustment) ? fmtMoney(r.adjustment) : '', fmtMoney(finalPay(r))]),
      foot: [['Total', '', '', '', '', String(sum('parcels')), fmtMoney(sum('baseRate')), fmtMoney(sum('bonus')), fmtMoney(sum('adjustment')), fmtMoney(total)]],
      theme: 'plain',
      styles: { font: 'helvetica', fontSize: 8.5, textColor: INK, cellPadding: { top: 2.2, bottom: 2.2, left: 2, right: 2 }, lineColor: LINE, lineWidth: { bottom: 0.2 } },
      headStyles: { fillColor: TINT, textColor: MUTED, fontStyle: 'bold' },
      footStyles: { fillColor: TINT, textColor: INK, fontStyle: 'bold' },
      columnStyles: { 5: { halign: 'right' }, 6: { halign: 'right' }, 7: { halign: 'right' }, 8: { halign: 'right' }, 9: { halign: 'right', fontStyle: 'bold' } },
      didParseCell: (data) => { if (data.section !== 'body' && data.column.index >= 5) data.cell.styles.halign = 'right'; },
    });
    doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(...MUTED);
    doc.setDrawColor(...LINE); doc.setLineWidth(0.3); doc.line(M, H - 16, W - M, H - 16);
    doc.text(`Made ${pdfDate(todayStr())}. Questions about this pay slip? Contact ${s.businessName || 'the office'}${s.invoicePhone ? ' on ' + s.invoicePhone : ''}.`, M, H - 10);
    return recs.length;
  }
  async function downloadPaySlips(names, from, to) {
    const JsPDF = await loadPdfLib();
    const doc = new JsPDF({ unit: 'mm', format: 'a4' });
    let first = true, made = 0;
    for (const name of names) {
      if (!first) doc.addPage();
      if (drawPaySlip(doc, name, from, to)) made++;
      first = false;
    }
    const label = names.length === 1 ? names[0] : 'All drivers';
    doc.save(`Pay slip ${label} ${from} to ${to}.pdf`.replace(/[\\/:*?"<>|]+/g, ''));
    toast(`${made} pay slip${made === 1 ? '' : 's'} downloaded.`, 'ok');
  }


  // My pay slips: drivers and labour see their own pay by week (or any dates)
  // and download a pay slip. Uses only their own records, which is all the
  // server sends them.
  const myPayUi = { range: 'this-week', from: '', to: '' };
  function myPayMe() {
    if (isDriverRole()) { const d = state.drivers.find((x) => x.id === currentDriverId()) || state.drivers[0] || {}; return { kind: 'driver', name: d.name || (state.session && state.session.name) || '', person: d }; }
    const l = state.labour.find((x) => x.id === currentLabourId()) || state.labour[0] || {};
    return { kind: 'labour', name: l.name || (state.session && state.session.name) || '', person: l };
  }
  function myPayLines(from, to) {
    const me = myPayMe();
    if (me.kind === 'driver') {
      return allRecordsFlat().filter((r) => coName(r.driverName) === coName(me.name) && r.status !== 'Cancelled' && r.date >= from && r.date <= to)
        .map((r) => ({ date: r.date, company: r.companyName || '', detail: [r.block, r.vehicle].filter(Boolean).join(', '), qty: Number(r.parcels) || 0, amount: finalPay(r), paid: r.status === 'Paid' }));
    }
    return state.labourLogs.filter((g) => g.status === 'Approved' && g.date >= from && g.date <= to)
      .map((g) => ({ date: g.date, company: g.companyName || '', detail: [LABOUR_TYPE_LABEL[g.workType] || g.workType, g.category && g.category !== 'Standard' ? g.category : ''].filter(Boolean).join(', '), qty: Number(g.hours) || 0, amount: Number(g.payAmount) || 0, paid: !!g.paid }));
  }
  function myPayRange() {
    const today = new Date(); const mon = startOfWeek(today);
    const add = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
    if (myPayUi.range === 'last-week') return { from: toDateStr(add(mon, -7)), to: toDateStr(add(mon, -1)) };
    if (myPayUi.range === 'this-month') return { from: toDateStr(new Date(today.getFullYear(), today.getMonth(), 1)), to: toDateStr(today) };
    if (myPayUi.range === 'last-month') return { from: toDateStr(new Date(today.getFullYear(), today.getMonth() - 1, 1)), to: toDateStr(new Date(today.getFullYear(), today.getMonth(), 0)) };
    if (myPayUi.range === 'custom') return { from: myPayUi.from || toDateStr(mon), to: myPayUi.to || toDateStr(today) };
    return { from: toDateStr(mon), to: toDateStr(add(mon, 6)) };
  }
  function viewMyPaySlips() {
    const me = myPayMe(); const labour = me.kind === 'labour';
    const { from, to } = myPayRange();
    const lines = myPayLines(from, to).sort((a, b) => a.date.localeCompare(b.date));
    const total = lines.reduce((t, l) => t + l.amount, 0), paid = lines.filter((l) => l.paid).reduce((t, l) => t + l.amount, 0);
    const qty = lines.reduce((t, l) => t + l.qty, 0);
    const tabs = [['this-week', 'This week'], ['last-week', 'Last week'], ['this-month', 'This month'], ['last-month', 'Last month'], ['custom', 'Choose dates']];
    // the last 8 weeks that had work
    const weeks = [];
    const mon = startOfWeek(new Date());
    for (let i = 0; i < 12 && weeks.length < 8; i++) {
      const a = new Date(mon); a.setDate(mon.getDate() - 7 * i); const b = new Date(a); b.setDate(a.getDate() + 6);
      const wf = toDateStr(a), wt = toDateStr(b); const wl = myPayLines(wf, wt);
      if (!wl.length) continue;
      const wTotal = wl.reduce((t, l) => t + l.amount, 0), wPaid = wl.filter((l) => l.paid).reduce((t, l) => t + l.amount, 0);
      weeks.push({ wf, wt, n: wl.length, total: wTotal, paid: wPaid });
    }
    const pill = (isPaid) => (isPaid ? '<span class="pill pill-paid">Paid</span>' : '<span class="pill pill-pending">To be paid</span>');
    const rows = lines.map((l) => `<tr><td class="nowrap">${pdfDate(l.date)}</td><td class="cell-wrap">${esc(l.company)}<div class="cell-sub">${esc([l.detail, labour ? `${l.qty.toFixed(2)} hours` : l.qty ? `${l.qty} parcels` : ''].filter(Boolean).join(' · '))}</div></td><td class="num"><strong>${fmtMoney(l.amount)}</strong><div class="cell-sub">${pill(l.paid)}</div></td></tr>`).join('');
    if (!bankUi.data) loadMyBank();
    const bankCard = bankUi.data ? `<div class="card" style="margin-top:22px;" id="myBank"><h2 class="card-title">Where your pay goes</h2>${labour || bankUi.data.set ? bankFormHtml(false) : '<p class="helptext">Add your bank details in <button class="link-btn" data-action="nav" data-route="onboarding">My profile and documents</button>.</p>'}</div>` : '';
    const bankNudge = bankUi.data && !bankUi.data.set ? `<div class="banner banner-warn" style="margin-bottom:14px;"><strong>Add your bank details so we can pay you</strong><span>${labour ? 'Add them under <strong>Where your pay goes</strong> at the bottom of this page.' : 'Open My profile and documents, then Bank details.'}</span></div>` : '';
    return `
      ${bankNudge}
      <div class="view-header">
        <div><h1>My pay slips</h1><div class="sub">${labour ? 'Pay for your approved hours' : 'Pay for your deliveries'}, ready to download.</div></div>
      </div>
      <div class="seg" style="margin-bottom:12px;">${tabs.map(([k, l]) => `<button type="button" aria-pressed="${myPayUi.range === k}" data-action="mypay-range" data-range="${k}">${l}</button>`).join('')}</div>
      ${myPayUi.range === 'custom' ? `<div class="field-row" style="margin-bottom:14px;max-width:460px;"><div class="field"><label class="field-label" for="mp-from">From</label><input id="mp-from" type="date" value="${from}" data-onchange="mypay-date" data-field="from"></div><div class="field"><label class="field-label" for="mp-to">To</label><input id="mp-to" type="date" value="${to}" data-onchange="mypay-date" data-field="to"></div></div>` : ''}
      <div class="grid-stats" style="margin-bottom:14px;">
        <div class="stat-tile accent"><div class="stat-label">Pay, ${pdfDate(from)} to ${pdfDate(to)}</div><div class="stat-value">${fmtMoney(total)}</div><div class="stat-sub">${lines.length} ${labour ? 'shift' : 'job'}${lines.length === 1 ? '' : 's'}${labour ? `, ${qty.toFixed(2)} hours` : qty ? `, ${qty} parcels` : ''}</div></div>
        <div class="stat-tile"><div class="stat-label">Paid</div><div class="stat-value">${fmtMoney(paid)}</div></div>
        <div class="stat-tile"><div class="stat-label">To be paid</div><div class="stat-value">${fmtMoney(total - paid)}</div></div>
      </div>
      <div style="margin-bottom:16px;"><button class="btn btn-primary" data-action="mypay-download" data-from="${from}" data-to="${to}" ${lines.length ? '' : 'disabled'}>Download pay slip (PDF)</button></div>
      ${lines.length ? `<div class="table-wrap"><table class="data mypay-table"><thead><tr><th>Date</th><th>${labour ? 'Company and work' : 'Company and job'}</th><th class="num">Pay</th></tr></thead><tbody>${rows}</tbody></table></div>`
        : `<div class="card"><p class="helptext">No ${labour ? 'approved hours' : 'jobs'} on these dates.${labour ? ' Hours show here once your supervisor approves them.' : ''}</p></div>`}
      ${weeks.length ? `<div class="section-title" style="margin-top:22px;"><h2>Recent weeks</h2></div>
        <div class="table-wrap"><table class="data mypay-table"><thead><tr><th>Week</th><th class="num">Pay</th><th></th></tr></thead><tbody>
        ${weeks.map((w) => `<tr><td class="cell-wrap">${pdfDate(w.wf)} to ${pdfDate(w.wt)}<div class="cell-sub">${w.n} ${labour ? 'shift' : 'job'}${w.n === 1 ? '' : 's'}</div></td><td class="num"><strong>${fmtMoney(w.total)}</strong><div class="cell-sub">${w.paid >= w.total - 0.005 ? '<span class="pill pill-paid">Paid</span>' : w.paid > 0 ? '<span class="pill pill-pending">Part paid</span>' : '<span class="pill pill-pending">To be paid</span>'}</div></td><td class="cell-actions"><button class="btn btn-sm" data-action="mypay-download" data-from="${w.wf}" data-to="${w.wt}">Pay slip</button></td></tr>`).join('')}
        </tbody></table></div>` : ''}
      ${bankCard}`;
  }
  function drawLabourPaySlip(doc, me, from, to) {
    const s = state.settings;
    const BRAND = [223, 93, 28], INK = [19, 31, 60], MUTED = [71, 81, 106], LINE = [221, 225, 232], TINT = [247, 248, 250];
    const W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight(), M = 16;
    const logs = state.labourLogs.filter((g) => g.status === 'Approved' && g.date >= from && g.date <= to).sort((a, b) => (a.date + (a.clockInAt || '')).localeCompare(b.date + (b.clockInAt || '')));
    pdfHeaderBrand(doc, s, M, INK, 16);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.setTextColor(...MUTED);
    const fromBits = [s.invoiceAbn ? 'ABN ' + s.invoiceAbn : '', s.invoicePhone, s.invoiceEmail].filter(Boolean).join('   ');
    if (fromBits) doc.text(fromBits, M, 29);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(15); doc.setTextColor(...BRAND); doc.text('Pay slip', W - M, 22, { align: 'right' });
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(...INK); doc.text(`${pdfDate(from)} to ${pdfDate(to)}`, W - M, 29, { align: 'right' });
    doc.setDrawColor(...BRAND); doc.setLineWidth(0.8); doc.line(M, 36, W - M, 36);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.setTextColor(...MUTED); doc.text('Worker', M, 46);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(12.5); doc.setTextColor(...INK); doc.text(me.name || '', M, 53);
    const hours = logs.reduce((t, g) => t + (Number(g.hours) || 0), 0), total = logs.reduce((t, g) => t + (Number(g.payAmount) || 0), 0);
    const paid = logs.filter((g) => g.paid).reduce((t, g) => t + (Number(g.payAmount) || 0), 0);
    [['Shifts', String(logs.length)], ['Hours', hours.toFixed(2)], ['Paid so far', fmtMoney(paid)], ['Still to pay', fmtMoney(total - paid)]].forEach(([k, v], i) => {
      doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.setTextColor(...MUTED); doc.text(k, W - M - 58, 46 + i * 6);
      doc.setFont('helvetica', 'bold'); doc.setTextColor(...INK); doc.text(v, W - M, 46 + i * 6, { align: 'right' });
    });
    const t = (iso) => (iso ? new Date(iso).toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' }) : '');
    doc.autoTable({
      startY: 74, margin: { left: M, right: M },
      head: [['Date', 'Company', 'Work', 'Start', 'Finish', 'Hours', 'Rate', 'Pay', 'Status']],
      body: logs.map((g) => [pdfDate(g.date), g.companyName || '', [LABOUR_TYPE_LABEL[g.workType] || g.workType || '', g.category && g.category !== 'Standard' ? g.category : ''].filter(Boolean).join(', '), t(g.clockInAt), t(g.clockOutAt), (Number(g.hours) || 0).toFixed(2), fmtMoney(g.payRate), fmtMoney(g.payAmount), g.paid ? 'Paid' : 'To be paid']),
      foot: [['Total', '', '', '', '', hours.toFixed(2), '', fmtMoney(total), '']],
      theme: 'plain',
      styles: { font: 'helvetica', fontSize: 8.5, textColor: INK, cellPadding: { top: 2.2, bottom: 2.2, left: 2, right: 2 }, lineColor: LINE, lineWidth: { bottom: 0.2 } },
      headStyles: { fillColor: TINT, textColor: MUTED, fontStyle: 'bold' }, footStyles: { fillColor: TINT, textColor: INK, fontStyle: 'bold' },
      columnStyles: { 5: { halign: 'right' }, 6: { halign: 'right' }, 7: { halign: 'right', fontStyle: 'bold' } },
      didParseCell: (data) => { if (data.section !== 'body' && data.column.index >= 5 && data.column.index <= 7) data.cell.styles.halign = 'right'; },
    });
    doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(...MUTED);
    doc.setDrawColor(...LINE); doc.setLineWidth(0.3); doc.line(M, H - 16, W - M, H - 16);
    doc.text(`Made ${pdfDate(todayStr())}. Questions about this pay slip? Contact ${s.businessName || 'the office'}${s.invoicePhone ? ' on ' + s.invoicePhone : ''}.`, M, H - 10);
    return logs.length;
  }

  function invoiceViewModal(invId) {
    const inv = state.invoices.find((i) => i.id === invId);
    if (!inv) return;
    const payTotal = (inv.lineItems || []).reduce((t, li) => t + (Number(li.payAmount) || 0), 0);
    const totals = invoiceTotals(inv);
    const d = invoiceDates(inv);
    const head = invoiceLineHead(inv);
    const rowsHtml = (inv.lineItems || []).map((li) => `<tr>${invoiceLineCells(inv, li).map((v, i) => `<td class="${i >= 3 ? 'num' : ''}">${esc(v)}</td>`).join('')}<td class="num">${fmtMoney(li.payAmount)}</td></tr>`).join('');
    const draft = (inv.status || 'Draft') === 'Draft';
    openModal(`
      <div class="modal-head"><h3>${esc(inv.invoiceRef)} for ${esc(inv.companyName)}</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      <dl class="kv">
        <dt>Status</dt><dd>${invoiceStatusPill(inv)}</dd>
        <dt>Period</dt><dd>${pdfDate(inv.periodFrom)} to ${pdfDate(inv.periodTo)}</dd>
        <dt>Issued</dt><dd>${pdfDate(d.issued)}</dd>
        <dt>Due</dt><dd>${pdfDate(d.due)} (${d.terms} days)</dd>
      </dl>
      <div class="table-wrap" style="max-height:320px;overflow-y:auto;">
        <table class="data"><thead><tr>${head.map((h, i) => `<th class="${i >= 3 ? 'num' : ''}">${h}</th>`).join('')}<th class="num">${(inv.type || 'labour') === 'delivery' ? 'Driver pay' : 'Worker pay'}</th></tr></thead><tbody>${rowsHtml}</tbody></table>
      </div>
      <dl class="kv invoice-sum">
        <dt>Pay</dt><dd class="num">${fmtMoney(payTotal)}</dd>
        <dt>Profit</dt><dd class="num">${fmtMoney(totals.subtotal - payTotal)}</dd>
        ${totals.hasGst ? `<dt>Subtotal</dt><dd class="num">${fmtMoney(totals.subtotal)}</dd><dt>GST</dt><dd class="num">${fmtMoney(totals.gst)}</dd>` : ''}
        <dt><strong>Total</strong></dt><dd class="num"><strong>${fmtMoney(totals.total)}</strong></dd>
      </dl>
      <p class="helptext" style="text-align:right;">Pay and profit aren't printed on the PDF.</p>
      <div class="modal-actions">
        ${draft ? `<button class="btn btn-danger" data-action="invoice-delete" data-id="${inv.id}" style="margin-right:auto;">Delete draft</button>` : ''}
        <button class="btn" data-action="modal-close">Close</button>
        <button class="btn btn-primary" data-action="invoice-pdf" data-id="${inv.id}">Download PDF</button>
      </div>
    `, { wide: true });
  }

  Object.assign(ACTIONS, {
    'labour-log-approve': async (el) => {
      const log = state.labourLogs.find((g) => g.id === el.dataset.id);
      if (!log) return;
      await state.db.doc('labourLogs/' + log.id).update({ status: 'Approved', approvedBy: state.session ? state.session.name : '', approvedAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      await loadLabourLogs();
      toast('Approved — ready to invoice.', 'ok');
      renderView();
    },
    'labour-log-reject': (el) => labourLogRejectModal(el.dataset.id),
    'labour-log-edit-times': (el) => labourLogEditTimesModal(el.dataset.id),
    'labour-log-override': (el) => labourLogOverrideModal(el.dataset.id),
    'invoice-generate': (el) => invoiceGenerateModal(el && el.dataset ? el.dataset.company : ''),
    'invoice-tab': (el) => { invoicesUi.tab = el.dataset.tab; renderView(); },
    'invoice-show-overdue': () => { invoicesUi.tab = 'overdue'; setRoute('invoices'); },
    'invoice-add-rate': (el) => companyModal(state.companies.find((c) => c.id === el.dataset.id)),
    'invoice-delete': async (el) => {
      const inv = state.invoices.find((i) => i.id === el.dataset.id);
      if (!inv || (inv.status || 'Draft') !== 'Draft') return;
      const ok = await confirmDialog(`Delete draft ${esc(inv.invoiceRef)}? Its ${(inv.type || 'labour') === 'delivery' ? 'records' : 'hours'} can then go on a new invoice.`, { okLabel: 'Delete draft', danger: true });
      if (!ok) return;
      await releaseInvoiceItems(inv);
      await state.db.doc('invoices/' + inv.id).delete();
      await loadInvoices(); closeModal(); toast('Draft deleted.', 'ok'); renderView();
    },
    'invoice-view': (el) => invoiceViewModal(el.dataset.id),
    'invoice-pdf': async (el) => {
      const label = el.textContent; el.disabled = true; el.textContent = 'Preparing PDF…';
      try { await downloadInvoicePdf(el.dataset.id); }
      finally { if (el.isConnected) { el.disabled = false; el.textContent = label; } }
    },
    'invoice-mark-sent': async (el) => {
      await state.db.doc('invoices/' + el.dataset.id).update({ status: 'Sent', updatedAt: new Date().toISOString() });
      await loadInvoices(); toast('Marked sent.', 'ok'); renderView();
    },
    'invoice-mark-paid': async (el) => {
      await state.db.doc('invoices/' + el.dataset.id).update({ status: 'Paid', paidDate: todayStr(), updatedAt: new Date().toISOString() });
      await loadInvoices(); toast('Marked paid.', 'ok'); renderView();
    },
    'invoice-commit': async (el) => {
      const draft = invoiceDraft;
      if (!draft || !draft.lineItems.length) return;
      if (el) el.disabled = true;
      const company = state.companies.find((c) => c.id === draft.companyId) || {};
      const issued = todayStr();
      const terms = company.termsDays != null && company.termsDays !== '' ? Number(company.termsDays) : Number(state.settings.invoiceTermsDays != null ? state.settings.invoiceTermsDays : 14);
      const due = toDateStr(new Date(Date.parse(issued + 'T00:00:00') + (terms || 0) * 86400000));
      const ref = await claimInvoiceRef(issued);
      const invRef = await state.db.collection('invoices').add({
        invoiceRef: ref, type: draft.type, companyId: draft.companyId, companyName: draft.companyName,
        periodFrom: draft.from, periodTo: draft.to, lineItems: draft.lineItems, layout: draft.layout || 'daily',
        subtotal: draft.total, total: draft.total, payTotal: draft.payTotal || 0, status: 'Draft',
        issuedDate: issued, dueDate: due, termsDays: terms,
        createdBy: state.session ? state.session.name : '',
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      });
      if (draft.type === 'delivery') {
        await markRecordsInvoiced(draft.lineItems, invRef.id);
      } else {
        for (const li of draft.lineItems) await state.db.doc('labourLogs/' + li.logId).update({ invoiceId: invRef.id, updatedAt: new Date().toISOString() });
        await loadLabourLogs();
      }
      await loadInvoices();
      invoiceDraft = null;
      closeModal();
      toast(`Invoice ${ref} created as a draft.`, 'ok');
      invoicesUi.tab = 'unpaid';
      setRoute('invoices');
    },
  });
  // Delivery records live inside each day's sheet, so update one day at a time.
  async function markRecordsInvoiced(items, invoiceId) {
    const byDate = {};
    for (const li of items) (byDate[li.date] = byDate[li.date] || new Map()).set(li.recordId, li);
    for (const [date, lines] of Object.entries(byDate)) {
      const day = getDay(date);
      if (!day) continue;
      await saveDay(date, day.records.map((r) => (lines.has(r.id) ? Object.assign({}, r, { invoiceId, charge: lines.get(r.id).amount }) : r)));
    }
  }
  async function releaseInvoiceItems(inv) {
    if ((inv.type || 'labour') === 'delivery') {
      const dates = [...new Set((inv.lineItems || []).map((li) => li.date))];
      for (const date of dates) {
        const day = getDay(date);
        if (!day) continue;
        await saveDay(date, day.records.map((r) => (r.invoiceId === inv.id ? Object.assign({}, r, { invoiceId: null }) : r)));
      }
    } else {
      for (const li of inv.lineItems || []) if (li.logId) await state.db.doc('labourLogs/' + li.logId).update({ invoiceId: null, updatedAt: new Date().toISOString() });
      await loadLabourLogs();
    }
  }
  Object.assign(CHANGE_HANDLERS, {
    'invoice-period': (el) => {
      const form = el.closest('form');
      if (!form || !el.checked) return;
      form.elements.from.value = el.dataset.from;
      form.elements.to.value = el.dataset.to;
    },
    'labour-log-filter': (el) => { labourLogsUi.status = el.value; renderView(); },
  });
  Object.assign(SUBMIT_HANDLERS, {
    'labour-clock-in': async (form) => {
      const fd = new FormData(form);
      const labourId = currentLabourId();
      const l = state.labour.find((x) => x.id === labourId);
      if (!l) return;

      const today = todayStr();
      const currentActive = state.labourLogs.find((g) =>
        g.labourId === labourId && g.date === today &&
        g.status === 'InProgress' && g.clockInAt && !g.clockOutAt
      );
      if (currentActive) {
        toast('Please clock out of your current work before starting another.', 'err');
        return;
      }

      const company = state.companies.find((c) => c.id === l.companyId);
      const shiftId = String(fd.get('shiftId') || form.dataset.shiftId || '');
      const shift = shiftId ? state.labourShifts.find((s) =>
        s.id === shiftId && s.labourId === labourId && s.date === today && s.published
      ) : null;
      if (shiftId && !shift) {
        toast('That rostered shift is no longer available. Refresh and try again.', 'err');
        return;
      }
      if (shift && state.labourLogs.some((g) => g.labourId === labourId && g.shiftId === shift.id)) {
        toast('This rostered shift already has a work entry.', 'err');
        return;
      }

      const types = l.labourTypes && l.labourTypes.length ? l.labourTypes : ['warehouse'];
      const requestedType = String(fd.get('workType') || types[0]);
      const workType = shift ? shift.workType : requestedType;
      if (!types.includes(workType)) {
        toast('Select a valid type of work.', 'err');
        return;
      }
      const category = shift ? (shift.category || 'Standard') : 'Standard';
      const site = await checkLabourSite(company, 'clock in');
      if (!site.ok) { toast(site.message, 'err'); return; }
      const nowIso = new Date().toISOString();
      const data = {
        clockInLocation: site.location,
        labourId, labourName: l.name, companyId: l.companyId, companyName: company ? company.name : '',
        shiftId: shift ? shift.id : '', date: today, workType, category,
        scheduledStart: shift ? shift.startTime : '', scheduledFinish: shift ? shift.endTime : '',
        clockInAt: nowIso, clockOutAt: '', hours: 0,
        rate: 0, amount: 0, payRate: 0, payAmount: 0,
        tierLines: null, overridden: false,
        notes: '', status: 'InProgress', rejectionReason: '', invoiceId: null,
        submittedAt: '', createdAt: nowIso, updatedAt: nowIso,
        approvedBy: null, approvedAt: null,
      };
      await state.db.collection('labourLogs').add(data);
      await loadLabourLogs();
      toast('Clocked in — this work is a separate entry.', 'ok');
      renderView();
    },
    'labour-clock-out': async (form) => {
      const fd = new FormData(form);
      const id = form.dataset.id;
      const log = state.labourLogs.find((g) => g.id === id);
      if (!log) return;
      const company = state.companies.find((c) => c.id === log.companyId);
      const site = await checkLabourSite(company, 'clock out');
      if (!site.ok) { toast(site.message, 'err'); return; }
      const clockOutAt = new Date().toISOString();
      const ms = new Date(clockOutAt).getTime() - new Date(log.clockInAt).getTime();
      const hours = Math.max(0, Math.round((ms / 3600000) * 100) / 100);
      const labourPerson = state.labour.find((x) => x.id === log.labourId);
      const clockInLocal = new Date(log.clockInAt);
      const startTimeForCalc = log.scheduledStart || (String(clockInLocal.getHours()).padStart(2, '0') + ':' + String(clockInLocal.getMinutes()).padStart(2, '0'));
      const cost = summarizeShiftCost(company, labourPerson, log.category || 'Standard', log.date, startTimeForCalc, hours);
      const rate = hours > 0 ? Math.round((cost.billAmount / hours) * 100) / 100 : 0;
      const payRate = hours > 0 ? Math.round((cost.payAmount / hours) * 100) / 100 : 0;
      await state.db.doc('labourLogs/' + id).update({
        clockOutAt, hours, amount: cost.billAmount, payAmount: cost.payAmount, rate, payRate,
        tierLines: cost.lines, usedRateCard: cost.usedRateCard,
        clockOutLocation: site.location,
        notes: fd.get('notes') || '', status: 'Pending',
        submittedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      });
      await loadLabourLogs();
      toast('Clocked out — submitted for approval.', 'ok');
      renderView();
    },
    'labour-log-reject-save': async (form) => {
      const fd = new FormData(form);
      const id = form.dataset.id;
      await state.db.doc('labourLogs/' + id).update({ status: 'Rejected', rejectionReason: fd.get('reason'), updatedAt: new Date().toISOString() });
      await loadLabourLogs();
      closeModal(); toast('Log rejected.', 'ok'); renderView();
    },
    'labour-log-edit-times-save': async (form) => {
      if (!isAdmin()) { toast('Only Admin can edit Labour clock times.', 'err'); return; }
      const fd = new FormData(form);
      const id = form.dataset.id;
      const log = state.labourLogs.find((g) => g.id === id);
      if (!log) return;
      if (log.invoiceId) { toast('This log is invoiced; its clock times are locked.', 'err'); return; }
      const clockIn = new Date(String(fd.get('clockInAt') || ''));
      const clockOut = new Date(String(fd.get('clockOutAt') || ''));
      const reason = String(fd.get('reason') || '').trim();
      if (!Number.isFinite(clockIn.getTime()) || !Number.isFinite(clockOut.getTime()) || clockOut <= clockIn) {
        toast('Clock-out must be later than clock-in.', 'err'); return;
      }
      if (!reason) { toast('A reason is required.', 'err'); return; }
      const company = state.companies.find((c) => c.id === log.companyId);
      const labourPerson = state.labour.find((l) => l.id === log.labourId);
      if (!company || !labourPerson) { toast('Linked company or labour profile not found. No changes saved.', 'err'); return; }
      const hours = Math.round(((clockOut.getTime() - clockIn.getTime()) / 3600000) * 100) / 100;
      const pad = (n) => String(n).padStart(2, '0');
      const localStart = pad(clockIn.getHours()) + ':' + pad(clockIn.getMinutes());
      const startForRates = log.scheduledStart || localStart;
      const cost = summarizeShiftCost(company, labourPerson, log.category || 'Standard', log.date, startForRates, hours);
      const amount = cost.billAmount, payAmount = cost.payAmount;
      const rate = hours > 0 ? Math.round(amount / hours * 100) / 100 : 0;
      const payRate = hours > 0 ? Math.round(payAmount / hours * 100) / 100 : 0;
      const patch = {
        clockInAt: clockIn.toISOString(), clockOutAt: clockOut.toISOString(),
        hours, amount, payAmount, rate, payRate,
        tierLines: cost.lines, usedRateCard: cost.usedRateCard,
        timeEdited: true, timeEditedBy: state.session ? state.session.name : 'Admin',
        timeEditedAt: new Date().toISOString(), updatedAt: new Date().toISOString()
      };
      await state.db.doc('labourLogs/' + id).update(patch);
      const changes = [
        ['clockInAt', log.clockInAt || '', patch.clockInAt],
        ['clockOutAt', log.clockOutAt || '', patch.clockOutAt],
        ['hours', Number(log.hours) || 0, hours],
        ['amount (bill)', Number(log.amount) || 0, amount],
        ['payAmount (pay)', Number(log.payAmount) || 0, payAmount]
      ];
      for (const [field, oldValue, newValue] of changes) {
        if (String(oldValue) !== String(newValue)) await writeAuditEntry('labourLog', id, field, oldValue, newValue, reason);
      }
      await loadLabourLogs(); await loadAuditLog();
      closeModal(); toast('Clock times updated; hours and pay recalculated.', 'ok'); renderView();
    },
    'labour-log-override-save': async (form) => {
      const fd = new FormData(form);
      const id = form.dataset.id;
      const log = state.labourLogs.find((g) => g.id === id);
      if (!log) return;
      const newAmount = Number(fd.get('amount')) || 0;
      const newPayAmount = Number(fd.get('payAmount')) || 0;
      const reason = fd.get('reason');
      if (!reason || !reason.trim()) { toast('A reason is required to override a rate.', 'err'); return; }
      if (newAmount !== (Number(log.amount) || 0)) await writeAuditEntry('labourLog', id, 'amount (bill)', Number(log.amount) || 0, newAmount, reason);
      if (newPayAmount !== (Number(log.payAmount) || 0)) await writeAuditEntry('labourLog', id, 'payAmount (pay)', Number(log.payAmount) || 0, newPayAmount, reason);
      await state.db.doc('labourLogs/' + id).update({ amount: newAmount, payAmount: newPayAmount, overridden: true, updatedAt: new Date().toISOString() });
      await loadLabourLogs(); await loadAuditLog();
      closeModal(); toast('Override saved and recorded in the audit log.', 'ok'); renderView();
    },
    'invoice-preview': async (form) => {
      const fd = new FormData(form);
      invoicePreviewModal(fd.get('companyId'), fd.get('from'), fd.get('to'), fd.get('layout') === 'lines' ? 'lines' : 'daily');
    },
  });

  // Driver Daily Work Completion (separate driver login)
  //
  // A driver signs in on their own phone with their own mobile number + PIN
  // (granted from the Drivers page, same login pattern as every other
  // account) and submits
  // one end-of-day report: which company they worked for, how many
  // deliveries they completed, how many failed, an optional proof-of-work
  // screenshot, and optional notes. This is deliberately NOT the same as
  // Daily Entry (that stays the admin/manager-operated quick-entry grid) -
  // a driver's own submission sits in its own Pending/Approved/Rejected
  // queue and only becomes a real payment record (via the existing
  // commitEntryRows pipeline, so it gets the same duplicate check, payment
  // ref and Excel export as every other driver payment) once a manager
  // approves it.
  // Downscales + JPEG-compresses an uploaded image client-side before it
  // goes into the db capability's JSON document store - there's no file/blob
  // storage on this platform, so the screenshot is kept as a data: URL, and
  // shrinking it first keeps documents (and the db) from bloating.
  function readAndCompressImage(file, maxWidth) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Could not read file'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('Could not read image'));
        img.onload = () => {
          const scale = Math.min(1, (maxWidth || 900) / (img.width || maxWidth || 900));
          const w = Math.max(1, Math.round((img.width || maxWidth || 900) * scale));
          const h = Math.max(1, Math.round((img.height || maxWidth || 900) * scale));
          const canvas = document.createElement('canvas');
          canvas.width = w; canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', 0.72));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }
  function driverSubmissionsBanner() {
    const pending = state.driverSubmissions.filter((s) => s.status === 'Pending').length;
    const missing = missingSubmissionsToday().length;
    if (!pending && !missing) return '';
    const rows = [];
    if (pending) rows.push(`<li><span><strong class="tnum">${pending}</strong> driver submission${pending === 1 ? '' : 's'} to review</span><button class="btn btn-sm" data-action="nav" data-route="driver-submissions">Review</button></li>`);
    if (missing) rows.push(`<li><span><strong class="tnum">${missing}</strong> assigned driver${missing === 1 ? '' : 's'} ${missing === 1 ? "hasn't" : "haven't"} started</span><button class="btn btn-sm" data-action="nav" data-route="driver-submissions">Check</button></li>`);
    return rows.join('');
  }
  function submissionStatusPill(status) {
    if (status === 'Approved') return '<span class="pill pill-paid">Approved</span>';
    if (status === 'Rejected') return '<span class="pill pill-cancelled">Rejected</span>';
    if (status === 'InProgress') return '<span class="pill pill-other">In progress</span>';
    return '<span class="pill pill-pending">Pending</span>';
  }
  // Assigned-for-today drivers who haven't even started work yet - flagged on
  // the Dashboard and the Driver Submissions page so a no-show is caught the
  // same day rather than discovered at end-of-week reconciliation.
  function missingSubmissionsToday() {
    const today = todayStr();
    return state.driverAssignments.filter((a) => a.date === today)
      .filter((a) => !state.driverSubmissions.find((s) => s.driverId === a.driverId && s.date === today));
  }
  // Renders the shared Finish Work form - used both when a driver is
  // actively working (status 'InProgress') and when a rejected submission
  // needs correcting (isCorrection true reuses the exact same fields so the
  // driver never has to re-enter anything that wasn't flagged).
  function finishWorkFormHtml(existing, isCorrection) {
    // Pre-fill delivered/failed from today's planned route when the driver
    // hasn't entered numbers yet.
    const plannedRoute = !isCorrection && !Number(existing.delivered) && !Number(existing.failed)
      ? todaysRoute(existing.driverId) || (state.routes || []).find((r) => r.driverId === existing.driverId && r.date === todayStr()) : null;
    let routePrefilled = false;
    if (plannedRoute) {
      const rc = routeCounts(plannedRoute);
      if (rc.done) { existing = Object.assign({}, existing, { delivered: rc.delivered, failed: rc.failed }); routePrefilled = true; }
    }
    const s = state.settings;
    const failed0 = Number(existing.failed) || 0;
    const linkedDriver = state.drivers.find((d) => d.id === existing.driverId);
    const defaultVehicle = existing.vehicle || (linkedDriver && ['Car', 'Van'].includes(linkedDriver.vehicleType) ? linkedDriver.vehicleType : 'Car');
    const failureOptions = (s.failureReasons || []).map((r) => `<option value="${esc(r)}" ${existing.failureReason === r ? 'selected' : ''}>${esc(r)}</option>`).join('');
    return `
      <div class="card">
        <form data-onsubmit="driver-finish-work" data-id="${existing.id}">
          <div class="field" style="margin-bottom:14px;">
            <label class="field-label" style="font-size:0.95rem;">Vehicle used today</label>
            <select name="vehicle" required>
              <option value="Car" ${defaultVehicle === 'Car' ? 'selected' : ''}>Car</option>
              <option value="Van" ${defaultVehicle === 'Van' ? 'selected' : ''}>Van</option>
            </select>
          </div>
          ${routePrefilled ? '<p class="helptext" style="margin:0 0 8px;">Filled in from your Route page — change them if they\'re not right.</p>' : ''}
          <div class="field-row">
            <div class="field"><label class="field-label" style="font-size:0.95rem;">Deliveries completed</label><input type="number" min="0" name="delivered" required value="${existing.delivered != null ? existing.delivered : ''}" style="font-size:1.6rem;padding:14px;text-align:center;" data-onchange="driver-finish-recalc"></div>
            <div class="field"><label class="field-label" style="font-size:0.95rem;">Deliveries failed</label><input type="number" min="0" name="failed" value="${existing.failed != null ? existing.failed : 0}" style="font-size:1.6rem;padding:14px;text-align:center;" data-onchange="driver-finish-recalc"></div>
          </div>
          <div class="field" id="failureReasonField" style="margin-bottom:16px;${failed0 > 0 ? '' : 'display:none;'}">
            <label class="field-label">Main reason for failed deliveries</label>
            <select name="failureReason">${failureOptions}</select>
          </div>
          <div class="field" style="margin-bottom:16px;">
            <label class="field-label">Screenshot${s.screenshotRequired ? ' (required proof of deliveries)' : ' (optional proof of deliveries)'}</label>
            <input type="file" accept="image/*" name="screenshot" data-onchange="driver-screenshot-preview" ${s.screenshotRequired && !existing.screenshotDataUrl ? 'required' : ''}>
            <img id="screenshotPreview" src="${existing.screenshotDataUrl || ''}" style="${existing.screenshotDataUrl ? '' : 'display:none;'}max-width:160px;margin-top:8px;border-radius:8px;border:1px solid var(--line);">
          </div>
          <div class="field"><label class="field-label">Notes (optional)</label><textarea name="notes" rows="2" placeholder="Anything the manager should know">${esc(existing.notes || '')}</textarea></div>
          <button class="btn btn-primary" type="submit" style="width:100%;font-size:1.1rem;padding:16px;margin-top:10px;">${isCorrection ? 'RESUBMIT' : 'FINISH WORK'}</button>
        </form>
      </div>
    `;
  }
  // Start Work / Finish Work state machine - five states keyed off today's
  // driverSubmissions doc for this driver:
  //   1. no doc                -> Start Work screen (uses today's assignment if any, else a manual company pick)
  //   2. status 'InProgress'   -> Finish Work form (delivered/failed/screenshot/failure reason/notes)
  //   3. status 'Pending'      -> read-only "waiting for review" summary
  //   4. status 'Rejected'     -> correction banner + the same Finish Work form, resubmit writes an audit trail
  //   5. status 'Approved'     -> read-only approved summary
  function viewDriverSubmit() {
    const driverId = currentDriverId();
    const driver = state.drivers.find((d) => d.id === driverId);
    const today = todayStr();
    const assignments = state.driverAssignments
      .filter((a) => a.driverId === driverId && a.date === today)
      .sort((a, b) => (a.blockName || a.companyName || '').localeCompare(b.blockName || b.companyName || ''));
    const todaySubs = state.driverSubmissions
      .filter((s) => s.driverId === driverId && s.date === today)
      .sort((a, b) => (b.startTime || b.createdAt || '').localeCompare(a.startTime || a.createdAt || ''));
    const active = todaySubs.find((s) => s.status === 'InProgress') || null;
    const rejected = todaySubs.filter((s) => s.status === 'Rejected');
    const header = `<div class="view-header"><div><h1>Hi, ${esc(driver ? driver.name : '')}</h1><div class="sub">${fmtDateHuman(today)}</div></div></div>`;

    const todayHistory = todaySubs.length ? `
      <div class="card" style="margin-top:16px;">
        <h3 style="margin:0 0 12px;">Today's work entries (${todaySubs.length})</h3>
        <div class="table-wrap"><table class="data">
          <thead><tr><th>Started</th><th>Company / Block</th><th>Vehicle</th><th>Delivered</th><th>Failed</th><th>Status</th></tr></thead>
          <tbody>${todaySubs.map((s) => `<tr>
            <td style="white-space:nowrap;">${s.startTime ? fmtTimeHuman(s.startTime) : '—'}</td>
            <td>${esc(s.companyName || '—')}${s.blockName ? ' · ' + esc(s.blockName) : ''}</td>
            <td>${esc(s.vehicle || '—')}</td>
            <td class="tnum">${Number(s.delivered || 0)}</td>
            <td class="tnum">${Number(s.failed || 0)}</td>
            <td>${submissionStatusPill(s.status)}${s.submissionRef ? `<div class="helptext">${esc(s.submissionRef)}</div>` : ''}</td>
          </tr>`).join('')}</tbody>
        </table></div>
      </div>
    ` : '';

    if (active) {
      return `
        ${header}
        <p class="helptext" style="margin-bottom:12px;">Current work started at ${fmtTimeHuman(active.startTime)}${active.companyName ? ' — ' + esc(active.companyName) : ''}${active.blockName ? ' · ' + esc(active.blockName) : ''}. Finish this entry before starting another.</p>
        ${finishWorkFormHtml(active, false)}
        ${todayHistory}
      `;
    }

    const correctionForms = rejected.map((s) => `
      <div class="card" style="border-left:4px solid #dc2626;margin-bottom:12px;">
        <strong>Correction needed — ${esc(s.companyName || 'Work entry')}</strong>
        <p class="helptext" style="margin:6px 0 12px;">${esc(s.rejectionReason || 'Please review and resubmit this entry.')}</p>
        ${finishWorkFormHtml(s, true)}
      </div>
    `).join('');

    const assignmentPicker = assignments.length
      ? `<div class="field" style="margin-bottom:16px;"><label class="field-label">Today's assigned work</label><select name="assignmentId" required><option value="">Choose an assignment</option>${assignments.map((a) => `<option value="${a.id}">${esc(a.companyName || 'Company')}${a.blockName ? ' — ' + esc(a.blockName) : ''}</option>`).join('')}</select></div>`
      : `<div class="field" style="margin-bottom:16px;"><label class="field-label">Company</label><select name="companyName" required>${companyOptions('')}</select></div>`;

    return `
      ${header}
      ${correctionForms}
      <div class="card">
        <h3 style="margin:0 0 8px;">${todaySubs.length ? 'Start another work entry' : 'Start work'}</h3>
        <p class="helptext" style="margin:0 0 16px;">You can submit multiple separate work entries in one day. Finish the current entry before starting the next one. Each company or block is recorded separately for review and payment.</p>
        <form data-onsubmit="driver-start-work">
          ${assignmentPicker}
          <button class="btn btn-primary" type="submit" style="width:100%;font-size:1.1rem;padding:16px;">${todaySubs.length ? 'START ANOTHER WORK' : 'START WORK'}</button>
        </form>
      </div>
      ${todayHistory}
    `;
  }
  function viewDriverMyHistory() {
    const driverId = currentDriverId();
    const rows = state.driverSubmissions.filter((s) => s.driverId === driverId).sort((a, b) => b.date.localeCompare(a.date));
    const body = rows.length ? rows.map((s) => {
      const attempted = submissionAttempted(s);
      return `<tr>
      <td>${s.date}</td><td>${esc(s.companyName)}${s.blockName ? ' · ' + esc(s.blockName) : ''}</td><td>${esc(s.vehicle || '—')}</td><td class="tnum">${s.delivered}</td><td class="tnum">${s.failed}</td>
      <td class="tnum">${s.status === 'InProgress' ? '—' : successRatePct(s.delivered, attempted) + '%'}</td>
      <td>${s.screenshotDataUrl ? `<img src="${s.screenshotDataUrl}" data-action="view-screenshot" data-id="${s.id}" style="width:32px;height:32px;object-fit:cover;border-radius:6px;cursor:pointer;border:1px solid var(--line);">` : '—'}</td>
      <td>${submissionStatusPill(s.status)}</td>
    </tr>`;
    }).join('') : `<tr><td colspan="8"><div class="empty-state">No submissions yet.</div></td></tr>`;
    return `
      <div class="view-header"><div><h1>My submissions</h1></div></div>
      <div class="table-wrap"><table class="data"><thead><tr><th>Date</th><th>Company / Block</th><th>Vehicle</th><th>Delivered</th><th>Failed</th><th>Success</th><th>Photo</th><th>Status</th></tr></thead><tbody>${body}</tbody></table></div>
    `;
  }

  const driverSubsUi = { status: 'Pending' };
  function viewDriverSubmissions() {
    let rows = state.driverSubmissions.slice();
    if (driverSubsUi.status) rows = rows.filter((s) => s.status === driverSubsUi.status);
    rows.sort((a, b) => b.date.localeCompare(a.date));
    const cap = capRows(rows);
    rows = cap.shown;
    const missing = missingSubmissionsToday();
    const missingBanner = missing.length ? `<div class="card" style="border-left:4px solid #dc2626;margin-bottom:16px;"><strong>${missing.length} assigned driver${missing.length === 1 ? '' : 's'}</strong> haven't started today's work yet: ${missing.map((a) => esc(a.driverName)).join(', ')}.</div>` : '';
    const body = rows.length ? rows.map((s) => {
      const attempted = submissionAttempted(s);
      return `<tr>
      <td>${s.date}</td><td>${esc(s.driverName)}</td><td>${esc(s.companyName)}${s.blockName ? ' · ' + esc(s.blockName) : ''}</td>
      <td>${esc(s.vehicle || '—')}</td>
      <td class="tnum">${s.delivered}</td><td class="tnum">${s.failed}</td><td class="tnum">${attempted}</td>
      <td class="tnum">${s.status === 'InProgress' ? '—' : successRatePct(s.delivered, attempted) + '%'}</td>
      <td>${esc(s.failureReason || '—')}</td>
      <td>${s.screenshotDataUrl ? `<img src="${s.screenshotDataUrl}" data-action="view-screenshot" data-id="${s.id}" style="width:32px;height:32px;object-fit:cover;border-radius:6px;cursor:pointer;border:1px solid var(--line);">` : '—'}</td>
      <td class="wrap">${esc(s.notes || '')}</td>
      <td>${submissionStatusPill(s.status)}</td>
      <td style="white-space:nowrap;">${s.status === 'Pending'
        ? `<button class="btn btn-sm btn-primary" data-action="driver-sub-approve" data-id="${s.id}">Approve</button> <button class="btn btn-sm btn-danger" data-action="driver-sub-reject" data-id="${s.id}">Request correction</button>`
        : s.status === 'Rejected' ? `<span class="helptext">${esc(s.rejectionReason || '')}</span>` : s.status === 'InProgress' ? `<span class="helptext">Started ${fmtTimeHuman(s.startTime)}</span>` : '—'}</td>
    </tr>`;
    }).join('') : `<tr><td colspan="13"><div class="empty-state">No submissions.</div></td></tr>`;
    const recentAudit = state.auditLog.filter((a) => a.entityType === 'driverSubmission').slice(0, 15);
    const auditHtml = recentAudit.length ? `
      <div class="section-title"><h2>Recent corrections</h2></div>
      <div class="table-wrap"><table class="data"><thead><tr><th>When</th><th>Field</th><th>Old</th><th>New</th><th>Reason</th></tr></thead><tbody>
        ${recentAudit.map((a) => `<tr><td>${new Date(a.changedAt).toLocaleString()}</td><td>${esc(a.field)}</td><td class="tnum">${esc(a.oldValue)}</td><td class="tnum">${esc(a.newValue)}</td><td class="wrap">${esc(a.reason)}</td></tr>`).join('')}
      </tbody></table></div>` : '';
    return `
      <div class="view-header"><div><h1>Driver submissions</h1><div class="sub">Start Work / Finish Work delivery counts drivers submit from their own phones</div></div></div>
      ${missingBanner}
      <div class="toolbar">
        <select data-onchange="driver-sub-filter">
          <option value="Pending" ${driverSubsUi.status === 'Pending' ? 'selected' : ''}>Pending</option>
          <option value="InProgress" ${driverSubsUi.status === 'InProgress' ? 'selected' : ''}>In progress</option>
          <option value="Approved" ${driverSubsUi.status === 'Approved' ? 'selected' : ''}>Approved</option>
          <option value="Rejected" ${driverSubsUi.status === 'Rejected' ? 'selected' : ''}>Rejected</option>
          <option value="" ${driverSubsUi.status === '' ? 'selected' : ''}>All</option>
        </select>
      </div>
      ${capNoticeHtml(cap)}
      <div class="table-wrap"><table class="data"><thead><tr><th>Date</th><th>Driver</th><th>Company / Block</th><th>Vehicle</th><th>Delivered</th><th>Failed</th><th>Attempted</th><th>Success</th><th>Failure reason</th><th>Photo</th><th>Notes</th><th>Status</th><th>Actions</th></tr></thead><tbody>${body}</tbody></table></div>
      <p class="helptext" style="margin-top:12px;">Approving a submission creates the matching driver payment record automatically (Deliveries completed → Parcels), using the same rate/prefix logic as Daily Entry — it will appear on Records, Payments and the Excel export. Requesting a correction sends it back to the driver; their resubmission is recorded in the audit log alongside the original values.</p>
      ${auditHtml}
    `;
  }

  // Blocks and who's on them. One page: today's assignments, and the list of blocks.
  const blocksUi = { tab: 'assign' };
  function viewDeliveryBlocks() {
    const blocks = state.deliveryBlocks.filter((b) => b.active !== false).sort((a, b) => String(a.name).localeCompare(String(b.name), undefined, { numeric: true }));
    const date = assignUi.date;
    const onDay = state.driverAssignments.filter((a) => a.date === date);
    const shift = (n) => toDateStr(new Date(Date.parse(date + 'T00:00:00') + n * 86400000));
    const free = activeDrivers().filter((d) => !onDay.some((a) => a.driverId === d.id));
    const tabs = `<div class="tabs" role="tablist">
      <button class="tab ${blocksUi.tab === 'assign' ? 'active' : ''}" data-action="blocks-tab" data-tab="assign">Who's on which block</button>
      <button class="tab ${blocksUi.tab === 'list' ? 'active' : ''}" data-action="blocks-tab" data-tab="list">Blocks <span class="tab-count">${blocks.length}</span></button>
    </div>`;
    if (blocksUi.tab === 'list') {
      const body = blocks.length ? blocks.map((b) => `
        <tr>
          <td class="tnum">${esc(b.blockRef || '')}</td><td>${esc(b.name)}</td><td>${esc(b.companyName || '')}</td><td class="wrap">${esc(b.notes || '')}</td>
          <td class="cell-actions">
            <button class="btn btn-sm" data-action="block-edit" data-id="${b.id}">Edit</button>
            <button class="btn btn-sm btn-danger" data-action="block-deactivate" data-id="${b.id}">Deactivate</button>
          </td>
        </tr>`).join('') : `<tr><td colspan="5"><div class="empty-state">No blocks yet. Add your routes or zones so drivers can be put on them.</div></td></tr>`;
      return `
        <div class="view-header"><div><h1>Blocks</h1><div class="sub">Routes or zones, and the driver on each one every day.</div></div>
        <button class="btn btn-primary" data-action="block-add">Add block</button></div>
        ${tabs}
        <div class="table-wrap"><table class="data"><thead><tr><th>Ref</th><th>Name</th><th>Company</th><th>Notes</th><th></th></tr></thead><tbody>${body}</tbody></table></div>`;
    }
    const rows = blocks.map((b) => {
      const a = onDay.find((x) => x.blockId === b.id);
      return `<tr class="${a ? '' : 'row-open'}">
        <td><div class="cell-title">${esc(b.name)}</div>${b.blockRef ? `<div class="cell-sub">${esc(b.blockRef)}</div>` : ''}</td>
        <td>${esc(b.companyName || '')}</td>
        <td>${a ? esc(a.driverName) : '<span class="muted">Nobody yet</span>'}</td>
        <td class="cell-actions">${a ? `<button class="btn btn-sm btn-danger" data-action="assignment-remove" data-id="${a.id}">Take off</button>` : `<button class="btn btn-sm btn-primary" data-action="assignment-add" data-block="${b.id}">Assign driver</button>`}</td>
      </tr>`;
    }).join('');
    const filled = blocks.filter((b) => onDay.some((a) => a.blockId === b.id)).length;
    return `
      <div class="view-header"><div><h1>Blocks</h1><div class="sub">Routes or zones, and the driver on each one every day.</div></div>
      <button class="btn btn-primary" data-action="assignment-add">Assign a driver</button></div>
      ${tabs}
      <div class="day-pick">
        <button class="btn btn-sm" data-action="assignment-day" data-date="${shift(-1)}" aria-label="Previous day">Previous</button>
        <input type="date" value="${date}" data-onchange="assignment-date" aria-label="Date">
        <button class="btn btn-sm" data-action="assignment-day" data-date="${shift(1)}" aria-label="Next day">Next</button>
        ${date !== todayStr() ? `<button class="link-btn" data-action="assignment-day" data-date="${todayStr()}">Today</button>` : ''}
        <strong class="day-pick-title">${fmtDateHuman(date)}</strong>
      </div>
      <p class="helptext" style="margin:0 0 10px;">${blocks.length ? `${filled} of ${blocks.length} block${blocks.length === 1 ? '' : 's'} covered.` : ''}${free.length && blocks.length ? ` Not on a block yet: ${free.slice(0, 8).map((d) => esc(d.name)).join(', ')}${free.length > 8 ? ` and ${free.length - 8} more` : ''}.` : ''}</p>
      <div class="table-wrap"><table class="data"><thead><tr><th>Block</th><th>Company</th><th>Driver</th><th></th></tr></thead>
      <tbody>${rows || `<tr><td colspan="4"><div class="empty-state">No blocks yet. Add them on the Blocks tab.</div></td></tr>`}</tbody></table></div>
    `;
  }
  function deliveryBlockModal(block) {
    const isEdit = !!block;
    openModal(`
      <div class="modal-head"><h3>${isEdit ? 'Edit block' : 'Add delivery block'}</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      <form data-onsubmit="block-save" data-id="${isEdit ? block.id : ''}">
        <div class="field" style="margin-bottom:12px;"><label class="field-label">Name</label><input type="text" name="name" value="${isEdit ? esc(block.name) : ''}" required placeholder="e.g. Route 12 / Zone A"></div>
        <div class="field" style="margin-bottom:12px;"><label class="field-label">Company</label><select name="companyName">${companyOptions(isEdit ? block.companyName : '')}</select></div>
        <div class="field"><label class="field-label">Notes (optional)</label><textarea name="notes" rows="2">${isEdit ? esc(block.notes || '') : ''}</textarea></div>
        <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px;">
          <button type="button" class="btn" data-action="modal-close">Cancel</button>
          <button type="submit" class="btn btn-primary">${isEdit ? 'Save changes' : 'Add block'}</button>
        </div>
      </form>
    `);
  }

  const assignUi = { date: todayStr() };
  function driverAssignmentModal(blockId) {
    const blocks = state.deliveryBlocks.filter((b) => b.active !== false);
    const busy = new Set(state.driverAssignments.filter((a) => a.date === assignUi.date).map((a) => a.driverId));
    const drivers = activeDrivers().slice().sort((a, b) => Number(busy.has(a.id)) - Number(busy.has(b.id)));
    const driverOpts = drivers.map((d) => `<option value="${d.id}">${esc(d.name)}${busy.has(d.id) ? ' (already on a block)' : ''}</option>`).join('');
    const blockOpts = blocks.map((b) => `<option value="${b.id}" ${b.id === blockId ? 'selected' : ''}>${esc(b.name)}${b.companyName ? ', ' + esc(b.companyName) : ''}</option>`).join('');
    openModal(`
      <div class="modal-head"><h3>Add assignment</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      <form data-onsubmit="assignment-save">
        <div class="field" style="margin-bottom:12px;"><label class="field-label">Date</label><input type="date" name="date" value="${assignUi.date}" required></div>
        <div class="field" style="margin-bottom:12px;"><label class="field-label">Driver</label>${activeDrivers().length ? `<select name="driverId" required>${driverOpts}</select>` : '<p class="helptext" style="margin:0;">No drivers set up yet.</p>'}</div>
        <div class="field"><label class="field-label">Block / route</label>${blocks.length ? `<select name="blockId" required>${blockOpts}</select>` : '<p class="helptext" style="margin:0;">No blocks yet. Add one on the Blocks tab first.</p>'}</div>
        <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px;">
          <button type="button" class="btn" data-action="modal-close">Cancel</button>
          <button type="submit" class="btn btn-primary" ${blocks.length && activeDrivers().length ? '' : 'disabled'}>Assign</button>
        </div>
      </form>
    `);
  }

  function driverGrantLoginModal(driverId) {
    const driver = state.drivers.find((d) => d.id === driverId);
    if (!driver) return;
    openModal(`
      <div class="modal-head"><h3>App login for ${esc(driver.name)}</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      <p class="helptext" style="margin-bottom:12px;">Lets this driver sign in on their own phone (with their mobile number + PIN) to submit their daily delivery count — not secure authentication.</p>
      <form data-onsubmit="driver-grant-login-save" data-driver="${driverId}">
        <div class="field" style="margin-bottom:12px;"><label class="field-label">Mobile number</label><input type="tel" inputmode="numeric" name="mobile" required></div>
        <div class="field"><label class="field-label">4-digit PIN</label><input type="password" name="pin" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" required></div>
        <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px;">
          <button type="button" class="btn" data-action="modal-close">Cancel</button>
          <button type="submit" class="btn btn-primary">Grant login</button>
        </div>
      </form>
    `);
  }
  function driverSubRejectModal(subId) {
    openModal(`
      <div class="modal-head"><h3>Reject submission</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
      <form data-onsubmit="driver-sub-reject-save" data-id="${subId}">
        <div class="field"><label class="field-label">Reason (shown to the driver)</label><textarea name="reason" rows="2" required></textarea></div>
        <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px;">
          <button type="button" class="btn" data-action="modal-close">Cancel</button>
          <button type="submit" class="btn btn-danger">Reject</button>
        </div>
      </form>
    `);
  }

  Object.assign(ACTIONS, {
    'driver-grant-login': (el) => driverGrantLoginModal(el.dataset.id),
    'view-screenshot': (el) => {
      const sub = state.driverSubmissions.find((s) => s.id === el.dataset.id);
      if (!sub || !sub.screenshotDataUrl) return;
      openModal(`
        <div class="modal-head"><h3>${esc(sub.driverName)}, ${esc(sub.date)}</h3><button data-action="modal-close" aria-label="Close">✕</button></div>
        <img src="${sub.screenshotDataUrl}" style="width:100%;border-radius:8px;display:block;">
      `, { wide: true });
    },
    'driver-sub-reject': (el) => driverSubRejectModal(el.dataset.id),
    'driver-sub-approve': async (el) => {
      const sub = state.driverSubmissions.find((s) => s.id === el.dataset.id);
      if (!sub) return;
      const driver = state.drivers.find((d) => d.id === sub.driverId) || driverByNameLoose(sub.driverName);
      const vehicle = sub.vehicle || (driver && driver.vehicleType) || 'Car';
      const summaryNotes = `Delivered ${sub.delivered}, Failed ${sub.failed}.${sub.notes ? ' ' + sub.notes : ''}`;
      const n = await commitEntryRows(sub.date, [{ id: genId(), driverName: sub.driverName, vehicle, companyName: sub.companyName, parcels: sub.delivered, bonus: 0, adjustment: 0, notes: summaryNotes }]);
      if (n < 0) return; // cancelled (e.g. the duplicate-record warning was declined)
      await state.db.doc('driverSubmissions/' + sub.id).update({ status: 'Approved', approvedBy: state.session ? state.session.name : '', approvedAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      await loadDriverSubmissions();
      toast('Approved — payment record created.', 'ok');
      renderView();
    },

    // Delivery Blocks
    'block-add': () => deliveryBlockModal(null),
    'block-edit': (el) => deliveryBlockModal(state.deliveryBlocks.find((b) => b.id === el.dataset.id)),
    'block-deactivate': async (el) => {
      const ok = await confirmDialog('Deactivate this block? It stops appearing as an assignment option.', { okLabel: 'Deactivate', danger: true });
      if (!ok) return;
      await state.db.doc('deliveryBlocks/' + el.dataset.id).update({ active: false });
      await loadDeliveryBlocks(); toast('Block deactivated.', 'ok'); renderView();
    },

    // Driver Assignments
    'assignment-add': (el) => driverAssignmentModal(el && el.dataset ? el.dataset.block : ''),
    'assignment-day': (el) => { assignUi.date = el.dataset.date; renderView(); },
    'blocks-tab': (el) => { blocksUi.tab = el.dataset.tab; renderView(); },
    'assignment-remove': async (el) => {
      const ok = await confirmDialog('Remove this assignment?', { okLabel: 'Remove', danger: true });
      if (!ok) return;
      await state.db.doc('driverAssignments/' + el.dataset.id).delete();
      await loadDriverAssignments(); toast('Assignment removed.', 'ok'); renderView();
    },

    // Driver Performance
  });
  Object.assign(CHANGE_HANDLERS, {
    'driver-sub-filter': (el) => { driverSubsUi.status = el.value; renderView(); },
    'driver-screenshot-preview': async (el) => {
      const file = el.files && el.files[0];
      if (!file) return;
      try {
        const dataUrl = await readAndCompressImage(file, 900);
        el.dataset.compressed = dataUrl;
        const img = document.getElementById('screenshotPreview');
        if (img) { img.src = dataUrl; img.style.display = ''; }
      } catch (e) {
        toast('Could not read that image.', 'err');
      }
    },
    'driver-finish-recalc': (el) => {
      const form = el.closest('form');
      if (!form) return;
      const failedInput = form.querySelector('[name="failed"]');
      const failed = failedInput ? Number(failedInput.value) || 0 : 0;
      const field = document.getElementById('failureReasonField');
      if (field) field.style.display = failed > 0 ? '' : 'none';
    },
    'assignment-date': (el) => { assignUi.date = el.value; renderView(); },
  });
  Object.assign(SUBMIT_HANDLERS, {
    'driver-start-work': async (form) => {
      const driverId = currentDriverId();
      const driver = state.drivers.find((d) => d.id === driverId);
      const today = todayStr();
      const currentActive = state.driverSubmissions.find((s) =>
        s.driverId === driverId && s.date === today && s.status === 'InProgress'
      );
      if (currentActive) {
        toast('Please finish your current work before starting another.', 'err');
        return;
      }

      const fd = new FormData(form);
      const assignmentId = String(fd.get('assignmentId') || form.dataset.assignment || '');
      const assignment = assignmentId ? state.driverAssignments.find((a) =>
        a.id === assignmentId && a.driverId === driverId && a.date === today
      ) : null;
      if (assignmentId && !assignment) {
        toast('That assignment is not valid for your account or today. Refresh and try again.', 'err');
        return;
      }

      let companyName = '', blockId = '', blockName = '';
      if (assignment) {
        companyName = assignment.companyName || '';
        blockId = assignment.blockId || '';
        blockName = assignment.blockName || '';
      } else {
        companyName = String(fd.get('companyName') || '');
      }
      if (!companyName) {
        toast('Select a company or assigned work before starting.', 'err');
        return;
      }

      const nowIso = new Date().toISOString();
      await state.db.collection('driverSubmissions').add({
        driverId, driverName: driver ? driver.name : '', date: today,
        assignmentId, blockId, blockName, companyName,
        startTime: nowIso, finishTime: null,
        delivered: 0, failed: 0, attempted: 0, failureReason: '', screenshotDataUrl: '', notes: '',
        vehicle: '', status: 'InProgress', rejectionReason: '', submissionRef: '',
        submittedAt: null, createdAt: nowIso, updatedAt: nowIso,
        approvedBy: null, approvedAt: null,
      });
      await loadDriverSubmissions();
      toast('Work started — you can start another entry after finishing this one.', 'ok');
      renderView();
    },
    'driver-finish-work': async (form) => {
      const fd = new FormData(form);
      const id = form.dataset.id;
      const existing = state.driverSubmissions.find((s) => s.id === id);
      if (!existing) return;
      const delivered = Number(fd.get('delivered')) || 0;
      const failed = Number(fd.get('failed')) || 0;
      const attempted = delivered + failed; // client-side validation: attempted always equals delivered + failed
      const screenshotInput = form.querySelector('input[name="screenshot"]');
      const newScreenshot = screenshotInput && screenshotInput.dataset.compressed;
      if (state.settings.screenshotRequired && !newScreenshot && !existing.screenshotDataUrl) {
        toast('A screenshot is required before finishing.', 'err'); return;
      }
      const screenshotDataUrl = newScreenshot || existing.screenshotDataUrl || '';
      const failureReason = failed > 0 ? (fd.get('failureReason') || '') : '';
      const vehicle = String(fd.get('vehicle') || existing.vehicle || 'Car');
      if (!['Car', 'Van'].includes(vehicle)) { toast('Select Car or Van.', 'err'); return; }
      const notes = fd.get('notes') || '';
      const wasRejected = existing.status === 'Rejected';
      if (wasRejected) {
        // Preserve the original values in the audit trail before they're overwritten.
        const changed = [
          ['delivered', existing.delivered, delivered],
          ['failed', existing.failed, failed],
          ['vehicle', existing.vehicle || 'Car', vehicle],
          ['notes', existing.notes || '', notes],
        ];
        for (const [field, oldV, newV] of changed) {
          if (String(oldV) !== String(newV)) await writeAuditEntry('driverSubmission', existing.id, field, oldV, newV, 'Driver correction resubmit');
        }
      }
      const ref = existing.submissionRef || await claimSubmissionRef(existing.id, existing.date);
      await state.db.doc('driverSubmissions/' + id).update({
        delivered, failed, attempted, failureReason, screenshotDataUrl, notes, vehicle,
        finishTime: new Date().toISOString(), status: 'Pending', rejectionReason: '',
        submissionRef: ref, submittedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      });
      await loadDriverSubmissions();
      toast(wasRejected ? 'Resubmitted — pending manager review.' : 'Submitted — pending manager review.', 'ok');
      renderView();
    },
    'driver-grant-login-save': async (form) => {
      const fd = new FormData(form);
      const driverId = form.dataset.driver;
      const driver = state.drivers.find((d) => d.id === driverId);
      const mobile = normalizeMobile(fd.get('mobile'));
      if (!mobile) { toast('Enter a mobile number.', 'err'); return; }
      if (mobileTaken(mobile, null)) { toast('That mobile number is already used for another login.', 'err'); return; }
      await state.db.collection('staff').add({ name: driver ? driver.name : 'Driver', mobile, pin: fd.get('pin'), role: 'driver', driverId, active: true, createdAt: new Date().toISOString() });
      await loadStaff(); closeModal(); toast('Portal login granted.', 'ok'); renderView();
    },
    'driver-sub-reject-save': async (form) => {
      const fd = new FormData(form);
      const id = form.dataset.id;
      await state.db.doc('driverSubmissions/' + id).update({ status: 'Rejected', rejectionReason: fd.get('reason'), updatedAt: new Date().toISOString() });
      await loadDriverSubmissions();
      closeModal(); toast('Submission rejected.', 'ok'); renderView();
    },

    // Delivery Blocks
    'block-save': async (form) => {
      const fd = new FormData(form);
      const id = form.dataset.id;
      const companyName = fd.get('companyName') || '';
      const company = companyByName(companyName);
      const data = { name: fd.get('name').trim(), companyName, companyId: company ? company.id : '', notes: fd.get('notes') || '' };
      if (id) {
        await state.db.doc('deliveryBlocks/' + id).update(data);
      } else {
        const ref = await claimBlockRef();
        await state.db.collection('deliveryBlocks').add(Object.assign({ blockRef: ref, active: true, createdAt: new Date().toISOString() }, data));
      }
      await loadDeliveryBlocks(); closeModal(); toast(id ? 'Block updated.' : 'Block added.', 'ok'); renderView();
    },

    // Driver Assignments
    'assignment-save': async (form) => {
      const fd = new FormData(form);
      const date = fd.get('date');
      const driverId = fd.get('driverId');
      const blockId = fd.get('blockId');
      const driver = state.drivers.find((d) => d.id === driverId);
      const block = state.deliveryBlocks.find((b) => b.id === blockId);
      if (!driver || !block) { toast('Select a driver and a block.', 'err'); return; }
      const dup = state.driverAssignments.find((a) => a.date === date && a.driverId === driverId);
      if (dup) { toast('This driver already has an assignment for that date.', 'err'); return; }
      await state.db.collection('driverAssignments').add({
        date, driverId, driverName: driver.name,
        blockId, blockName: block.name, companyId: block.companyId || '', companyName: block.companyName || '',
        createdAt: new Date().toISOString(), createdBy: state.session ? state.session.name : '',
      });
      await loadDriverAssignments(); assignUi.date = date; closeModal(); toast('Assignment added.', 'ok'); renderView();
    },
  });

  // Daily entry upload buttons
  Object.assign(ACTIONS, {
    'entry-excel-template': async () => {
      try {
        await excelLib();
        const wb = await XL.buildEntryTemplate(activeDeliveryCompanies().map((c) => c.name), state.entryDate);
        await downloadBlobInBrowser(await XL.workbookToBlob(wb), 'Daily entry template.xlsx');
      } catch (e) { toast(e.message || 'Could not make the template.', 'err'); }
    },
    'imile-save': async (el) => {
      el.disabled = true; el.textContent = 'Importing…';
      try {
        const n = await imileSave();
        imileUpload = null; closeModal();
        toast(`Imported ${n} driver-day${n === 1 ? '' : 's'} from the iMile bill.`, 'ok');
        renderView();
      } catch (e) { toast(e.message || 'Could not import the iMile bill.', 'err'); el.disabled = false; el.textContent = 'Import'; }
    },
    'entry-upload-save': async (el) => {
      const rows = entryUpload ? entryUpload.rows.filter((r) => r.include) : [];
      if (!rows.length) return;
      el.disabled = true; el.textContent = 'Adding…';
      const byDate = {};
      for (const r of rows) (byDate[r.date] = byDate[r.date] || []).push(r);
      let saved = 0;
      try {
        for (const [date, list] of Object.entries(byDate)) {
          const n = await commitEntryRows(date, list.map((r) => ({ id: r.id, block: r.block, driverName: r.driverName, vehicle: r.vehicle, companyName: r.companyName, parcels: r.parcels, baseRate: r.baseRate, bonus: r.bonus, adjustment: r.adjustment, notes: r.notes })), { skipDuplicateCheck: true });
          if (n > 0) saved += n;
        }
      } catch (e) {
        toast(`Stopped after ${saved} record${saved === 1 ? '' : 's'}: ${e.message || e}`, 'err');
        renderView();
        return;
      }
      entryUpload = null;
      closeModal();
      toast(`Added ${saved} record${saved === 1 ? '' : 's'} from the spreadsheet.`, 'ok');
      renderView();
    },
  });
  Object.assign(CHANGE_HANDLERS, {
    'entry-excel': async (el) => {
      const file = el.files && el.files[0];
      el.value = '';
      if (!file) return;
      try {
        const im = await readImileFile(file).catch(() => null);
        if (im) {
          if (!im.length) { toast('That iMile file has no bill lines.', 'err'); return; }
          const guess = activeDeliveryCompanies().find((c) => /imile/i.test(c.name)) || (activeDeliveryCompanies().length === 1 ? activeDeliveryCompanies()[0] : null);
          imileUpload = { fileName: file.name, rows: im, companyId: guess ? guess.id : '' };
          imileModal();
          return;
        }
        const parsed = await readEntrySheet(file);
        if (!parsed.rows.length) { toast('No rows with a driver name were found in that file.', 'err'); return; }
        entryUpload = { fileName: file.name, rows: prepareUploadRows(parsed) };
        entryUploadModal();
      } catch (e) {
        toast(e && e.message ? e.message : 'That file could not be read.', 'err');
      }
    },
    'imile-company': (el) => { imileUpload.companyId = el.value; imileUpload.plan = null; imilePlan().list.forEach(() => {}); imileModal(); },
    'imile-pick': (el) => {
      const g = imileUpload && imileUpload.plan && imileUpload.plan.list[Number(el.dataset.i)];
      if (!g) return;
      imileUpload.picks = imileUpload.picks || {}; imileUpload.picks[g.key] = el.checked;
      const picked = imileUpload.plan.list.filter((x) => (imileUpload.picks[x.key] != null ? imileUpload.picks[x.key] : x.include)).length;
      const btn = document.querySelector('[data-action="imile-save"]');
      if (btn) { btn.textContent = `Import ${picked} driver-day${picked === 1 ? '' : 's'}`; btn.disabled = !picked || !imileUpload.plan.company; }
      el.closest('tr').classList.toggle('row-muted', !el.checked);
    },
    'entry-upload-pick': (el) => {
      const r = entryUpload && entryUpload.rows[Number(el.dataset.i)];
      if (!r) return;
      r.include = el.checked;
      // Update the button without redrawing, so the list keeps its scroll position.
      const picked = entryUpload.rows.filter((x) => x.include);
      const days = new Set(picked.map((x) => x.date)).size;
      const btn = document.querySelector('[data-action="entry-upload-save"]');
      if (btn) { btn.disabled = !picked.length; btn.textContent = `Add ${picked.length} record${picked.length === 1 ? '' : 's'}${days > 1 ? ` over ${days} days` : ''}`; }
    },
  });

  Object.assign(ACTIONS, {
    'ps-new': async () => {
      if (!psUi.list) await loadPaymentSheets();
      openModal(psShareForm());
      const f = document.querySelector('#modal-root .ps-form');
      if (f) { f.addEventListener('input', () => psUpdatePreview(f)); f.addEventListener('change', () => psUpdatePreview(f)); psUpdatePreview(f); }
    },
    'ps-quick': (el) => {
      const f = el.closest('form'); f.querySelectorAll('[data-action=ps-quick]').forEach((b) => b.setAttribute('aria-pressed', b === el ? 'true' : 'false'));
      if (el.dataset.from) { f.querySelector('[name=from]').value = el.dataset.from; f.querySelector('[name=to]').value = el.dataset.to; } else f.querySelector('[name=from]').focus();
      psUpdatePreview(f);
    },
    'ps-open': (el) => { psUi.open = el.dataset.id; psUi.sheet = null; psUi.tab = 'unpaid'; psUi.picked = new Set(); renderView(); window.scrollTo(0, 0); },
    'ps-back': () => { psUi.open = null; psUi.sheet = null; psUi.list = null; renderView(); },
    'ps-tab': (el) => { psUi.tab = el.dataset.tab; psUi.picked = new Set(); renderView(); },
    'ps-pick': (el) => { const id = el.dataset.id; if (psUi.picked.has(id)) psUi.picked.delete(id); else psUi.picked.add(id); renderView(); },
    'ps-pick-all': () => {
      const sh = psUi.sheet; const lines = sh.lines.filter((l) => psUi.tab === 'all' || (psUi.tab === 'paid' ? l.paid : !l.paid));
      psUi.picked = lines.every((l) => psUi.picked.has(l.id)) ? new Set() : new Set(lines.map((l) => l.id)); renderView();
    },
    'ps-pick-none': () => { psUi.picked = new Set(); renderView(); },
    'ps-mark': async (el) => {
      const ids = String(el.dataset.ids || '').split(',').filter(Boolean); const paid = el.dataset.paid === '1';
      try {
        const r = await psFetch(`/api/payment-sheets/${encodeURIComponent(psUi.open)}/paid`, { lineIds: ids, paid });
        psUi.picked = new Set();
        toast(r.changed ? `${r.changed} line${r.changed === 1 ? '' : 's'} marked ${paid ? 'paid' : 'not paid'}.${paid ? paidEmailNote(r) : ''}` : 'Nothing changed.', 'ok');
        await loadPaymentSheet(psUi.open);
      } catch (e) { toast(e.message, 'err'); }
    },
    'ps-excel': async () => {
      try { await loadPaymentSheet(psUi.open); await psDownloadExcel(psUi.sheet); } catch (e) { toast(e.message || 'Could not make the Excel file.', 'err'); }
    },
    'ps-delete': async () => {
      if (!await confirmDialog('Remove this payment sheet? The payments team won\u2019t see it any more. Records stay exactly as they are.', { okLabel: 'Remove', danger: true })) return;
      try { await psFetch(`/api/payment-sheets/${encodeURIComponent(psUi.open)}/delete`, {}); toast('Payment sheet removed.', 'ok'); psUi.open = null; psUi.sheet = null; psUi.list = null; renderView(); }
      catch (e) { toast(e.message, 'err'); }
    },
  });
  Object.assign(SUBMIT_HANDLERS, {
    'ps-share': async (form) => {
      const fd = new FormData(form);
      const body = { companyId: fd.get('companyId'), from: fd.get('from'), to: fd.get('to'), title: fd.get('title'), note: fd.get('note'), sharedWith: fd.getAll('sharedWith') };
      if (!body.companyId) { toast('Choose a company.', 'err'); return; }
      try {
        const r = await psFetch('/api/payment-sheets', body);
        closeModal(); toast('Shared with the payments team.', 'ok');
        psUi.list = null; psUi.open = r.id; psUi.sheet = null; psUi.tab = 'unpaid'; psUi.picked = new Set(); await loadPaymentSheets();
      } catch (e) { toast(e.message, 'err'); }
    },
  });

  Object.assign(ACTIONS, {
    'mypay-range': (el) => { myPayUi.range = el.dataset.range; renderView(); },
    'mypay-download': async (el) => {
      const me = myPayMe(); const from = el.dataset.from, to = el.dataset.to;
      el.disabled = true;
      try {
        const JsPDF = await loadPdfLib();
        const doc = new JsPDF({ unit: 'mm', format: 'a4' });
        const n = me.kind === 'driver' ? drawPaySlip(doc, me.name, from, to) : drawLabourPaySlip(doc, me, from, to);
        if (!n) { toast('Nothing to put on a pay slip for those dates.', 'err'); return; }
        doc.save(`Pay slip ${me.name} ${from} to ${to}.pdf`.replace(/[\\/:*?"<>|]+/g, ''));
        toast('Pay slip downloaded.', 'ok');
      } catch (e) { toast(e.message || 'Could not make the pay slip.', 'err'); }
      finally { if (el.isConnected) el.disabled = false; }
    },
  });
  Object.assign(CHANGE_HANDLERS, {
    'mypay-date': (el) => { myPayUi[el.dataset.field] = el.value; renderView(); },
  });
  Object.assign(ACTIONS, {
    'bank-edit': () => { bankUi.editing = true; renderView(); },
    'bank-cancel': () => { bankUi.editing = false; renderView(); },
  });
  Object.assign(SUBMIT_HANDLERS, {
    'bank-save': async (form) => {
      const fd = new FormData(form);
      const body = { accountName: String(fd.get('accountName') || '').trim(), bsb: String(fd.get('bsb') || ''), accountNumber: String(fd.get('accountNumber') || '') };
      try {
        const r = await fetch('/api/bank/me', { method: 'PUT', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-requested-with': 'uma' }, body: JSON.stringify(body) });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data.error || 'Could not save your bank details.');
        bankUi.data = data; bankUi.editing = false;
        toast('Bank details saved.', 'ok');
        if (isDriverRole() && state.route === 'onboarding') {
          await loadOnboarding();
          if (!['approved', 'compliance_overdue', 'suspended'].includes(onbStatus())) { const idx = ONB_STEPS.findIndex(([k]) => k === 'bank'); onbUi.step = (ONB_STEPS.slice(idx + 1).find(([k]) => !stepDone(k, state.onb.readiness)) || ONB_STEPS[idx + 1])[0]; }
          renderSidebar();
        }
        renderView(); window.scrollTo({ top: 0, behavior: 'smooth' });
      } catch (e) { toast(e.message, 'err'); }
    },
  });

  Object.assign(ACTIONS, {
    'payrun-range': (el) => { payRunUi.range = el.dataset.range; renderView(); },
    'payrun-tab': (el) => { payRunUi.tab = el.dataset.tab; renderView(); },
    'payrun-toggle': (el) => { const k = el.dataset.key; if (payRunUi.open.has(k)) payRunUi.open.delete(k); else payRunUi.open.add(k); renderView(); },
    'payrun-mark': async (el) => {
      const ids = String(el.dataset.ids || '').split(',').filter(Boolean); const paid = el.dataset.paid === '1';
      const { from, to } = payRunDates();
      el.disabled = true;
      try {
        const r = await psFetch('/api/pay-run/paid', { from, to, lineIds: ids, paid });
        toast(r.changed ? (paid ? `Marked as paid: ${fmtMoney(r.amount)}.${paidEmailNote(r)}` : 'Marked as not paid.') : 'Nothing changed.', 'ok');
        loadPayRequests();
        await loadPayRun(true);
      } catch (e) { toast(e.message, 'err'); if (el.isConnected) el.disabled = false; }
    },
    'payrun-send': () => payRunSendModal(),
    'payrun-step': (el) => {
      const { from, to } = payRunDates();
      const f = new Date(from + 'T00:00:00'), t = new Date(to + 'T00:00:00');
      const span = Math.round((t - f) / 86400000) + 1; const dir = Number(el.dataset.dir) || 1;
      const monthly = f.getDate() === 1 && new Date(t.getFullYear(), t.getMonth() + 1, 0).getDate() === t.getDate() && span >= 28;
      let nf, nt;
      if (monthly) { nf = new Date(f.getFullYear(), f.getMonth() + dir, 1); nt = new Date(nf.getFullYear(), nf.getMonth() + 1, 0); }
      else { nf = new Date(f); nf.setDate(nf.getDate() + dir * span); nt = new Date(t); nt.setDate(nt.getDate() + dir * span); }
      payRunUi.range = 'custom'; payRunUi.from = toDateStr(nf); payRunUi.to = toDateStr(nt); renderView();
    },
    'payrun-req-open': (el) => {
      const r = (payRunUi.requests || []).find((x) => x.id === el.dataset.id); if (!r) return;
      payRunUi.range = 'custom'; payRunUi.from = r.from; payRunUi.to = r.to; payRunUi.companyId = r.companyId || ''; payRunUi.tab = r.done ? 'all' : 'unpaid'; renderView();
    },
    'payrun-req-done': () => { payRunUi.showDoneReq = !payRunUi.showDoneReq; renderView(); },
    'payrun-req-remove': async (el) => {
      if (!await confirmDialog('Remove this from the sent list? The pay itself isn\u2019t changed.', { okLabel: 'Remove' })) return;
      try { await hcFetch(`/api/pay-run/requests/${encodeURIComponent(el.dataset.id)}`, 'DELETE'); payRunUi.requests = payRunUi.requests.filter((r) => r.id !== el.dataset.id); toast('Removed from the list.', 'ok'); renderView(); }
      catch (e) { toast(e.message, 'err'); }
    },
    'payrun-excel': async () => { try { await payRunExcel(); } catch (e) { toast(e.message || 'Could not make the Excel file.', 'err'); } },
    'copy-text': async (el) => {
      try { await navigator.clipboard.writeText(el.dataset.text || ''); toast('Copied.', 'ok'); }
      catch (e) { toast('Could not copy. Select it and copy it by hand.', 'err'); }
    },
  });
  Object.assign(CHANGE_HANDLERS, {
    'payrun-company': (el) => { payRunUi.companyId = el.value; renderView(); },
    'payrun-date': (el) => { payRunUi[el.dataset.field] = el.value; renderView(); },
  });

  // ---------------------------------------------------------------------------
  // Hiring calls (customer service). Every chat with someone who might drive or
  // work for us: their number, what they were told, where they want to work and
  // notes. Customer service logs them; Main Admins see all of them.
  const HC_STATES = ['NSW', 'VIC', 'QLD', 'WA', 'SA', 'TAS', 'ACT', 'NT'];
  const HC_STATE_NAMES = { NSW: 'New South Wales', VIC: 'Victoria', QLD: 'Queensland', WA: 'Western Australia', SA: 'South Australia', TAS: 'Tasmania', ACT: 'Australian Capital Territory', NT: 'Northern Territory' };
  const HC_CITIES = {
    NSW: ['Sydney', 'Parramatta', 'Blacktown', 'Liverpool', 'Penrith', 'Campbelltown', 'Yennora', 'Wetherill Park', 'Moorebank', 'Newcastle', 'Central Coast', 'Gosford', 'Wollongong'],
    VIC: ['Melbourne', 'Dandenong', 'Laverton', 'Truganina', 'Geelong', 'Ballarat', 'Bendigo'],
    QLD: ['Brisbane', 'Gold Coast', 'Logan', 'Ipswich', 'Sunshine Coast', 'Toowoomba', 'Townsville', 'Cairns'],
    WA: ['Perth', 'Canning Vale', 'Fremantle', 'Joondalup', 'Mandurah'], SA: ['Adelaide', 'Mawson Lakes', 'Elizabeth'],
    TAS: ['Hobart', 'Launceston'], ACT: ['Canberra'], NT: ['Darwin', 'Alice Springs'],
  };
  const HC_TOLD = [['pay', 'Pay rate'], ['hours', 'Hours and shifts'], ['vehicle', 'Vehicle needed'], ['documents', 'Documents needed'], ['location', 'Where the work is'], ['start', 'Start date'], ['training', 'Training and induction']];
  const HC_OUTCOMES = [['interested', 'Interested'], ['callback', 'Call back'], ['sent_application', 'Sent the application link'], ['hired', 'Hired'], ['not_interested', 'Not interested'], ['no_answer', 'No answer']];
  const HC_OUTCOME_PILL = { interested: 'pill-approved', callback: 'pill-van', sent_application: 'pill-approved', hired: 'pill-paid', not_interested: 'pill-muted', no_answer: 'pill-muted' };
  const HC_ROLE = { driver: 'Driver', labour: 'Labour', both: 'Driver or labour' };
  const hcOutcome = (k) => (HC_OUTCOMES.find(([v]) => v === k) || [k, k])[1];
  const hcPhone = (p) => (/^0\d{9}$/.test(p || '') ? `${p.slice(0, 4)} ${p.slice(4, 7)} ${p.slice(7)}` : p || '');
  const hiringUi = { data: null, loading: false, range: 'this-week', from: '', to: '', q: '', state: '', outcome: '', by: '', editing: null, dupes: null };

  async function hcFetch(path, method, body) {
    const r = await fetch(path, { method: method || 'GET', credentials: 'same-origin', cache: 'no-store', headers: body === undefined ? {} : { 'content-type': 'application/json', 'x-requested-with': 'uma' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'That did not work. Please try again.');
    return data;
  }
  async function loadHiring() {
    if (hiringUi.loading) return;
    hiringUi.loading = true;
    try { hiringUi.data = await hcFetch('/api/hiring-calls'); }
    catch (e) { toast(e.message, 'err'); hiringUi.data = hiringUi.data || { calls: [], team: [] }; }
    finally { hiringUi.loading = false; }
    if (state.route === 'hiring-calls') renderView();
  }
  function hcDates() {
    const today = new Date(); const mon = startOfWeek(today);
    const add = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
    if (hiringUi.range === 'today') return { from: todayStr(), to: todayStr() };
    if (hiringUi.range === 'this-week') return { from: toDateStr(mon), to: toDateStr(add(mon, 6)) };
    if (hiringUi.range === 'this-month') return { from: toDateStr(new Date(today.getFullYear(), today.getMonth(), 1)), to: toDateStr(new Date(today.getFullYear(), today.getMonth() + 1, 0)) };
    if (hiringUi.range === 'custom') return { from: hiringUi.from || toDateStr(add(today, -30)), to: hiringUi.to || todayStr() };
    return { from: '', to: '' };
  }
  const hcLocalDay = (iso) => toDateStr(new Date(iso));
  const hcWhen = (iso) => { const d = new Date(iso); return `${pdfDate(toDateStr(d))}, ${d.toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' })}`; };
  function hcFiltered() {
    const { from, to } = hcDates();
    const q = hiringUi.q.trim().toLowerCase(); const qDigits = q.replace(/\D/g, '');
    return (hiringUi.data.calls || []).filter((c) => {
      const day = hcLocalDay(c.calledAt);
      if (from && day < from) return false;
      if (to && day > to) return false;
      if (hiringUi.state && c.state !== hiringUi.state) return false;
      if (hiringUi.outcome && c.outcome !== hiringUi.outcome) return false;
      if (hiringUi.by && c.byId !== hiringUi.by) return false;
      if (q) {
        const hay = [c.name, c.city, c.state, c.notes, c.toldDetails, c.byName, c.vehicle, c.source].join(' ').toLowerCase();
        if (!hay.includes(q) && !(qDigits.length >= 3 && String(c.phone).includes(qDigits))) return false;
      }
      return true;
    });
  }
  function hcDueCallbacks() {
    const t = todayStr();
    return (hiringUi.data.calls || []).filter((c) => c.outcome === 'callback' && c.callbackOn && c.callbackOn <= t && (isAdmin() || c.byId === hiringUi.data.me));
  }
  function hcListHtml() {
    const list = hcFiltered();
    if (!list.length) return `<div class="card"><p class="helptext">${(hiringUi.data.calls || []).length ? 'No calls match. Try other dates or clear the filters.' : 'No calls logged yet. Press \u201cLog a call\u201d after each chat with someone about a job.'}</p></div>`;
    return `<div class="hc-list">${list.map((c) => `
      <button type="button" class="card hc-row" data-action="hc-open" data-id="${esc(c.id)}">
        <span class="hc-who"><strong>${esc(c.name || 'No name given')}</strong><span class="hc-phone">${esc(hcPhone(c.phone))}</span></span>
        <span class="hc-where"><span class="role-badge">${esc(HC_ROLE[c.role] || 'Driver')}</span> ${esc(c.city)}, ${esc(c.state)}</span>
        <span class="hc-told">${c.told && c.told.length ? esc(c.told.map((k) => (HC_TOLD.find(([v]) => v === k) || [k, k])[1]).join(', ')) : '<span class="muted">Nothing ticked</span>'}${c.notes ? `<span class="cell-sub hc-note">${esc(c.notes.slice(0, 140))}${c.notes.length > 140 ? '\u2026' : ''}</span>` : ''}</span>
        <span class="hc-out"><span class="pill ${HC_OUTCOME_PILL[c.outcome] || ''}">${esc(hcOutcome(c.outcome))}</span>${c.outcome === 'callback' && c.callbackOn ? `<span class="cell-sub ${c.callbackOn <= todayStr() ? 'txt-warn' : ''}">Call on ${pdfDate(c.callbackOn)}</span>` : ''}</span>
        <span class="hc-by cell-sub">${esc(hcWhen(c.calledAt))}<span class="hc-byname">${esc(c.byName || '')}</span></span>
      </button>`).join('')}</div>`;
  }
  function viewHiringCalls() {
    if (!hiringUi.data) { loadHiring(); return '<div class="view-header"><div><h1>Hiring calls</h1></div></div><div class="card"><p class="helptext">Loading\u2026</p></div>'; }
    const d = hiringUi.data; const list = hcFiltered(); const due = hcDueCallbacks();
    const count = (k) => list.filter((c) => c.outcome === k).length;
    const ranges = [['today', 'Today'], ['this-week', 'This week'], ['this-month', 'This month'], ['all', 'All'], ['custom', 'Choose dates']];
    const { from, to } = hcDates();
    const admin = isAdmin();
    return `
      <div class="view-header">
        <div><h1>Hiring calls</h1><div class="sub">${admin ? 'Every call customer service has had with people looking for driver or labour work.' : 'Log every chat with someone looking for driver or labour work: their number, what you told them and where they want to work.'}</div></div>
        <div class="view-actions">${list.length ? '<button class="btn" data-action="hc-excel">Download Excel</button>' : ''}<button class="btn btn-primary" data-action="hc-new">Log a call</button></div>
      </div>
      ${due.length ? `<div class="banner banner-warn"><strong>${due.length} call back${due.length === 1 ? '' : 's'} due</strong><span>${due.slice(0, 4).map((c) => `<button type="button" class="link-btn" data-action="hc-open" data-id="${esc(c.id)}">${esc(c.name || hcPhone(c.phone))}</button>`).join(', ')}${due.length > 4 ? ` and ${due.length - 4} more` : ''}</span></div>` : ''}
      <div class="payrun-filters">
        <div class="seg">${ranges.map(([k, l]) => `<button type="button" aria-pressed="${hiringUi.range === k}" data-action="hc-range" data-range="${k}">${l}</button>`).join('')}</div>
      </div>
      ${hiringUi.range === 'custom' ? `<div class="field-row" style="margin:0 0 14px;max-width:460px;"><div class="field"><label class="field-label" for="hc-from">From</label><input id="hc-from" type="date" value="${from}" data-onchange="hc-date" data-field="from"></div><div class="field"><label class="field-label" for="hc-to">To</label><input id="hc-to" type="date" value="${to}" data-onchange="hc-date" data-field="to"></div></div>` : ''}
      <div class="grid-stats" style="margin-bottom:16px;">
        <div class="stat-tile accent"><div class="stat-label">Calls</div><div class="stat-value">${list.length}</div><div class="stat-sub">${hiringUi.range === 'all' ? 'All time' : hiringUi.range === 'today' ? 'Today' : `${pdfDate(from)} to ${pdfDate(to)}`}</div></div>
        <div class="stat-tile"><div class="stat-label">Interested</div><div class="stat-value">${count('interested') + count('sent_application')}</div></div>
        <div class="stat-tile"><div class="stat-label">Call backs</div><div class="stat-value">${count('callback')}</div></div>
        <div class="stat-tile"><div class="stat-label">Hired</div><div class="stat-value">${count('hired')}</div></div>
      </div>
      <div class="hc-filters">
        <input type="search" placeholder="Search name, number, city or notes" value="${esc(hiringUi.q)}" data-hc-search aria-label="Search calls">
        <select data-onchange="hc-filter" data-field="state" aria-label="State"><option value="">All states</option>${HC_STATES.map((s) => `<option value="${s}" ${hiringUi.state === s ? 'selected' : ''}>${s}</option>`).join('')}</select>
        <select data-onchange="hc-filter" data-field="outcome" aria-label="Outcome"><option value="">Every outcome</option>${HC_OUTCOMES.map(([k, l]) => `<option value="${k}" ${hiringUi.outcome === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
        ${admin && d.team && d.team.length ? `<select data-onchange="hc-filter" data-field="by" aria-label="Logged by"><option value="">Everyone</option>${d.team.map((t) => `<option value="${esc(t.id)}" ${hiringUi.by === t.id ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select>` : ''}
      </div>
      <div id="hc-list">${hcListHtml()}</div>`;
  }
  function hcFormModal(call) {
    const c = call || { role: 'driver', state: 'NSW', told: [], outcome: 'interested' };
    const canEdit = !call || isAdmin() || call.byId === (hiringUi.data && hiringUi.data.me);
    const dis = canEdit ? '' : 'disabled';
    hiringUi.editing = call ? call.id : null; hiringUi.dupes = null;
    openModal(`
      <div class="modal-head"><h3>${call ? esc(call.name || hcPhone(call.phone)) : 'Log a call'}</h3><button data-action="modal-close" aria-label="Close">\u2715</button></div>
      ${call ? `<p class="helptext" style="margin-bottom:12px;">Logged by ${esc(call.byName || '')} on ${esc(hcWhen(call.calledAt))}${call.updatedAt && call.updatedAt !== call.calledAt ? `. Last changed by ${esc(call.updatedBy || '')} on ${esc(hcWhen(call.updatedAt))}` : ''}.${canEdit ? '' : ' Only the person who logged it or a Main Admin can change it.'}</p>` : ''}
      <form data-onsubmit="hc-save" class="hc-form" novalidate>
        <div class="field-row">
          <div class="field"><label class="field-label" for="hc-phone">Phone number</label><input id="hc-phone" name="phone" type="tel" inputmode="tel" autocomplete="off" placeholder="0412 345 678" value="${esc(hcPhone(c.phone))}" data-hc-phone ${dis} required></div>
          <div class="field"><label class="field-label" for="hc-name">Name <span class="muted">(if they gave it)</span></label><input id="hc-name" name="name" autocomplete="off" value="${esc(c.name || '')}" ${dis}></div>
        </div>
        <div id="hc-dupes"></div>
        <div class="field"><span class="field-label">Looking for</span>${choiceGroup('role', ['driver', 'labour', 'both'], c.role || 'driver', ['Driver work', 'Labour work', 'Either'])}</div>
        <div class="field-row">
          <div class="field"><label class="field-label" for="hc-state">State</label><select id="hc-state" name="state" data-onchange="hc-state" ${dis}>${HC_STATES.map((s) => `<option value="${s}" ${c.state === s ? 'selected' : ''}>${s} \u2013 ${HC_STATE_NAMES[s]}</option>`).join('')}</select></div>
          <div class="field"><label class="field-label" for="hc-city">City or suburb</label><input id="hc-city" name="city" list="hc-cities" autocomplete="off" value="${esc(c.city || '')}" ${dis} required><datalist id="hc-cities">${(HC_CITIES[c.state || 'NSW'] || []).map((x) => `<option value="${esc(x)}">`).join('')}</datalist></div>
        </div>
        <div class="field-row">
          <div class="field"><label class="field-label" for="hc-vehicle">Vehicle <span class="muted">(optional)</span></label><input id="hc-vehicle" name="vehicle" placeholder="Car, van, ute, none" value="${esc(c.vehicle || '')}" ${dis}></div>
          <div class="field"><label class="field-label" for="hc-source">Where they found us <span class="muted">(optional)</span></label><input id="hc-source" name="source" placeholder="Facebook, Seek, a friend" value="${esc(c.source || '')}" ${dis}></div>
        </div>
        <fieldset class="field hc-told-set" ${dis}><legend class="field-label">What we told them</legend>
          <div class="hc-checks">${HC_TOLD.map(([k, l]) => `<label class="check"><input type="checkbox" name="told" value="${k}" ${(c.told || []).includes(k) ? 'checked' : ''}> ${l}</label>`).join('')}</div>
          <textarea name="toldDetails" rows="3" placeholder="The details you gave, like the pay rate, shift times and where to start" aria-label="Details we told them">${esc(c.toldDetails || '')}</textarea>
        </fieldset>
        <div class="field-row">
          <div class="field"><label class="field-label" for="hc-outcome">How it went</label><select id="hc-outcome" name="outcome" ${dis}>${HC_OUTCOMES.map(([k, l]) => `<option value="${k}" ${c.outcome === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
          <div class="field"><label class="field-label" for="hc-cb">Call back on <span class="muted">(optional)</span></label><input id="hc-cb" name="callbackOn" type="date" value="${esc(c.callbackOn || '')}" ${dis}></div>
        </div>
        <div class="field"><label class="field-label" for="hc-notes">Notes</label><textarea id="hc-notes" name="notes" rows="4" placeholder="Anything else they said: experience, availability, questions they asked" ${dis}>${esc(c.notes || '')}</textarea></div>
        <div class="modal-actions">
          ${call && call.role !== 'labour' ? `<button type="button" class="btn" data-action="hc-invite" data-id="${esc(call.id)}">Send sign-up form</button>` : ''}
          ${call && hiringUi.data && hiringUi.data.canDelete ? `<button type="button" class="btn btn-danger btn-ghost" data-action="hc-delete" data-id="${esc(call.id)}" style="margin-right:auto;">Delete</button>` : ''}
          <button type="button" class="btn" data-action="modal-close">${canEdit ? 'Cancel' : 'Close'}</button>
          ${canEdit ? `<button type="submit" class="btn btn-primary">${call ? 'Save changes' : 'Save call'}</button>` : ''}
        </div>
      </form>`, { wide: true });
    if (!canEdit) document.querySelectorAll('#modal-root .hc-form .seg-choice input').forEach((i) => { i.disabled = true; });
    if (!call) setTimeout(() => { const p = document.getElementById('hc-phone'); if (p) p.focus(); }, 30);
  }
  let hcDupeTimer = null;
  async function hcCheckPhone(value) {
    const box = document.getElementById('hc-dupes'); if (!box) return;
    const digits = String(value || '').replace(/\D/g, '').replace(/^61/, '0');
    if (digits.length < 10) { box.innerHTML = ''; return; }
    try {
      const d = await hcFetch(`/api/hiring-calls/check?phone=${encodeURIComponent(digits)}`);
      const others = d.calls.filter((c) => c.id !== hiringUi.editing);
      box.innerHTML = others.length ? `<div class="banner banner-info hc-dupe"><strong>Already talked to this number ${others.length === 1 ? 'once' : others.length + ' times'}</strong><span>${others.slice(0, 3).map((c) => `${esc(hcWhen(c.calledAt))} by ${esc(c.byName || 'someone')}: ${esc(hcOutcome(c.outcome))}${c.name ? ` (${esc(c.name)})` : ''}`).join('<br>')}</span></div>` : '';
    } catch { box.innerHTML = ''; }
  }
  document.addEventListener('input', (e) => {
    const t = e.target;
    if (t && t.matches && t.matches('[data-hc-search]')) {
      hiringUi.q = t.value;
      const list = document.getElementById('hc-list'); if (list) list.innerHTML = hcListHtml();
    } else if (t && t.matches && t.matches('[data-hc-phone]')) {
      clearTimeout(hcDupeTimer); hcDupeTimer = setTimeout(() => hcCheckPhone(t.value), 350);
    }
  });
  async function hcExcel() {
    const list = hcFiltered(); const { from, to } = hcDates();
    const ExcelJS = await excelLib();
    const wb = new ExcelJS.Workbook(); wb.creator = state.settings.businessName || 'The Big Box Group';
    const ws = wb.addWorksheet('Hiring calls');
    ws.columns = [{ width: 18 }, { width: 22 }, { width: 15 }, { width: 14 }, { width: 8 }, { width: 18 }, { width: 12 }, { width: 34 }, { width: 40 }, { width: 22 }, { width: 13 }, { width: 44 }, { width: 18 }, { width: 18 }];
    const h = ws.addRow(['When', 'Name', 'Phone', 'Looking for', 'State', 'City or suburb', 'Vehicle', 'What we told them', 'Details we gave', 'How it went', 'Call back on', 'Notes', 'Where they found us', 'Logged by']);
    h.font = { bold: true, color: { argb: 'FFFFFFFF' } }; h.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF14213D' } };
    for (const c of list) {
      const r = ws.addRow([new Date(c.calledAt), c.name || '', hcPhone(c.phone), HC_ROLE[c.role] || '', c.state, c.city, c.vehicle || '', (c.told || []).map((k) => (HC_TOLD.find(([v]) => v === k) || [k, k])[1]).join(', '), c.toldDetails || '', hcOutcome(c.outcome), c.callbackOn || '', c.notes || '', c.source || '', c.byName || '']);
      r.getCell(1).numFmt = 'dd/mm/yyyy h:mm AM/PM'; r.alignment = { vertical: 'top', wrapText: true };
    }
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    const buf = await wb.xlsx.writeBuffer();
    await downloadBlobInBrowser(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `Hiring-calls${from ? `-${from}-to-${to}` : ''}.xlsx`);
  }
  Object.assign(ACTIONS, {
    'hc-new': () => hcFormModal(null),
    'hc-open': (el) => { const c = (hiringUi.data.calls || []).find((x) => x.id === el.dataset.id); if (c) hcFormModal(c); },
    'hc-range': (el) => { hiringUi.range = el.dataset.range; renderView(); },
    'hc-excel': async () => { try { await hcExcel(); } catch (e) { toast(e.message || 'Could not make the Excel file.', 'err'); } },
    'hc-delete': async (el) => {
      const id = el.dataset.id;
      if (!await confirmDialog('Delete this call from the list? This can\u2019t be undone.', { okLabel: 'Delete', danger: true })) return;
      try { await hcFetch(`/api/hiring-calls/${encodeURIComponent(id)}`, 'DELETE'); hiringUi.data.calls = hiringUi.data.calls.filter((c) => c.id !== id); toast('Call deleted.', 'ok'); renderView(); }
      catch (e) { toast(e.message, 'err'); }
    },
  });
  Object.assign(CHANGE_HANDLERS, {
    'hc-filter': (el) => { hiringUi[el.dataset.field] = el.value; const list = document.getElementById('hc-list'); if (list) list.innerHTML = hcListHtml(); else renderView(); },
    'hc-date': (el) => { hiringUi[el.dataset.field] = el.value; renderView(); },
    'hc-state': (el) => { const dl = document.getElementById('hc-cities'); if (dl) dl.innerHTML = (HC_CITIES[el.value] || []).map((x) => `<option value="${esc(x)}">`).join(''); },
  });
  Object.assign(SUBMIT_HANDLERS, {
    'payrun-send': async (form) => {
      const fd = new FormData(form); const { from, to } = payRunDates();
      const sendTo = fd.getAll('sendTo').map(String);
      if (!sendTo.length) throw new Error('Tick who in the payments team to send it to.');
      const r = await hcFetch('/api/pay-run/requests', 'POST', { from, to, companyId: payRunUi.companyId, sendTo, note: fd.get('note') });
      closeModal();
      toast(`Sent to ${r.sentToNames.join(', ')}${r.emailed ? ' and emailed' : ''}: ${fmtMoney(r.unpaid)} for ${r.people} ${r.people === 1 ? 'person' : 'people'}.`, 'ok');
      await loadPayRequests();
    },
    'hc-save': async (form) => {
      const fd = new FormData(form);
      const body = { phone: fd.get('phone'), name: fd.get('name'), role: fd.get('role'), state: fd.get('state'), city: fd.get('city'), vehicle: fd.get('vehicle'), source: fd.get('source'),
        told: fd.getAll('told').map(String), toldDetails: fd.get('toldDetails'), outcome: fd.get('outcome'), callbackOn: fd.get('callbackOn'), notes: fd.get('notes') };
      const id = hiringUi.editing;
      const saved = await hcFetch(id ? `/api/hiring-calls/${encodeURIComponent(id)}` : '/api/hiring-calls', id ? 'PUT' : 'POST', body);
      const calls = hiringUi.data.calls || [];
      const i = calls.findIndex((c) => c.id === saved.id);
      if (i >= 0) calls[i] = saved; else calls.unshift(saved);
      hiringUi.editing = null; closeModal();
      toast(id ? 'Changes saved.' : 'Call saved.', 'ok');
      renderView();
    },
  });

  // ---------------------------------------------------------------------------
  // 3D maps (MapLibre GL 5 + OpenFreeMap, no API key). Used by the Routes map and
  // the Live map. Day and night styles; pins are DOM markers so they survive a
  // style change, and any lines/3D layers are added back after each change.
  const MAP_STYLES = { day: 'https://tiles.openfreemap.org/styles/liberty', night: 'https://tiles.openfreemap.org/styles/dark' };
  const MAP_CREDIT = '<a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> <a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">&copy; OpenMapTiles</a> Data from <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>';
  // 57 Loftus Rd, Yennora NSW
  const WAREHOUSE = { name: 'Yennora warehouse', address: '57 Loftus Rd, Yennora NSW', lng: 150.9668, lat: -33.8628 };
  const mapNight = () => { try { return localStorage.getItem('bb-map-night') === '1'; } catch { return false; } };
  async function loadMapLibre() {
    if (!document.querySelector('link[data-maplibre]')) {
      const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = 'vendor/maplibre-gl.css'; l.dataset.maplibre = '1'; document.head.appendChild(l);
    }
    await loadScriptOnce('vendor/maplibre-gl-csp.js');
    if (!window.maplibregl) throw new Error('Map library did not load');
    window.maplibregl.setWorkerUrl(new URL('vendor/maplibre-gl-csp-worker.js', location.href).href);
    return window.maplibregl;
  }
  function mapFailed(el, why) {
    if (!el || el.querySelector('.bbmap-error')) return;
    const d = document.createElement('div'); d.className = 'bbmap-error'; d.setAttribute('role', 'alert');
    d.innerHTML = `<strong>The map couldn\u2019t load</strong><span>${esc(why || 'Check your internet connection and refresh the page.')}</span><button type="button" class="btn btn-sm" data-action="map-retry">Try again</button>`;
    el.appendChild(d);
  }
  function add3dBuildings(map) {
    const style = map.getStyle(); if (!style) return;
    if (style.layers.some((l) => l.type === 'fill-extrusion')) return;
    const src = Object.keys(style.sources).find((k) => style.sources[k].type === 'vector');
    if (!src) return;
    const night = mapNight();
    const firstLabel = (style.layers.find((l) => l.type === 'symbol') || {}).id;
    try {
      map.addLayer({ id: 'bb-3d', type: 'fill-extrusion', source: src, 'source-layer': 'building', minzoom: 14,
        paint: { 'fill-extrusion-color': night ? '#27324d' : '#ddd6cb', 'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 8], 'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0], 'fill-extrusion-opacity': 0.85 } }, firstLabel);
    } catch (e) {}
  }
  /** A ready-to-use map: 3D buildings, credit, zoom limit, day/night and "My location" buttons. */
  async function makeMap(el, opts) {
    let ml;
    try { ml = await loadMapLibre(); } catch (e) { mapFailed(el, 'The map files didn\u2019t download. Check your connection and refresh.'); return null; }
    if (!document.body.contains(el)) return null;
    let map;
    try {
      map = new ml.Map({ container: el, style: MAP_STYLES[mapNight() ? 'night' : 'day'], center: opts.center || [WAREHOUSE.lng, WAREHOUSE.lat], zoom: opts.zoom || 13,
        pitch: opts.pitch != null ? opts.pitch : 45, bearing: opts.bearing || 0, minZoom: 9, maxZoom: 19, maxPitch: 70, attributionControl: false, cooperativeGestures: !!opts.cooperative });
    } catch (e) { mapFailed(el, 'This browser can\u2019t show 3D maps (WebGL is off). Try Chrome or Safari.'); return null; }
    map.addControl(new ml.AttributionControl({ compact: false, customAttribution: MAP_CREDIT }), 'bottom-left');
    map.addControl(new ml.NavigationControl({ visualizePitch: true }), 'top-right');
    map.addControl(new ml.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: false, showAccuracyCircle: true }), 'top-right');
    // Day / night
    map.addControl({
      onAdd() {
        const d = document.createElement('div'); d.className = 'maplibregl-ctrl maplibregl-ctrl-group';
        d.innerHTML = `<button type="button" class="bbmap-daynight" title="Day or night map" aria-label="Switch to ${mapNight() ? 'day' : 'night'} map">${mapNight() ? '\u2600' : '\u263E'}</button>`;
        d.firstChild.addEventListener('click', () => {
          const night = !mapNight(); try { localStorage.setItem('bb-map-night', night ? '1' : '0'); } catch {}
          d.firstChild.textContent = night ? '\u2600' : '\u263E'; d.firstChild.setAttribute('aria-label', `Switch to ${night ? 'day' : 'night'} map`);
          el.classList.toggle('is-night', night);
          map.setStyle(MAP_STYLES[night ? 'night' : 'day']);
        });
        return d;
      }, onRemove() {},
    }, 'top-right');
    el.classList.toggle('is-night', mapNight());
    let loaded = false;
    map.on('style.load', () => { loaded = true; add3dBuildings(map); if (opts.onStyle) try { opts.onStyle(map); } catch (e) { console.warn(e); } });
    map.on('error', (e) => { if (!loaded) mapFailed(el, 'The map service didn\u2019t answer. Check your connection and try again.'); else console.warn('map', e && e.error); });
    setTimeout(() => { if (!loaded && document.body.contains(el)) mapFailed(el); }, 20000);
    return map;
  }
  function routeLineGeo(route) {
    const road = Array.isArray(route.geometry) ? route.geometry.filter(Boolean) : [];
    const lines = [];
    road.forEach((g) => { try { lines.push(decodePolyline(g).map(([la, ln]) => [ln, la])); } catch (e) {} });
    return lines;
  }
  function pinEl(cls, html) { const d = document.createElement('div'); d.className = 'route-pin ' + cls; d.innerHTML = html; return d; }

  // Live locations: the driver's phone sends its spot every 5 seconds while
  // a delivery is on; the office watches them on the Live map.
  const liveShare = { on: false, watch: null, timer: null, last: null, sentAt: 0, wake: null, error: '', serverOn: null, ticker: null };
  async function liveKeepAwake() {
    try { if ('wakeLock' in navigator && document.visibilityState === 'visible' && !liveShare.wake) { liveShare.wake = await navigator.wakeLock.request('screen'); liveShare.wake.addEventListener('release', () => { liveShare.wake = null; }); } } catch (e) {}
  }
  document.addEventListener('visibilitychange', () => { if (liveShare.on && document.visibilityState === 'visible') { liveKeepAwake(); liveSend(); } });
  async function liveSend() {
    const p = liveShare.last; if (!liveShare.on || !p) return;
    try {
      const route = todaysRoute(currentDriverId());
      const r = await fetch('/api/live/me', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-requested-with': 'uma' },
        body: JSON.stringify({ lat: p.latitude, lng: p.longitude, accuracy: p.accuracy, heading: p.heading, speed: p.speed, routeId: route ? route.id : '' }) });
      if (r.ok) { liveShare.sentAt = Date.now(); liveShare.error = ''; }
      else { const d = await r.json().catch(() => ({})); liveShare.error = d.error || 'Couldn\u2019t send your location.'; }
    } catch { liveShare.error = 'No internet. Your location will send again when you\u2019re back online.'; }
    liveStatusPaint();
  }
  function liveStart() {
    if (!('geolocation' in navigator)) { toast('This phone can\u2019t share its location.', 'err'); return; }
    liveShare.on = true; liveShare.error = '';
    liveShare.watch = navigator.geolocation.watchPosition((pos) => {
      const first = !liveShare.last; liveShare.last = pos.coords; if (first) liveSend();
    }, (err) => {
      liveShare.error = err.code === 1 ? 'Location is blocked. Allow location for this site in your phone\u2019s settings, then press Start delivery again.' : 'Can\u2019t find your location yet. Move near a window or outside.';
      if (err.code === 1) liveStop(true);
      liveStatusPaint();
    }, { enableHighAccuracy: true, maximumAge: 4000, timeout: 20000 });
    liveShare.timer = setInterval(liveSend, 5000);
    liveShare.ticker = setInterval(liveStatusPaint, 1000);
    liveKeepAwake();
    renderView();
  }
  async function liveStop(keepError) {
    liveShare.on = false;
    if (liveShare.watch != null) navigator.geolocation.clearWatch(liveShare.watch);
    clearInterval(liveShare.timer); clearInterval(liveShare.ticker);
    liveShare.watch = null; liveShare.timer = null; liveShare.ticker = null; liveShare.last = null; liveShare.sentAt = 0;
    try { if (liveShare.wake) await liveShare.wake.release(); } catch {}
    liveShare.wake = null; if (!keepError) liveShare.error = '';
    try { await fetch('/api/live/me', { method: 'DELETE', credentials: 'same-origin', headers: { 'x-requested-with': 'uma' } }); } catch {}
    liveShare.serverOn = false;
    renderView();
  }
  function liveStatusText() {
    if (!liveShare.on) return '';
    if (liveShare.error) return liveShare.error;
    if (!liveShare.sentAt) return 'Finding your location\u2026';
    const s = Math.round((Date.now() - liveShare.sentAt) / 1000);
    return `Sharing your location \u00b7 last sent ${s <= 1 ? 'just now' : `${s} seconds ago`}`;
  }
  function liveStatusPaint() { const el = document.getElementById('liveShareStatus'); if (el) { el.textContent = liveStatusText(); el.classList.toggle('is-error', !!liveShare.error); } }
  // A slim bar on the driver's route. Sharing starts by itself with the first
  // stop they finish (or when they press Start delivery) and stops by itself
  // once every stop is done.
  function liveShareCard(route) {
    if (liveShare.serverOn === null && !liveShare.checking) {
      liveShare.checking = true;
      fetch('/api/live/me', { credentials: 'same-origin', cache: 'no-store' }).then((r) => r.json()).then((d) => { liveShare.serverOn = !!d.sharing; }).catch(() => { liveShare.serverOn = false; }).finally(() => { liveShare.checking = false; if (state.route === 'driver-route' && liveShare.serverOn) renderView(); });
    }
    const left = route ? (route.stops || []).filter((x) => x.status === 'pending').length : 0;
    if (liveShare.on) {
      return `<section class="live-bar is-on" aria-live="polite">
        <span class="live-dot" aria-hidden="true"></span>
        <div class="live-bar-text"><strong>Delivery on</strong><span id="liveShareStatus" class="${liveShare.error ? 'is-error' : ''}">${esc(liveStatusText())}</span></div>
        <button type="button" class="btn btn-sm" data-action="live-stop">Finish</button>
      </section>`;
    }
    if (route && !left) return '';
    return `<section class="live-bar">
      <div class="live-bar-text"><strong>${liveShare.serverOn ? 'Your delivery is still on' : 'Ready to go?'}</strong><span>${liveShare.error ? `<span class="is-error">${esc(liveShare.error)}</span>` : 'The office sees where you are until your last stop.'}</span></div>
      <button type="button" class="btn btn-primary" data-action="live-start">${liveShare.serverOn ? 'Continue' : 'Start delivery'}</button>
    </section>`;
  }
  // After a stop is marked: start sharing with the first one, stop after the last.
  function liveAfterStop(route) {
    if (!state.session || state.session.role !== 'driver' || !route) return;
    const left = (route.stops || []).filter((x) => x.status === 'pending').length;
    if (left && !liveShare.on) liveStart();
    else if (!left && (liveShare.on || liveShare.serverOn)) { liveStop(); toast('All stops done. Your location is no longer shared.', 'ok'); }
  }

  // The office's Live map
  const liveUi = { map: null, el: null, markers: new Map(), drivers: [], timer: null, ticker: null, warehouse: null, focus: '', fitted: false, error: '' };
  function liveAgeText(sec) {
    if (sec == null) return '';
    if (sec < 5) return 'just now';
    if (sec < 60) return `${sec} seconds ago`;
    if (sec < 3600) { const m = Math.round(sec / 60); return `${m} minute${m === 1 ? '' : 's'} ago`; }
    const h = Math.round(sec / 3600); return `${h} hour${h === 1 ? '' : 's'} ago`;
  }
  function liveAge(d) { return Math.max(0, Math.round((Date.now() - Date.parse(d.at)) / 1000)); }
  function liveRouteFor(d) { return (state.routes || []).find((r) => r.id === d.routeId) || (state.routes || []).find((r) => r.driverId === d.driverId && r.date === todayStr() && r.status !== 'archived') || null; }
  function viewLiveMap() {
    return `
      <div class="view-header live-header"><div><h1>Live map</h1><div class="sub">Drivers on a delivery right now. Their phones send a new spot every 5 seconds.</div></div>
        <div class="view-actions"><button class="btn" data-action="nav" data-route="routes">Routes</button></div></div>
      <div class="live-wrap">
        <div id="liveMap" class="live-map" aria-label="Map of drivers"></div>
        <aside class="live-panel" id="livePanel" aria-label="Drivers on a delivery">${livePanelHtml()}</aside>
      </div>`;
  }
  function livePanelHtml() {
    const ds = liveUi.drivers;
    const head = `<div class="live-panel-head"><strong>${ds.length ? `${ds.length} driver${ds.length === 1 ? '' : 's'} on a delivery` : 'Nobody on a delivery'}</strong></div>`;
    if (liveUi.error) return head + `<p class="helptext">${esc(liveUi.error)}</p>`;
    if (!ds.length) return head + '<p class="helptext">When a driver presses <strong>Start delivery</strong> on their Route page, they show up here.</p>';
    return head + `<ul class="live-list">${ds.map((d) => {
      const age = liveAge(d); const stale = age > 60; const r = liveRouteFor(d); const c = r ? routeCounts(r) : null;
      return `<li><button type="button" class="live-row ${stale ? 'is-stale' : ''} ${liveUi.focus === d.driverId ? 'is-focus' : ''}" data-action="live-focus" data-id="${esc(d.driverId)}">
        <span class="live-row-dot" aria-hidden="true"></span>
        <span class="live-row-main"><strong>${esc(d.name)}</strong><span class="cell-sub" data-live-age="${esc(d.driverId)}">${stale ? 'Location stopped \u00b7 ' : ''}Last update ${liveAgeText(age)}</span>${c ? `<span class="cell-sub">${c.done} of ${c.stops} stops done</span>` : ''}</span>
      </button></li>`;
    }).join('')}</ul>`;
  }
  function liveVehicleIcon(d) {
    const el = document.createElement('div'); el.className = 'live-marker';
    el.innerHTML = `<span class="live-marker-pulse"></span><span class="live-marker-badge"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7h11v9H3zM14 10h4l3 3v3h-7z"/><circle cx="7" cy="17.5" r="1.8"/><circle cx="17" cy="17.5" r="1.8"/></svg></span><span class="live-marker-name"></span>`;
    return el;
  }
  function livePopupHtml(d) {
    const age = liveAge(d); const r = liveRouteFor(d); const c = r ? routeCounts(r) : null;
    return `<div class="live-pop"><strong>${esc(d.name)}</strong>
      <div class="${age > 60 ? 'txt-warn' : 'cell-sub'}">${age > 60 ? 'Location stopped. ' : ''}Last update ${liveAgeText(age)}</div>
      ${c ? `<div class="cell-sub">${c.done} of ${c.stops} stops done \u00b7 ${c.parcels} parcels</div>` : ''}
      <div class="live-pop-actions"><a class="btn btn-sm btn-primary" href="https://www.google.com/maps/dir/?api=1&destination=${d.lat},${d.lng}&travelmode=driving" target="_blank" rel="noopener">Get directions</a>${r ? `<button type="button" class="btn btn-sm" data-action="live-view-route" data-id="${esc(r.id)}">View route</button>` : ''}</div></div>`;
  }
  // Glide a marker to its new spot instead of jumping.
  function liveGlide(m, to) {
    const from = m.getLngLat(); const t0 = performance.now(); const dur = 1600;
    const reduce = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce || (Math.abs(from.lng - to[0]) < 1e-7 && Math.abs(from.lat - to[1]) < 1e-7)) { m.setLngLat(to); return; }
    cancelAnimationFrame(m._glide);
    const step = (now) => {
      const k = Math.min(1, (now - t0) / dur); const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      m.setLngLat([from.lng + (to[0] - from.lng) * e, from.lat + (to[1] - from.lat) * e]);
      if (k < 1) m._glide = requestAnimationFrame(step);
    };
    m._glide = requestAnimationFrame(step);
  }
  function livePaint() {
    const map = liveUi.map; if (!map || !window.maplibregl) return;
    const seen = new Set();
    for (const d of liveUi.drivers) {
      seen.add(d.driverId);
      let m = liveUi.markers.get(d.driverId);
      const stale = liveAge(d) > 60;
      if (!m) {
        const el = liveVehicleIcon(d);
        m = new maplibregl.Marker({ element: el, anchor: 'bottom' }).setLngLat([d.lng, d.lat]).setPopup(new maplibregl.Popup({ offset: 64, closeButton: true, maxWidth: '260px' })).addTo(map);
        el.addEventListener('click', () => { liveUi.focus = d.driverId; });
        liveUi.markers.set(d.driverId, m);
      } else liveGlide(m, [d.lng, d.lat]);
      const el = m.getElement();
      el.querySelector('.live-marker-name').textContent = d.name.split(' ')[0];
      el.classList.toggle('is-stale', stale);
      el.setAttribute('aria-label', `${d.name}, last update ${liveAgeText(liveAge(d))}`);
      m.getPopup().setHTML(livePopupHtml(d));
    }
    for (const [id, m] of liveUi.markers) if (!seen.has(id)) { m.remove(); liveUi.markers.delete(id); }
    if (!liveUi.fitted && liveUi.drivers.length) {
      liveUi.fitted = true;
      const b = new maplibregl.LngLatBounds();
      liveUi.drivers.forEach((d) => b.extend([d.lng, d.lat])); b.extend([WAREHOUSE.lng, WAREHOUSE.lat]);
      map.fitBounds(b, { padding: { top: 70, bottom: 70, left: 70, right: 70 }, maxZoom: 15.5, pitch: 50, duration: 900 });
    }
    const panel = document.getElementById('livePanel'); if (panel) panel.innerHTML = livePanelHtml();
  }
  async function livePoll() {
    try {
      const r = await fetch('/api/live', { credentials: 'same-origin', cache: 'no-store' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { liveUi.error = d.error || 'Couldn\u2019t get driver locations.'; }
      else { liveUi.error = ''; liveUi.drivers = d.drivers || []; }
    } catch { liveUi.error = 'No internet. Trying again\u2026'; }
    livePaint();
  }
  function liveTeardown() {
    clearInterval(liveUi.timer); clearInterval(liveUi.ticker); liveUi.timer = null; liveUi.ticker = null;
    if (liveUi.map) { try { liveUi.map.remove(); } catch (e) {} }
    liveUi.map = null; liveUi.el = null; liveUi.markers.clear(); liveUi.fitted = false; liveUi.warehouse = null;
  }
  async function initLiveMap() {
    const holder = document.getElementById('liveMap'); if (!holder) return;
    // The page redraws now and then: keep the same map instead of starting again.
    if (liveUi.map && liveUi.el) { holder.replaceWith(liveUi.el); liveUi.map.resize(); livePaint(); return; }
    liveUi.el = holder;
    const map = await makeMap(holder, { center: [WAREHOUSE.lng, WAREHOUSE.lat], zoom: 15.5, pitch: 50, bearing: -17 });
    if (!map) { liveUi.el = null; return; }
    liveUi.map = map;
    const wh = pinEl('route-pin-start live-warehouse', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 10l9-6 9 6v10H3z"/><path d="M8 20v-6h8v6"/></svg>');
    wh.setAttribute('aria-label', WAREHOUSE.name);
    liveUi.warehouse = new maplibregl.Marker({ element: wh }).setLngLat([WAREHOUSE.lng, WAREHOUSE.lat])
      .setPopup(new maplibregl.Popup({ offset: 20 }).setHTML(`<div class="live-pop"><strong>${esc(WAREHOUSE.name)}</strong><div class="cell-sub">${esc(WAREHOUSE.address)}</div><div class="live-pop-actions"><a class="btn btn-sm btn-primary" href="https://www.google.com/maps/dir/?api=1&destination=${WAREHOUSE.lat},${WAREHOUSE.lng}&travelmode=driving" target="_blank" rel="noopener">Get directions</a></div></div>`)).addTo(map);
    await livePoll();
    liveUi.timer = setInterval(() => { if (document.visibilityState === 'visible') livePoll(); }, 5000);
    liveUi.ticker = setInterval(() => {
      for (const d of liveUi.drivers) { const el = document.querySelector(`[data-live-age="${CSS.escape(d.driverId)}"]`); if (el) { const a = liveAge(d); el.textContent = `${a > 60 ? 'Location stopped \u00b7 ' : ''}Last update ${liveAgeText(a)}`; } const m = liveUi.markers.get(d.driverId); if (m) m.getElement().classList.toggle('is-stale', liveAge(d) > 60); }
    }, 1000);
  }
  Object.assign(ACTIONS, {
    'live-start': () => liveStart(),
    'live-stop': async () => { if (await confirmDialog('Finish for today and stop sharing your location?', { okLabel: 'Finish' })) liveStop(); },
    'live-focus': (el) => {
      const d = liveUi.drivers.find((x) => x.driverId === el.dataset.id); const m = liveUi.markers.get(el.dataset.id);
      if (!d || !liveUi.map) return;
      liveUi.focus = d.driverId; liveUi.map.flyTo({ center: [d.lng, d.lat], zoom: 16.5, pitch: 55, duration: 1100 });
      if (m && !m.getPopup().isOpen()) m.togglePopup();
      const panel = document.getElementById('livePanel'); if (panel) panel.innerHTML = livePanelHtml();
    },
    'live-view-route': (el) => { routeUi.viewId = el.dataset.id; setRoute('routes'); },
    'map-retry': () => { liveTeardown(); renderView(); },
  });

  // ---------------------------------------------------------------------------
  // Invite drivers: anyone in the office sends the driver sign-up form for one
  // of their companies, by email, WhatsApp or text, and sees who has signed up.
  const invUi = { data: null, loading: false, last: null, prefill: null, filter: 'all' };
  const INV_STATUS = { sent: ['Sent, not signed up yet', 'pill-van'], expired: ['Link expired', 'pill-muted'], cancelled: ['Cancelled', 'pill-muted'] };
  async function loadInvites() {
    if (invUi.loading) return; invUi.loading = true;
    try { invUi.data = await hcFetch('/api/driver-invites'); }
    catch (e) { invUi.data = invUi.data || { invites: [], companies: [] }; toast(e.message, 'err'); }
    finally { invUi.loading = false; }
    if (state.route === 'driver-invites') renderView();
  }
  const invMessage = (inv) => `Hi${inv.name ? ` ${inv.name.split(' ')[0]}` : ''}, here is your driver sign-up form for ${inv.companyName}. It takes about 10 minutes, and you can take photos of your documents with your phone: ${inv.link}`;
  const invWhatsApp = (inv) => `https://wa.me/${(inv.mobile || '').replace(/\D/g, '').replace(/^0/, '61')}?text=${encodeURIComponent(invMessage(inv))}`;
  const invSms = (inv) => `sms:${(inv.mobile || '').replace(/[^\d+]/g, '')}?&body=${encodeURIComponent(invMessage(inv))}`;
  function invShareHtml(inv) {
    if (!inv.link) return '';
    return `<div class="inv-share">
      <div class="copy-box"><input readonly value="${esc(inv.link)}" id="inv-link-${esc(inv.id)}" aria-label="Sign-up link"><button type="button" class="btn" data-action="copy-input" data-for="inv-link-${esc(inv.id)}">Copy link</button></div>
      <div class="inv-share-btns">
        ${navigator.share ? `<button type="button" class="btn btn-primary" data-action="inv-native-share" data-id="${esc(inv.id)}">Share…</button>` : ''}
        <a class="btn" href="${esc(invWhatsApp(inv))}" target="_blank" rel="noopener">Send on WhatsApp</a>
        ${inv.mobile ? `<a class="btn" href="${esc(invSms(inv))}">Send as a text</a>` : ''}
        <button type="button" class="btn" data-action="copy-text" data-text="${esc(invMessage(inv))}">Copy message</button>
      </div></div>`;
  }
  function viewDriverInvites() {
    if (!invUi.data) { loadInvites(); return '<div class="view-header"><div><h1>Invite drivers</h1></div></div><div class="card"><p class="helptext">Loading\u2026</p></div>'; }
    const d = invUi.data; const cos = d.companies || []; const pre = invUi.prefill || {};
    const last = invUi.last;
    const list = (d.invites || []).filter((i) => invUi.filter === 'all' || (invUi.filter === 'waiting' ? i.status === 'sent' : invUi.filter === 'signed' ? !!i.driverId : true));
    const signed = (d.invites || []).filter((i) => i.driverId).length, waiting = (d.invites || []).filter((i) => i.status === 'sent').length;
    const statusPill_ = (i) => i.driverId ? statusPill(i.status) : `<span class="pill ${(INV_STATUS[i.status] || ['', ''])[1]}">${esc((INV_STATUS[i.status] || [i.status])[0])}</span>`;
    return `
      <div class="view-header"><div><h1>Invite drivers</h1><div class="sub">Send the driver sign-up form for your company. When they sign up, they show in Onboarding for you to check.</div></div></div>
      ${!cos.length ? '<div class="banner banner-warn"><strong>You aren\u2019t linked to a company yet</strong><span>Ask a Main Admin to add you to a company, then you can send its sign-up form.</span></div>' : `
      <div class="inv-grid">
        <form class="card inv-form" data-onsubmit="inv-send" novalidate>
          <h2>Send a sign-up form</h2>
          <div class="field"><label class="field-label" for="inv-co">Company</label>
            ${cos.length === 1 ? `<input type="hidden" name="companyId" value="${esc(cos[0].id)}"><div class="inv-co-fixed">${esc(cos[0].name)}</div>` : `<select id="inv-co" name="companyId" required><option value="">Choose the company</option>${cos.map((c) => `<option value="${esc(c.id)}" ${pre.companyId === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>`}</div>
          <div class="field"><label class="field-label" for="inv-name">Driver\u2019s name <span class="muted">(optional)</span></label><input id="inv-name" name="name" autocomplete="off" value="${esc(pre.name || '')}"></div>
          <div class="field-row">
            <div class="field"><label class="field-label" for="inv-mobile">Mobile</label><input id="inv-mobile" name="mobile" type="tel" inputmode="tel" autocomplete="off" placeholder="0412 345 678" value="${esc(pre.mobile || '')}"></div>
            <div class="field"><label class="field-label" for="inv-email">Email</label><input id="inv-email" name="email" type="email" autocomplete="off" placeholder="name@example.com" value="${esc(pre.email || '')}"></div>
          </div>
          <p class="helptext">With an email we send the form straight away. With a mobile you can send it on WhatsApp or as a text next. Their name, email and mobile are filled in for them.</p>
          <div class="modal-actions inv-actions"><button type="submit" class="btn btn-primary">Create sign-up form</button><button type="button" class="btn" data-action="inv-link-only">Just get a link</button></div>
          <p class="helptext inv-or">No details needed for <strong>Just get a link</strong>: copy it and send it yourself, in any app.</p>
        </form>
        <div class="card inv-result">
          ${last ? `<h2>${last.emailed ? `Emailed to ${esc(last.email)}` : 'Your sign-up link is ready'}</h2>
            <p class="helptext">For ${esc(last.companyName)}${last.name ? `, ${esc(last.name)}` : ''}. ${last.emailed ? 'You can also send it another way:' : 'Send it to the driver:'}</p>
            ${invShareHtml(last)}<p class="helptext">The link works for 30 days and only signs them up for ${esc(last.companyName)}.</p>`
          : `<h2>How it works</h2><ol class="inv-steps"><li>Choose the company and add the driver\u2019s mobile or email.</li><li>Send the form by email, WhatsApp or text.</li><li>The driver creates an account, fills in their details and uploads documents.</li><li>They show in Onboarding, marked as invited by you.</li></ol>`}
        </div>
      </div>`}
      <div class="inv-list-head"><h2>Sent forms</h2>
        <div class="seg">${[['all', `All ${(d.invites || []).length}`], ['waiting', `Not signed up ${waiting}`], ['signed', `Signed up ${signed}`]].map(([k, l]) => `<button type="button" aria-pressed="${invUi.filter === k}" data-action="inv-filter" data-f="${k}">${l}</button>`).join('')}</div></div>
      ${list.length ? `<div class="inv-list">${list.map((i) => `
        <div class="card inv-row">
          <div class="inv-row-main"><strong>${esc(i.driverName || i.name || i.email || i.mobile || 'Link to send yourself')}</strong>
            <span class="cell-sub">${esc([i.companyName, i.mobile, i.email].filter(Boolean).join(' \u00b7 '))}</span>
            <span class="cell-sub">Sent by ${esc(i.sentBy)} on ${esc(pdfDate(toDateStr(new Date(i.sentAt))))}${i.emailed ? ' \u00b7 emailed' : ''}</span></div>
          <div class="inv-row-side">${statusPill_(i)}
            <div class="inv-row-btns">${i.driverId ? `<button type="button" class="btn btn-sm" data-action="nav" data-route="driver-review/${esc(i.driverId)}">Open</button>` : ''}
            ${i.link ? `<button type="button" class="btn btn-sm" data-action="inv-share" data-id="${esc(i.id)}">Send again</button>` : ''}
            ${i.link && (isAdmin() || i.sentById === d.me) ? `<button type="button" class="btn btn-sm btn-ghost" data-action="inv-cancel" data-id="${esc(i.id)}">Cancel</button>` : ''}</div></div>
        </div>`).join('')}</div>` : '<div class="card"><p class="helptext">No sign-up forms sent yet.</p></div>'}`;
  }
  Object.assign(ACTIONS, {
    'inv-filter': (el) => { invUi.filter = el.dataset.f; renderView(); },
    'inv-native-share': async (el) => {
      const i = (invUi.last && invUi.last.id === el.dataset.id) ? invUi.last : (invUi.data.invites || []).find((x) => x.id === el.dataset.id);
      if (!i) return;
      try { await navigator.share({ title: `Driver sign-up for ${i.companyName}`, text: invMessage(i).replace(`: ${i.link}`, ':'), url: i.link }); } catch (e) {}
    },
    'inv-link-only': async (el) => {
      const form = el.closest('form'); const fd = new FormData(form);
      if (!fd.get('companyId')) { toast('Choose the company first.', 'err'); return; }
      el.disabled = true;
      try {
        const r = await hcFetch('/api/driver-invites', 'POST', { companyId: fd.get('companyId'), name: fd.get('name'), mobile: fd.get('mobile'), sendEmail: false });
        invUi.last = r; invUi.prefill = null; invUi.data.invites = [r, ...(invUi.data.invites || [])];
        let copied = false;
        try { await navigator.clipboard.writeText(r.link); copied = true; } catch (e) {}
        toast(copied ? 'Link copied. Paste it into any message to send it.' : 'Link ready. Press Copy link, then send it yourself.', 'ok');
        renderView();
      } catch (e) { toast(e.message, 'err'); el.disabled = false; }
    },
    'inv-share': (el) => {
      const i = (invUi.data.invites || []).find((x) => x.id === el.dataset.id); if (!i) return;
      openModal(`<div class="modal-head"><h3>Send the sign-up form again</h3><button data-action="modal-close" aria-label="Close">\u2715</button></div>
        <p class="helptext">${esc(i.companyName)}${i.name ? `, ${esc(i.name)}` : ''}</p>${invShareHtml(i)}
        <div class="modal-actions"><button class="btn btn-primary" data-action="modal-close">Done</button></div>`);
    },
    'inv-cancel': async (el) => {
      if (!await confirmDialog('Cancel this sign-up link? It will stop working.', { okLabel: 'Cancel link' })) return;
      try { await hcFetch(`/api/driver-invites/${encodeURIComponent(el.dataset.id)}`, 'DELETE'); toast('Link cancelled.', 'ok'); if (invUi.last && invUi.last.id === el.dataset.id) invUi.last = null; invUi.data = null; loadInvites(); }
      catch (e) { toast(e.message, 'err'); }
    },
    'hc-invite': (el) => {
      const c = (hiringUi.data.calls || []).find((x) => x.id === el.dataset.id); if (!c) return;
      invUi.prefill = { name: c.name || '', mobile: c.phone || '' }; invUi.last = null; closeModal(); setRoute('driver-invites');
    },
  });
  Object.assign(SUBMIT_HANDLERS, {
    'inv-send': async (form) => {
      const fd = new FormData(form);
      const body = { companyId: fd.get('companyId'), name: fd.get('name'), mobile: fd.get('mobile'), email: fd.get('email') };
      if (!body.companyId) throw new Error('Choose the company.');
      if (!String(body.mobile || '').trim() && !String(body.email || '').trim()) throw new Error('Add the driver\u2019s mobile or email so you can send the form.');
      const r = await hcFetch('/api/driver-invites', 'POST', body);
      invUi.last = r; invUi.prefill = null;
      toast(r.emailed ? `Sign-up form emailed to ${r.email}.` : 'Sign-up link ready. Send it on WhatsApp or as a text.', 'ok');
      invUi.data.invites = [r, ...(invUi.data.invites || [])];
      renderView();
    },
  });

  boot();
})();
