// Driver onboarding and document rules: the statuses a driver moves through,
// which documents are needed, and when a driver counts as compliant.
import type { AppEnv } from './env.js';

// ---- Driver statuses -------------------------------------------------------------
export const STATUSES = {
  registration_started: 'Registration Started',
  documents_pending: 'Documents Pending',
  registration_submitted: 'Registration Submitted',
  under_review: 'Under Review',
  info_required: 'Additional Information Required',
  rejected: 'Rejected',
  approved: 'Approved',
  suspended: 'Suspended',
  compliance_overdue: 'Expired / Compliance Overdue',
} as const;
export type Status = keyof typeof STATUSES;
export const statusLabel = (s: string) => (STATUSES as Record<string, string>)[s] || s;
/** Statuses where the driver may do delivery work. */
export const WORKING_STATUSES: Status[] = ['approved', 'compliance_overdue'];
/** Statuses where the driver can still change their application and press Submit. */
export const EDITABLE_STATUSES: Status[] = ['registration_started', 'documents_pending', 'info_required'];

// What a reviewer may do from each status.
export const ACTIONS: Record<string, { from: Status[]; to: Status; permission: string; needsNote?: boolean; label: string }> = {
  start_review: { from: ['registration_submitted'], to: 'under_review', permission: 'onboarding.review', label: 'Started review' },
  request_info: { from: ['registration_submitted', 'under_review', 'approved', 'compliance_overdue'], to: 'info_required', permission: 'onboarding.review', needsNote: true, label: 'Asked for more information' },
  approve: { from: ['registration_submitted', 'under_review', 'info_required', 'compliance_overdue', 'rejected'], to: 'approved', permission: 'onboarding.approve', label: 'Approved' },
  reject: { from: ['registration_submitted', 'under_review', 'info_required', 'documents_pending', 'registration_started'], to: 'rejected', permission: 'onboarding.approve', needsNote: true, label: 'Rejected' },
  suspend: { from: ['approved', 'compliance_overdue'], to: 'suspended', permission: 'onboarding.approve', needsNote: true, label: 'Suspended' },
  reinstate: { from: ['suspended'], to: 'approved', permission: 'onboarding.approve', label: 'Reinstated' },
};

// ---- Documents ---------------------------------------------------------------------
export type DocType = { key: string; label: string; required: boolean; expiry: 'required' | 'optional' | 'none'; help?: string };
export const DEFAULT_DOCUMENT_TYPES: DocType[] = [
  { key: 'drivers_licence', label: 'Driver\u2019s licence', required: true, expiry: 'required', help: 'Front and back, clearly readable.' },
  { key: 'vehicle_registration', label: 'Vehicle registration', required: true, expiry: 'required', help: 'Current registration certificate or renewal notice.' },
  { key: 'vehicle_insurance', label: 'Vehicle insurance', required: true, expiry: 'required', help: 'Certificate of currency showing the vehicle and policy dates.' },
  { key: 'identification', label: 'Identification', required: true, expiry: 'optional', help: 'Passport, proof of age card or other photo ID.' },
  { key: 'police_check', label: 'National police check', required: false, expiry: 'optional' },
  { key: 'other_certificate', label: 'Other certificate or compliance document', required: false, expiry: 'optional' },
];
export const DOC_STATUSES = ['pending', 'approved', 'rejected', 'expired', 'replaced'] as const;

export type ComplianceSettings = {
  documentTypes: DocType[];
  reminderDays: number[];      // days before expiry to remind (0 = on the day)
  overdueEveryDays: number;    // after expiry, remind again every N days
  registrationOpen: boolean;   // self-registration switched on at all
  blockOverdueDrivers: boolean;// expired documents stop a driver from starting work
};

export async function complianceSettings(env: AppEnv): Promise<ComplianceSettings> {
  const c = (await env.store.get('settings', 'config'))?.data?.compliance || {};
  const types: DocType[] = Array.isArray(c.documentTypes) && c.documentTypes.length
    ? c.documentTypes.filter((t: any) => t && /^[a-z0-9_]{2,40}$/.test(String(t.key))).map((t: any) => ({
      key: String(t.key), label: String(t.label || t.key).slice(0, 80), required: !!t.required,
      expiry: ['required', 'optional', 'none'].includes(t.expiry) ? t.expiry : 'optional', help: t.help ? String(t.help).slice(0, 200) : undefined,
    }))
    : DEFAULT_DOCUMENT_TYPES;
  const days = Array.isArray(c.reminderDays) ? c.reminderDays.map(Number).filter((n: number) => Number.isInteger(n) && n >= 0 && n <= 365) : [];
  return {
    documentTypes: types,
    reminderDays: days.length ? ([...new Set(days)] as number[]).sort((a, b) => b - a) : [60, 30, 14, 7, 0],
    overdueEveryDays: Math.min(60, Math.max(1, Number(c.overdueEveryDays) || 7)),
    registrationOpen: c.registrationOpen !== false,
    blockOverdueDrivers: c.blockOverdueDrivers !== false,
  };
}

// ---- Profile completeness ------------------------------------------------------------
export const PROFILE_SECTIONS = {
  personal: ['firstName', 'lastName', 'dateOfBirth'],
  contact: ['mobile', 'email', 'address.line1', 'address.suburb', 'address.state', 'address.postcode'],
  vehicle: ['vehicle.type', 'vehicle.rego', 'vehicle.make', 'vehicle.model'],
  emergency: ['emergencyContact.name', 'emergencyContact.relationship', 'emergencyContact.phone'],
} as const;
const get = (o: any, path: string) => path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), o);

export function missingProfile(driver: any) {
  const out: Record<string, string[]> = {};
  for (const [section, fields] of Object.entries(PROFILE_SECTIONS)) {
    const miss = fields.filter((f) => !String(get(driver, f) ?? '').trim());
    if (miss.length) out[section] = miss;
  }
  return out;
}

/** The current (newest, not replaced) document of each type for a driver. */
export function currentDocs(docs: Array<{ id: string; data: any }>) {
  const byType = new Map<string, { id: string; data: any }>();
  for (const d of docs) {
    if (d.data.status === 'replaced' || d.data.deleted) continue;
    const prev = byType.get(d.data.type);
    if (!prev || String(d.data.uploadedAt) > String(prev.data.uploadedAt)) byType.set(d.data.type, d);
  }
  return byType;
}

export function isExpiredDoc(doc: any, today: string) {
  return !!doc?.expiryDate && String(doc.expiryDate) < today;
}

export type Readiness = {
  profileMissing: Record<string, string[]>;
  docsMissing: string[];        // required types with no document
  docsRejected: string[];       // required types whose current document was rejected
  docsExpired: string[];        // required types whose current document has expired
  docsPendingReview: string[];  // types waiting for a reviewer
  allRequiredApproved: boolean;
  canSubmit: boolean;
  percent: number;              // for the progress bar
};

/** A still-valid approved document of this type (an older one counts until its replacement is approved). */
export function validApproved(docs: Array<{ id: string; data: any }>, type: string, today: string) {
  return docs.filter((d) => d.data.type === type && !d.data.deleted && d.data.status === 'approved' && !isExpiredDoc(d.data, today))
    .sort((a, b) => String(b.data.uploadedAt).localeCompare(String(a.data.uploadedAt)))[0] || null;
}

export function readiness(driver: any, docs: Array<{ id: string; data: any }>, settings: ComplianceSettings, today: string): Readiness {
  const profileMissing = missingProfile(driver);
  const current = currentDocs(docs);
  const required = settings.documentTypes.filter((t) => t.required);
  const docsMissing: string[] = [], docsRejected: string[] = [], docsExpired: string[] = [], docsPendingReview: string[] = [];
  let approvedCount = 0;
  for (const t of required) {
    const newest = current.get(t.key);
    if (newest && newest.data.status === 'pending') docsPendingReview.push(t.key);
    if (validApproved(docs, t.key, today)) { approvedCount++; continue; }
    if (!newest) { docsMissing.push(t.key); continue; }
    if (newest.data.status === 'rejected') docsRejected.push(t.key);
    else if (isExpiredDoc(newest.data, today) || newest.data.status === 'expired') docsExpired.push(t.key);
  }
  for (const [k, d] of current) if (!required.some((t) => t.key === k) && d.data.status === 'pending') docsPendingReview.push(k);
  const sectionCount = Object.keys(PROFILE_SECTIONS).length;
  const sectionsDone = sectionCount - Object.keys(profileMissing).length;
  const docsDone = required.length - docsMissing.length - docsRejected.length - docsExpired.length;
  const total = sectionCount + required.length;
  const percent = Math.round(((sectionsDone + Math.max(0, docsDone)) / Math.max(1, total)) * 100);
  return {
    profileMissing, docsMissing, docsRejected, docsExpired, docsPendingReview,
    allRequiredApproved: approvedCount === required.length,
    canSubmit: !Object.keys(profileMissing).length && !docsMissing.length && !docsRejected.length && !docsExpired.length,
    percent,
  };
}

/** Status while the driver is still filling in their application. */
export function draftStatus(r: Readiness): Status {
  return Object.keys(r.profileMissing).length ? 'registration_started' : 'documents_pending';
}

// ---- Uploaded files -------------------------------------------------------------------
export const MAX_DOC_BYTES = 10 * 1024 * 1024;
/** Works out the real file type from its first bytes (never trusts the name or browser). */
export function sniffFile(b: Uint8Array): { mime: string; ext: string } | null {
  const s = (i: number, str: string) => [...str].every((c, k) => b[i + k] === c.charCodeAt(0));
  if (b.length >= 5 && s(0, '%PDF-')) return { mime: 'application/pdf', ext: 'pdf' };
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (b.length >= 8 && b[0] === 0x89 && s(1, 'PNG') && b[4] === 0x0d && b[5] === 0x0a) return { mime: 'image/png', ext: 'png' };
  if (b.length >= 12 && s(0, 'RIFF') && s(8, 'WEBP')) return { mime: 'image/webp', ext: 'webp' };
  if (b.length >= 12 && s(4, 'ftyp') && ['heic', 'heix', 'mif1', 'msf1', 'heis', 'hevc'].some((t) => s(8, t))) return { mime: 'image/heic', ext: 'heic' };
  return null;
}
/** PDFs that run scripts or open other files are refused. */
export function pdfLooksActive(b: Uint8Array) {
  const text = Buffer.from(b.subarray(0, Math.min(b.length, 4 * 1024 * 1024))).toString('latin1');
  return /\/(JavaScript|JS|Launch|EmbeddedFile|RichMedia|XFA)\b/.test(text);
}
export function safeFileName(name: string, ext: string) {
  const base = String(name || 'document').replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[^A-Za-z0-9 ._-]+/g, '').replace(/\s+/g, '-').slice(0, 60) || 'document';
  return `${base}.${ext}`;
}
