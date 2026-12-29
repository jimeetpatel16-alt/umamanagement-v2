// Who can see and change what. Every rule here is enforced on the server for
// every request - the website only hides what a user can't use.
//
// Roles, highest first (names shown in the app in brackets)
//   admin         [Main Admin] Several can exist. Optional limits via adminPermissions.
//   subadmin      [Admin] Sees and manages ONLY the companies assigned to them,
//                 and those companies' drivers, documents and records.
//   subcontractor [Sub-contractor] Read-only view of their companies' drivers,
//                 documents, records and driver pay. Never charges. Uses the same
//                 company scoping as an Admin, with a fixed set of view-only permissions.
//   manager       [Manager] Sees everything except the change history; manages day-to-day work.
//   staff         [Staff] Only the pages an admin ticks for them (Settings → Access).
//   payments      [Payments] Only the payment sheets shared with them (routes-payments.ts).
//   support       [Customer service] Logs hiring calls with possible drivers and labour (routes-hiring.ts).
//   driver        [Driver] Their own profile, documents, routes and submissions.
//   labour        [Labour] Their own shifts and clock-in logs.
import type { AppEnv } from './env.js';

export type Account = {
  id: string;
  name: string;
  mobile: string;
  email: string;
  username: string;
  role: string;
  active: boolean;
  driverId?: string | null;
  labourId?: string | null;
  companyId?: string | null;
  pages?: string[] | null;
  companyIds: string[];
  permissions: string[];
  adminPermissions: string[];
  subcontractorName: string;
  /** The role as saved. Differs from `role` only for a Sub-contractor, who is checked as a scoped 'subadmin'. */
  kind: string;
};

export const ELEVATED_ROLES = ['admin', 'subadmin', 'subcontractor', 'manager', 'staff', 'payments', 'support'];
export const ALL_ROLES = ['admin', 'subadmin', 'subcontractor', 'manager', 'staff', 'payments', 'support', 'driver', 'labour'];
/** Roles that are limited to the companies assigned to them. */
export const COMPANY_SCOPED_ROLES = ['subadmin', 'subcontractor'];
export const isElevated = (a: { role: string }) => ELEVATED_ROLES.includes(a.role);

// Sub-Admin permissions (main admin ticks these per sub-admin)
export const SUBADMIN_PERMISSIONS: Record<string, string> = {
  'drivers.view': 'See drivers in their companies',
  'drivers.manage': 'Add and edit drivers',
  'onboarding.review': 'Review driver applications and ask for more information',
  'onboarding.approve': 'Approve, reject or suspend drivers',
  'documents.review': 'Approve or reject driver documents',
  'records.manage': 'Daily entry, records and driver submissions',
  'logins.manage': 'Create driver app logins',
  'companies.edit': 'Edit their companies\u2019 contact details',
  'reports.view': 'See reports and export them',
  'records.view': 'See daily records and driver pay (read only)',
};
// What a Sub-contractor can do: look, never change.
export const SUBCONTRACTOR_PERMISSIONS = ['drivers.view', 'records.view', 'reports.view'];
export const SUBADMIN_DEFAULT_PERMISSIONS = Object.keys(SUBADMIN_PERMISSIONS).filter((p) => p !== 'companies.edit');

// Main Admin permissions
export const ADMIN_PERMISSIONS: Record<string, string> = {
  'users.manage': 'Create and change user accounts and access',
  'settings.manage': 'Change business settings',
  'finance.view': 'See bank details, invoices and pay rates',
};
export const ADMIN_DEFAULT_PERMISSIONS = Object.keys(ADMIN_PERMISSIONS);

export function safeAccount(id: string, data: any): Account {
  const kind = String(data?.role || 'staff').trim().toLowerCase();
  const role = kind === 'subcontractor' ? 'subadmin' : kind;
  const list = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x)) : []);
  return {
    id, role, kind,
    name: String(data?.name || 'User'),
    mobile: String(data?.mobile || ''),
    email: String(data?.email || '').trim().toLowerCase(),
    username: String(data?.username || '').trim().toLowerCase(),
    active: data?.active !== false && data?.active !== 0,
    driverId: data?.driverId || null,
    labourId: data?.labourId || null,
    companyId: data?.companyId || null,
    pages: Array.isArray(data?.pages) ? data.pages.map(String) : null,
    companyIds: role === 'subadmin' ? list(data?.companyIds) : [],
    permissions: kind === 'subcontractor' ? SUBCONTRACTOR_PERMISSIONS.slice()
      : role === 'subadmin' ? (Array.isArray(data?.permissions) ? list(data.permissions).filter((p) => p in SUBADMIN_PERMISSIONS) : SUBADMIN_DEFAULT_PERMISSIONS) : [],
    adminPermissions: role === 'admin' ? (Array.isArray(data?.adminPermissions) ? list(data.adminPermissions).filter((p) => p in ADMIN_PERMISSIONS) : ADMIN_DEFAULT_PERMISSIONS) : [],
    subcontractorName: String(data?.subcontractorName || ''),
  };
}

export const can = (a: Account, permission: string) =>
  a.role === 'subadmin' ? a.permissions.includes(permission) : a.role === 'admin' ? (permission in ADMIN_PERMISSIONS ? a.adminPermissions.includes(permission) : true) : false;

// Staff page access (unchanged from the original app)
export const STAFF_PAGES = ['dashboard', 'entry', 'records', 'drivers', 'companies', 'labour', 'rate-cards', 'labour-shifts', 'summary', 'payments',
  'driver-submissions', 'delivery-blocks', 'driver-assignments', 'driver-performance', 'routes', 'labour-logs', 'invoices', 'export'];
export const STAFF_DEFAULT_PAGES = ['dashboard', 'entry', 'records'];
const STAFF_BASE_READ = ['settings', 'drivers', 'companies', 'days', 'rateCards', 'deliveryBlocks'];
const STAFF_PAGE_READ: Record<string, string[]> = {
  dashboard: ['driverSubmissions', 'labourLogs', 'labourShifts', 'labour'], entry: [], records: [], drivers: ['driverDocuments'], companies: ['labour'],
  labour: ['labour', 'labourShifts'], 'rate-cards': [], 'labour-shifts': ['labourShifts', 'labour'], summary: ['driverSubmissions', 'driverAssignments'], payments: [],
  'driver-submissions': ['driverSubmissions', 'driverAssignments'], 'delivery-blocks': ['driverAssignments'], 'driver-assignments': ['driverAssignments'],
  'driver-performance': ['driverSubmissions', 'driverAssignments'], routes: ['routes', 'routePhotos'], 'labour-logs': ['labourLogs', 'labour', 'labourShifts'],
  invoices: ['invoices', 'labourShifts', 'labourLogs', 'labour'], export: ['labourShifts', 'labourLogs', 'labour', 'driverSubmissions'],
};
const STAFF_PAGE_WRITE: Record<string, string[]> = {
  entry: ['days', 'drivers'], records: ['days', 'drivers'], drivers: ['drivers'], companies: ['companies'], labour: ['labour', 'labourShifts'], 'rate-cards': ['rateCards'],
  'labour-shifts': ['labourShifts'], summary: ['days', 'driverSubmissions'], payments: ['days', 'drivers'], 'driver-submissions': ['driverSubmissions', 'days'],
  'delivery-blocks': ['deliveryBlocks', 'driverAssignments'], 'driver-assignments': ['driverAssignments'], routes: ['routes', 'routePhotos'], 'labour-logs': ['labourLogs'], invoices: ['invoices', 'labourLogs', 'days'],
};
export const STAFF_SETTINGS_KEYS = ['nextPaymentNumber', 'nextLabourNumber', 'nextInvoiceNumber'];
export const BANK_SETTINGS = /bank|bsb|account|abn|tfn/i;

// Pages that were folded into another one; old saved access lists still work.
const MERGED_PAGES: Record<string, string> = { payments: 'records', 'driver-assignments': 'delivery-blocks', 'driver-performance': 'summary' };
export function staffPages(account: Account) {
  if (!account.pages) return STAFF_DEFAULT_PAGES;
  const pages = account.pages.filter((p) => STAFF_PAGES.includes(p));
  return [...new Set([...pages, ...pages.map((p) => MERGED_PAGES[p]).filter(Boolean)])];
}
export function staffCanRead(account: Account, collection: string) {
  if (STAFF_BASE_READ.includes(collection)) return true;
  return staffPages(account).some((p) => (STAFF_PAGE_READ[p] || []).includes(collection) || (STAFF_PAGE_WRITE[p] || []).includes(collection));
}
export function staffCanWrite(account: Account, collection: string) {
  return staffPages(account).some((p) => (STAFF_PAGE_WRITE[p] || []).includes(collection));
}

// Sub-Admin scope: the companies and drivers they may see
export type Scope = { companyIds: Set<string>; companyNames: Set<string>; driverIds: Set<string>; driverNames: Set<string> };
const norm = (v: unknown) => String(v ?? '').trim().toLowerCase();

export async function subadminScope(env: AppEnv, account: Account): Promise<Scope> {
  const companyIds = new Set(account.companyIds);
  const companies = (await env.store.list('companies')).filter((c) => companyIds.has(c.id));
  const drivers = (await env.store.list('drivers')).filter((d) => driverCompanyIds(d.data).some((id) => companyIds.has(id)));
  return {
    companyIds,
    companyNames: new Set(companies.map((c) => norm(c.data?.name)).filter(Boolean)),
    driverIds: new Set(drivers.map((d) => d.id)),
    driverNames: new Set(drivers.map((d) => norm(d.data?.name)).filter(Boolean)),
  };
}

export function driverCompanyIds(driver: any): string[] {
  return Array.isArray(driver?.companyIds) ? driver.companyIds.map(String) : [];
}

/** A daily record belongs to one of the admin's companies. */
export function recordInScope(rec: any, scope: Scope) {
  if (rec?.companyId && scope.companyIds.has(String(rec.companyId))) return true;
  return scope.companyNames.has(norm(rec?.companyName));
}
export function companyRefInScope(data: any, scope: Scope) {
  if (data?.companyId && scope.companyIds.has(String(data.companyId))) return true;
  if (data?.companyName && scope.companyNames.has(norm(data.companyName))) return true;
  return false;
}

/** Collections a admin may read at all, and what they see in each. */
export function subadminVisible(collection: string, row: { id: string; data: any }, account: Account, scope: Scope): boolean {
  const d = row.data || {};
  switch (collection) {
    case 'companies': return scope.companyIds.has(row.id);
    case 'drivers': return can(account, 'drivers.view') && scope.driverIds.has(row.id);
    case 'days': return (can(account, 'records.manage') || can(account, 'records.view')) && Array.isArray(d.records) && d.records.some((r: any) => recordInScope(r, scope));
    case 'driverSubmissions': return (can(account, 'records.manage') || can(account, 'records.view')) && (companyRefInScope(d, scope) || (!d.companyId && !d.companyName && scope.driverIds.has(String(d.driverId))));
    case 'deliveryBlocks': return companyRefInScope(d, scope);
    case 'driverAssignments': return scope.driverIds.has(String(d.driverId)) && (!d.companyId || scope.companyIds.has(String(d.companyId)));
    case 'routes': case 'routePhotos': return scope.driverIds.has(String(d.driverId));
    case 'driverDocuments': return scope.driverIds.has(String(d.driverId));
    case 'staff': return row.id === account.id || (String(d.role).toLowerCase() === 'driver' && scope.driverIds.has(String(d.driverId)));
    case 'settings': return true; // trimmed by publicView
    default: return false;
  }
}

/** What a admin sees inside a visible document (other companies' records removed). */
export function subadminView(collection: string, data: any, scope: Scope) {
  if (collection === 'days' && Array.isArray(data?.records)) return { ...data, records: data.records.filter((r: any) => recordInScope(r, scope)) };
  if (collection === 'drivers') return { ...data, companyIds: driverCompanyIds(data).filter((id) => scope.companyIds.has(id)) };
  return data;
}

// Fields a sub-admin may change on their own companies (never rates or status).
export const SUBADMIN_COMPANY_FIELDS = ['contactPerson', 'contactName', 'email', 'phone', 'address', 'siteAddress', 'notes', 'registrationOpen'];
