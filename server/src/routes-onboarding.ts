// Driver self-registration, the onboarding application, document uploads and
// the review / approval workflow. Every check is done here on the server.
import type { AppEnv } from './env.js';
import { sendEmail } from './email.js';
import { randomUUID, createHash } from 'node:crypto';
import { Account, can, driverCompanyIds, safeAccount, subadminScope } from './access.js';
import {
  bumpTicket, clientIp, createSession, currentAccount, fail, issueTicket, json, jsonBody, normalizeMobile, normEmail, readTicket, syncAuthFromProfile,
} from './auth.js';
import { logActivity } from './activity.js';
import { passwordProblem, RateLimiter } from './security/policy.js';
import { randomDigits, sha256, randomToken } from './security/crypto.js';
import {
  ACTIONS, EDITABLE_STATUSES, MAX_DOC_BYTES, STATUSES, Status, complianceSettings, currentDocs, draftStatus, isExpiredDoc, pdfLooksActive,
  readiness, safeFileName, sniffFile, statusLabel, validApproved, WORKING_STATUSES,
} from './compliance.js';
import { driverRecipients, notify, recipientsFor } from './notify.js';

export const DOCS = 'driverDocuments';
export const historyCollection = (driverId: string) => `driverHistory#${driverId}`;
const VERIFY = '_verify';
import { localToday } from './jobs.js';
import { findInvite, inviteUsed } from './routes-invites.js';
const today = (env: AppEnv) => localToday(env);
const uid = () => randomUUID();
const registerLimiter = new RateLimiter(8, 60 * 60_000);
const verifyLimiter = new RateLimiter(10, 60 * 60_000);
const AU_STATES = ['NSW', 'VIC', 'QLD', 'WA', 'SA', 'TAS', 'ACT', 'NT'];
const VEHICLE_TYPES = ['Car', 'Van', 'Ute', 'Truck', 'Motorbike', 'Bicycle', 'Other'];

// helpers
async function addHistory(env: AppEnv, driverId: string, actor: Partial<Account> | null, entry: { kind: string; from?: string; to?: string; note?: string; documentId?: string; docType?: string; summary: string }) {
  const at = env.clock().toISOString();
  await env.store.put(historyCollection(driverId), `${at}_${uid().slice(0, 8)}`, {
    at, byId: actor?.id || '', byName: actor?.name || 'System', byRole: actor?.role || 'system', ...entry,
  }, { createdAt: at });
}

async function driverDocs(env: AppEnv, driverId: string) {
  return (await env.store.list(DOCS)).filter((d) => d.data.driverId === driverId && !d.data.deleted);
}

function publicDoc(d: { id: string; data: any }, settingsTypes: any[]) {
  const t = settingsTypes.find((x) => x.key === d.data.type);
  const { fileKey, sha256: _h, ...rest } = d.data;
  return { id: d.id, ...rest, label: t?.label || d.data.label || d.data.type };
}

async function setStatus(env: AppEnv, driverId: string, driver: any, to: Status, actor: Partial<Account> | null, note = '', extra: Record<string, unknown> = {}) {
  const from = driver.onboardingStatus || 'registration_started';
  const next = { ...driver, ...extra, onboardingStatus: to, statusChangedAt: env.clock().toISOString() };
  if (to === 'approved') { next.approvedAt = env.clock().toISOString(); next.approvedBy = actor?.name || ''; next.active = true; }
  if (to === 'info_required') next.infoRequest = { message: note, at: env.clock().toISOString(), by: actor?.name || '' };
  if (to === 'rejected' || to === 'suspended') next.statusReason = note;
  await env.store.put('drivers', driverId, next);
  if (from !== to) await addHistory(env, driverId, actor, { kind: 'status', from, to, note, summary: `${statusLabel(from)} → ${statusLabel(to)}${note ? `: ${note}` : ''}` });
  return next;
}

/** Can this account see / act on this driver? */
async function driverAccess(env: AppEnv, account: Account, driverId: string) {
  if (['admin', 'manager'].includes(account.role)) return true;
  if (account.role === 'driver') return account.driverId === driverId;
  if (account.role === 'subadmin') return (await subadminScope(env, account)).driverIds.has(driverId);
  if (account.role === 'staff') return Array.isArray(account.pages) && account.pages.includes('drivers');
  return false;
}
function reviewerCan(account: Account, permission: string) {
  if (['admin', 'manager'].includes(account.role)) return true;
  if (account.role === 'subadmin') return can(account, permission);
  return false;
}

/** Re-check an approved driver's documents (expired ones make them overdue; fixing them restores approval). */
// A required document that has expired (with no valid approved replacement) makes
// the driver overdue. Missing documents don't: drivers added by an admin keep
// working and show up as "awaiting documents" instead.
export async function recheckCompliance(env: AppEnv, driverId: string, actor: Partial<Account> | null, docs?: Array<{ id: string; data: any }>, settingsIn?: Awaited<ReturnType<typeof complianceSettings>>) {
  const driver = (await env.store.get('drivers', driverId))?.data;
  if (!driver || !['approved', 'compliance_overdue'].includes(driver.onboardingStatus)) return driver;
  const settings = settingsIn || await complianceSettings(env);
  const r = readiness(driver, docs || await driverDocs(env, driverId), settings, today(env));
  const overdue = r.docsExpired.length > 0;
  if (overdue && driver.onboardingStatus === 'approved') {
    const names = r.docsExpired.map((k) => settings.documentTypes.find((t) => t.key === k)?.label || k).join(', ');
    return setStatus(env, driverId, driver, 'compliance_overdue', actor, `Expired: ${names}`);
  }
  if (!overdue && driver.onboardingStatus === 'compliance_overdue') {
    return setStatus(env, driverId, driver, 'approved', actor, 'All required documents are valid again');
  }
  return driver;
}

// profile fields a driver can fill in
const str = (v: unknown, n = 120) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
function validateProfile(section: string, data: any): { value?: Record<string, unknown>; error?: string } {
  if (!data || typeof data !== 'object') return { error: 'Missing details.' };
  if (section === 'personal') {
    const firstName = str(data.firstName, 60), lastName = str(data.lastName, 60), dateOfBirth = str(data.dateOfBirth, 10);
    if (!firstName || !lastName) return { error: 'Enter your first and last name.' };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth)) return { error: 'Enter your date of birth.' };
    const age = (Date.now() - Date.parse(dateOfBirth)) / (365.25 * 86400_000);
    if (!(age >= 16 && age < 100)) return { error: 'Check your date of birth.' };
    return { value: { firstName, lastName, dateOfBirth, licenceNumber: str(data.licenceNumber, 30), licenceState: AU_STATES.includes(str(data.licenceState, 3).toUpperCase()) ? str(data.licenceState, 3).toUpperCase() : '', abn: str(data.abn, 14).replace(/[^\d ]/g, '') } };
  }
  if (section === 'contact') {
    const mobile = normalizeMobile(data.mobile), email = normEmail(data.email);
    if (mobile.length < 8 || mobile.length > 15) return { error: 'Enter a valid mobile number.' };
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { error: 'Enter a valid email address.' };
    const a = data.address || {};
    const address = { line1: str(a.line1), line2: str(a.line2), suburb: str(a.suburb, 60), state: str(a.state, 3).toUpperCase(), postcode: str(a.postcode, 4) };
    if (!address.line1 || !address.suburb) return { error: 'Enter your street address and suburb.' };
    if (!AU_STATES.includes(address.state)) return { error: 'Choose your state.' };
    if (!/^\d{4}$/.test(address.postcode)) return { error: 'Postcodes have 4 digits.' };
    return { value: { mobile, email, address } };
  }
  if (section === 'vehicle') {
    const v = data.vehicle || data;
    const vehicle = { type: VEHICLE_TYPES.includes(str(v.type, 20)) ? str(v.type, 20) : '', rego: str(v.rego, 10).toUpperCase().replace(/[^A-Z0-9]/g, ''), regoState: AU_STATES.includes(str(v.regoState, 3).toUpperCase()) ? str(v.regoState, 3).toUpperCase() : '', make: str(v.make, 40), model: str(v.model, 40), year: str(v.year, 4).replace(/\D/g, ''), colour: str(v.colour, 30) };
    if (!vehicle.type) return { error: 'Choose your vehicle type.' };
    if (vehicle.rego.length < 2) return { error: 'Enter the registration number.' };
    if (!vehicle.make || !vehicle.model) return { error: 'Enter the make and model.' };
    if (vehicle.year && (Number(vehicle.year) < 1980 || Number(vehicle.year) > new Date().getFullYear() + 1)) return { error: 'Check the vehicle year.' };
    return { value: { vehicle, vehicleType: ['Car', 'Van'].includes(vehicle.type) ? vehicle.type : 'Other' } };
  }
  if (section === 'emergency') {
    const e = data.emergencyContact || data;
    const emergencyContact = { name: str(e.name, 80), relationship: str(e.relationship, 40), phone: normalizeMobile(e.phone) };
    if (!emergencyContact.name || !emergencyContact.relationship) return { error: 'Enter your emergency contact\u2019s name and relationship.' };
    if (emergencyContact.phone.length < 8) return { error: 'Enter a valid phone number for your emergency contact.' };
    return { value: { emergencyContact } };
  }
  return { error: 'Unknown section.' };
}

export async function sendVerifyCode(env: AppEnv, staffId: string, profile: any) {
  const code = randomDigits(6);
  await env.store.put(VERIFY, staffId, { codeHash: sha256(code), attempts: 0 }, { expiresAt: Math.floor(env.clock().getTime() / 1000) + 30 * 60 });
  await sendEmail(env, profile.email, 'Your verification code for The Big Box Group', {
    preheader: `Your code is ${code}.`,
    greeting: `Hi ${String(profile.name || '').split(' ')[0] || 'there'},`,
    heading: 'Confirm your email',
    intro: ['Thanks for registering to drive with The Big Box Group. Enter this code to confirm your email and carry on with your application.'],
    code, codeNote: 'It works for 30 minutes.',
    note: 'Didn\u2019t create an account? You can ignore this email.',
  });
}

function companyJoin(c: { id: string; data: any }) { return { id: c.id, name: String(c.data?.name || '') }; }

// routes
export async function onboardingRoutes(request: Request, env: AppEnv, path: string, method: string): Promise<Response | null> {
  if (!/^\/api\/(register|onboarding|documents)(\/|$)/.test(path)) return null;
  const settings = await complianceSettings(env);

  // public: who can register
  if (path === '/api/register/options' && method === 'GET') {
    const code = String(new URL(request.url).searchParams.get('code') || '').trim();
    const inv = await findInvite(env, new URL(request.url).searchParams.get('invite'));
    if (inv) return json({ open: true, companies: [companyJoin(inv.company)], viaCode: false, viaInvite: true, invitedBy: inv.data.sentBy, prefill: { name: inv.data.name, email: inv.data.email, mobile: inv.data.mobile },
      documentTypes: settings.documentTypes.map((t) => ({ key: t.key, label: t.label, required: t.required })) });
    if (new URL(request.url).searchParams.get('invite')) return json({ open: false, companies: [], inviteInvalid: true });
    const companies = (await env.store.list('companies')).filter((c) => c.data?.active !== false && (c.data?.type || 'delivery') !== 'labour');
    const byCode = code ? companies.find((c) => c.data?.joinCode && c.data.joinCode === code) : null;
    const open = settings.registrationOpen ? companies.filter((c) => c.data?.registrationOpen) : [];
    return json({
      open: settings.registrationOpen && (open.length > 0 || !!byCode),
      companies: byCode ? [companyJoin(byCode)] : open.map(companyJoin),
      viaCode: !!byCode,
      documentTypes: settings.documentTypes.map((t) => ({ key: t.key, label: t.label, required: t.required })),
    });
  }

  if (path === '/api/register' && method === 'POST') {
    const body = await jsonBody(request);
    const invite = body?.invite ? await findInvite(env, body.invite) : null;
    if (body?.invite && !invite) return fail('This sign-up link has expired or was cancelled. Ask the person who sent it for a new one.', 410);
    if (!settings.registrationOpen && !invite) return fail('Driver registration is closed at the moment.', 403);
    if (!registerLimiter.take(`reg:${clientIp(request)}`)) return fail('Too many registrations from this connection. Try again later.', 429);
    const name = str(body?.name, 80), email = normEmail(body?.email), mobile = normalizeMobile(body?.mobile), password = String(body?.password || '');
    if (!name || name.split(' ').length < 2) return fail('Enter your full name (first and last name).');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail('Enter a valid email address. We\u2019ll send a code to it.');
    if (mobile.length < 8 || mobile.length > 15) return fail('Enter a valid mobile number.');
    if (body?.consent !== true) return fail('Please agree to your details and documents being stored for onboarding.');
    const problem = passwordProblem(password, [name, ...name.split(' '), mobile, email.split('@')[0]]);
    if (problem) return fail(problem);
    const companies = (await env.store.list('companies')).filter((c) => c.data?.active !== false);
    const code = String(body?.joinCode || '').trim();
    const company = invite ? invite.company : code ? companies.find((c) => c.data?.joinCode === code) : companies.find((c) => c.id === String(body?.companyId || '') && c.data?.registrationOpen);
    if (!company) return fail('Choose the company you\u2019re joining.');
    const auths = await env.store.list('_auth');
    if (auths.some((a) => a.data.email === email) || auths.some((a) => a.data.mobileNorm === mobile && a.data.active === 1)) {
      return fail('An account with this email or mobile already exists. Sign in instead, or use "Forgot password".', 409);
    }
    const driverId = uid(), staffId = uid(), at = env.clock().toISOString();
    const [firstName, ...rest] = name.split(' ');
    const driver = { name, firstName, lastName: rest.join(' '), email, mobile, companyIds: [company.id], onboardingStatus: 'registration_started', selfRegistered: true, active: true, vehicleType: 'Car', createdAt: at,
      ...(invite ? { invitedBy: invite.data.sentBy, invitedById: invite.data.sentById, inviteId: invite.id } : {}) };
    const profile = { name, email, mobile, role: 'driver', driverId, active: true, emailVerified: false, createdAt: at };
    await env.store.put('drivers', driverId, driver, { createdAt: at });
    await env.store.put('staff', staffId, profile, { createdAt: at });
    await syncAuthFromProfile(env, staffId, profile, { password }, at);
    await addHistory(env, driverId, { id: staffId, name, role: 'driver' }, { kind: 'status', to: 'registration_started', summary: `Registered for ${company.data.name}${invite ? ` (invited by ${invite.data.sentBy})` : ''}` });
    if (invite) await inviteUsed(env, invite.id, driverId);
    await logActivity(env, { id: staffId, name, role: 'driver' }, { action: 'register', entity: 'drivers', entityId: driverId, driverId, summary: `${name} registered as a driver for ${company.data.name}`, companyIds: [company.id], ip: clientIp(request) });
    await sendVerifyCode(env, staffId, profile);
    return json({ verify: true, ticket: await issueTicket(env, staffId, 'verify', 60 * 60), email }, 201);
  }

  if (path === '/api/register/verify' && method === 'POST') {
    const body = await jsonBody(request);
    const t = await readTicket(env, body?.ticket, ['verify']);
    if (!t) return fail('This code has expired. Sign in again to get a new one.', 401, { restart: true });
    if (!verifyLimiter.take(`v:${t.staffId}`)) return fail('Too many attempts. Wait a while and try again.', 429);
    const v = await env.store.get(VERIFY, t.staffId);
    const code = String(body?.code || '').replace(/\D/g, '');
    if (!v || v.data.codeHash !== sha256(code)) {
      const more = await bumpTicket(env, t, 6);
      return fail(more ? 'That code is not right. Check the email and try again.' : 'Too many wrong codes. Sign in again to get a new code.', 401, more ? {} : { restart: true });
    }
    await env.store.delete(VERIFY, t.staffId);
    const sdoc = await env.store.get('staff', t.staffId);
    if (!sdoc) return fail('Account not found.', 404);
    const profile = { ...sdoc.data, emailVerified: true };
    await env.store.put('staff', t.staffId, profile);
    const driver = profile.driverId ? (await env.store.get('drivers', profile.driverId))?.data : null;
    if (driver) {
      await env.store.put('drivers', profile.driverId, { ...driver, emailVerified: true });
      const companies = driverCompanyIds(driver);
      const names = (await env.store.list('companies')).filter((c) => companies.includes(c.id)).map((c) => c.data.name).join(', ');
      await notify(env, await recipientsFor(env, { companyIds: companies, permission: 'onboarding.review' }), {
        type: 'driver_registered', title: `New driver registered: ${profile.name}`, body: `${profile.name} registered to drive for ${names}. They still need to complete their profile and upload documents.`,
        link: `driver-review/${profile.driverId}`, driverId: profile.driverId, companyIds: companies,
      });
    }
    await env.store.delete('_tickets', t.id);
    return createSession(request, env, safeAccount(t.staffId, profile));
  }

  if (path === '/api/register/resend' && method === 'POST') {
    const body = await jsonBody(request);
    const t = await readTicket(env, body?.ticket, ['verify']);
    if (!t) return fail('This sign-up has expired. Sign in again to get a new code.', 401, { restart: true });
    if (!verifyLimiter.take(`resend:${t.staffId}`)) return fail('Please wait a few minutes before asking for another code.', 429);
    const profile = (await env.store.get('staff', t.staffId))?.data;
    if (profile?.email) await sendVerifyCode(env, t.staffId, profile);
    return json({ ok: true });
  }

  // everything below needs a signed-in user
  const account = await currentAccount(request, env);
  if (!account) return fail('Sign in required.', 401);
  const ip = clientIp(request);

  // the driver's own application
  if (path === '/api/onboarding/me' && method === 'GET') {
    if (account.role !== 'driver' || !account.driverId) return fail('Only drivers have an onboarding application.', 403);
    return json(await driverPacket(env, account.driverId, settings, true));
  }

  if (path === '/api/onboarding/me' && method === 'PUT') {
    if (account.role !== 'driver' || !account.driverId) return fail('Only drivers have an onboarding application.', 403);
    const body = await jsonBody(request);
    return saveProfile(env, account, account.driverId, body, ip, settings);
  }

  if (path === '/api/onboarding/me/submit' && method === 'POST') {
    if (account.role !== 'driver' || !account.driverId) return fail('Only drivers can submit an application.', 403);
    const id = account.driverId;
    const driver = (await env.store.get('drivers', id))?.data;
    if (!driver) return fail('Driver profile not found.', 404);
    if (!EDITABLE_STATUSES.includes(driver.onboardingStatus)) return fail(`Your application is ${statusLabel(driver.onboardingStatus).toLowerCase()} and can't be submitted again now.`, 409);
    const r = readiness(driver, await driverDocs(env, id), settings, today(env));
    if (!r.canSubmit) return fail('Finish every section and upload all required documents first.', 400, { readiness: r });
    const wasInfo = driver.onboardingStatus === 'info_required';
    const next = await setStatus(env, id, driver, 'registration_submitted', account, wasInfo ? 'Updated after a request for more information' : '', { submittedAt: env.clock().toISOString() });
    const companies = driverCompanyIds(next);
    await notify(env, await recipientsFor(env, { companyIds: companies, permission: 'onboarding.review' }), {
      type: 'application_submitted', title: `${next.name} ${wasInfo ? 're-submitted' : 'submitted'} their application`, body: `${next.name}'s driver application is ready for review.`,
      link: `driver-review/${id}`, driverId: id, companyIds: companies,
    });
    await logActivity(env, account, { action: 'submit', entity: 'drivers', entityId: id, driverId: id, summary: `${next.name} submitted their driver application`, companyIds: companies, ip });
    return json({ ok: true, status: 'registration_submitted' });
  }

  // documents
  if (path === '/api/documents/upload' && method === 'POST') {
    const q = new URL(request.url).searchParams;
    const driverId = account.role === 'driver' ? String(account.driverId || '') : String(q.get('driverId') || '');
    if (!driverId) return fail('Which driver is this document for?');
    if (!(await driverAccess(env, account, driverId))) return fail('You can\u2019t upload documents for this driver.', 403);
    if (account.role !== 'driver' && !reviewerCan(account, 'drivers.manage') && !reviewerCan(account, 'documents.review')) return fail('You don\u2019t have permission to upload documents.', 403);
    const driver = (await env.store.get('drivers', driverId))?.data;
    if (!driver) return fail('Driver not found.', 404);
    if (account.role === 'driver' && ['rejected'].includes(driver.onboardingStatus)) return fail('Your application was not approved, so documents can\u2019t be uploaded.', 403);
    const type = settings.documentTypes.find((t) => t.key === String(q.get('type') || ''));
    if (!type) return fail('Choose which document this is.');
    const expiryDate = String(q.get('expiry') || '');
    if (type.expiry === 'required' && !/^\d{4}-\d{2}-\d{2}$/.test(expiryDate)) return fail(`Enter the expiry date for the ${type.label.toLowerCase()}.`);
    if (expiryDate && !/^\d{4}-\d{2}-\d{2}$/.test(expiryDate)) return fail('Check the expiry date.');
    if (expiryDate && expiryDate < today(env)) return fail('This document has already expired. Upload the current one.');
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (!bytes.length) return fail('The file is empty.');
    if (bytes.length > MAX_DOC_BYTES) return fail('Files can be up to 10 MB. Take a photo instead, or save the PDF smaller.');
    const kind = sniffFile(bytes);
    if (!kind) return fail('Upload a PDF or a photo (JPEG, PNG, WebP or HEIC).');
    if (kind.mime === 'application/pdf' && pdfLooksActive(bytes)) return fail('This PDF contains scripts or attached files, so it can\u2019t be accepted. Print it to a new PDF or upload a photo of it.');
    const docId = uid();
    const fileKey = `documents/${driverId}/${docId}.${kind.ext}`;
    await env.blobs.put(fileKey, bytes, kind.mime, { driverId, docId });
    const at = env.clock().toISOString();
    const fileName = safeFileName(request.headers.get('x-file-name') ? decodeURIComponent(request.headers.get('x-file-name')!) : type.label, kind.ext);
    const doc = {
      driverId, companyIds: driverCompanyIds(driver), type: type.key, label: type.label, fileKey, fileName, mime: kind.mime, size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'), uploadedAt: at, uploadedById: account.id, uploadedByName: account.name,
      expiryDate: expiryDate || '', issueDate: /^\d{4}-\d{2}-\d{2}$/.test(String(q.get('issued') || '')) ? String(q.get('issued')) : '',
      docNumber: str(q.get('number'), 40), status: 'pending', scan: env.config.malwareScan ? 'pending' : 'unscanned', remindersSent: [],
    };
    await env.store.put(DOCS, docId, doc, { createdAt: at });
    await addHistory(env, driverId, account, { kind: 'document', documentId: docId, docType: type.key, summary: `${type.label} uploaded${expiryDate ? ` (expires ${expiryDate})` : ''}` });
    // Still filling in the application: work out the stage again.
    let current = driver;
    if (['registration_started', 'documents_pending'].includes(driver.onboardingStatus)) {
      const r = readiness(driver, await driverDocs(env, driverId), settings, today(env));
      const to = draftStatus(r);
      if (to !== driver.onboardingStatus) current = await setStatus(env, driverId, driver, to, account);
    }
    const companies = driverCompanyIds(current);
    if (account.role === 'driver') {
      await notify(env, await recipientsFor(env, { companyIds: companies, permission: 'documents.review', exclude: account.id }), {
        type: 'document_uploaded', title: `${current.name} uploaded a ${type.label.toLowerCase()}`, body: `A new ${type.label.toLowerCase()} is waiting for review.`,
        link: `driver-review/${driverId}`, driverId, companyIds: companies, documentId: docId,
      });
    }
    await logActivity(env, account, { action: 'upload', entity: DOCS, entityId: docId, driverId, summary: `${account.name} uploaded ${current.name}'s ${type.label.toLowerCase()}`, companyIds: companies, ip });
    return json({ id: docId, document: publicDoc({ id: docId, data: doc }, settings.documentTypes) }, 201);
  }

  const fileMatch = path.match(/^\/api\/documents\/([A-Za-z0-9-]{8,60})\/(file|review|delete)$/);
  if (fileMatch) {
    const [, docId, action] = fileMatch;
    const d = await env.store.get(DOCS, docId);
    if (!d || d.data.deleted) return fail('Document not found.', 404);
    const doc = d.data;
    if (!(await driverAccess(env, account, doc.driverId))) return fail('Document not found.', 404);

    if (action === 'file' && method === 'GET') {
      if (doc.scan === 'infected') return fail('This file failed the virus scan and has been blocked.', 403);
      const blob = await env.blobs.get(doc.fileKey);
      if (!blob) return fail('The file is missing.', 404);
      const tag = blob.info.tags?.GuardDutyMalwareScanStatus;
      if (tag === 'THREATS_FOUND') {
        await env.store.put(DOCS, docId, { ...doc, scan: 'infected' });
        return fail('This file failed the virus scan and has been blocked.', 403);
      }
      if (tag === 'NO_THREATS_FOUND' && doc.scan !== 'clean') await env.store.put(DOCS, docId, { ...doc, scan: 'clean' });
      if (account.role !== 'driver') await logActivity(env, account, { action: 'view', entity: DOCS, entityId: docId, driverId: doc.driverId, summary: `${account.name} opened ${doc.label} for driver ${doc.driverId.slice(0, 8)}`, companyIds: doc.companyIds || [], ip });
      const download = new URL(request.url).searchParams.get('download') === '1';
      return new Response(new Uint8Array(blob.body), {
        status: 200,
        headers: {
          'content-type': doc.mime, 'content-length': String(blob.body.length), 'cache-control': 'private, no-store',
          'content-disposition': `${download ? 'attachment' : 'inline'}; filename="${doc.fileName.replace(/"/g, '')}"`,
          'x-content-type-options': 'nosniff',
          ...(doc.mime.startsWith('image/') ? { 'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox" } : {}),
        },
      });
    }

    if (action === 'review' && method === 'POST') {
      if (account.role === 'driver' || !reviewerCan(account, 'documents.review')) return fail('You don\u2019t have permission to review documents.', 403);
      const body = await jsonBody(request);
      const decision = String(body?.decision || '');
      const reason = str(body?.reason, 500);
      if (!['approve', 'reject'].includes(decision)) return fail('Approve or reject the document.');
      if (decision === 'reject' && reason.length < 3) return fail('Give a reason so the driver knows what to fix.');
      if (!['pending', 'approved', 'expired'].includes(doc.status)) return fail('This document has already been replaced or rejected.', 409);
      const type = settings.documentTypes.find((t) => t.key === doc.type);
      const expiry = /^\d{4}-\d{2}-\d{2}$/.test(String(body?.expiryDate || '')) ? String(body.expiryDate) : doc.expiryDate;
      if (decision === 'approve' && type?.expiry === 'required' && !expiry) return fail('Add the expiry date before approving.');
      if (decision === 'approve' && expiry && expiry < today(env)) return fail('This document has expired. Ask the driver for the current one.');
      if (doc.scan === 'infected') return fail('This file failed the virus scan and can\u2019t be approved.', 409);
      const at = env.clock().toISOString();
      const next = { ...doc, status: decision === 'approve' ? 'approved' : 'rejected', expiryDate: expiry, reviewedAt: at, reviewedBy: account.name, reviewedById: account.id, rejectionReason: decision === 'reject' ? reason : '', remindersSent: expiry !== doc.expiryDate ? [] : doc.remindersSent || [] };
      await env.store.put(DOCS, docId, next);
      if (decision === 'approve') {
        // The new document takes over from older ones of the same type.
        for (const old of await driverDocs(env, doc.driverId)) {
          if (old.id !== docId && old.data.type === doc.type && ['approved', 'expired', 'rejected', 'pending'].includes(old.data.status) && String(old.data.uploadedAt) < String(doc.uploadedAt)) {
            await env.store.put(DOCS, old.id, { ...old.data, status: 'replaced', replacedBy: docId });
          }
        }
      }
      await addHistory(env, doc.driverId, account, { kind: 'document', documentId: docId, docType: doc.type, summary: `${doc.label} ${decision === 'approve' ? 'approved' : `rejected: ${reason}`}` });
      let driver = (await env.store.get('drivers', doc.driverId))?.data;
      // The first review action starts the review.
      if (driver?.onboardingStatus === 'registration_submitted') driver = await setStatus(env, doc.driverId, driver, 'under_review', account);
      if (decision === 'reject' && driver && ['registration_submitted', 'under_review'].includes(driver.onboardingStatus)) {
        driver = await setStatus(env, doc.driverId, driver, 'info_required', account, `Please upload a new ${doc.label.toLowerCase()}: ${reason}`);
      }
      driver = await recheckCompliance(env, doc.driverId, account);
      await notify(env, await driverRecipients(env, doc.driverId), decision === 'approve'
        ? { type: 'document_approved', title: `Your ${doc.label.toLowerCase()} was approved`, body: `Your ${doc.label.toLowerCase()} has been checked and approved.${expiry ? ` It expires on ${expiry}.` : ''}`, link: 'onboarding', driverId: doc.driverId, documentId: docId }
        : { type: 'document_rejected', title: `Your ${doc.label.toLowerCase()} needs replacing`, body: `Reason: ${reason}. Please upload a new one.`, link: 'onboarding', driverId: doc.driverId, documentId: docId });
      await logActivity(env, account, { action: decision === 'approve' ? 'approve' : 'reject', entity: DOCS, entityId: docId, driverId: doc.driverId, summary: `${account.name} ${decision === 'approve' ? 'approved' : 'rejected'} ${driver?.name || 'a driver'}'s ${doc.label.toLowerCase()}${decision === 'reject' ? `: ${reason}` : ''}`, companyIds: doc.companyIds || [], ip });
      return json({ ok: true, document: publicDoc({ id: docId, data: next }, settings.documentTypes), driverStatus: driver?.onboardingStatus });
    }

    if (action === 'delete' && method === 'POST') {
      const own = account.role === 'driver' && doc.driverId === account.driverId;
      if (own && doc.status !== 'pending') return fail('Only documents that haven\u2019t been reviewed yet can be removed. Upload a new one instead.', 409);
      if (!own && account.role !== 'admin') return fail('Only a Main Admin can delete reviewed documents.', 403);
      await env.blobs.delete(doc.fileKey).catch(() => {});
      await env.store.put(DOCS, docId, { ...doc, deleted: true, deletedAt: env.clock().toISOString(), deletedBy: account.name, fileKey: '' });
      await addHistory(env, doc.driverId, account, { kind: 'document', documentId: docId, docType: doc.type, summary: `${doc.label} removed` });
      await logActivity(env, account, { action: 'delete', entity: DOCS, entityId: docId, driverId: doc.driverId, summary: `${account.name} removed a ${doc.label.toLowerCase()}`, companyIds: doc.companyIds || [], ip });
      return json({ ok: true });
    }
    return fail('Method not allowed.', 405);
  }

  // All documents (compliance view) with filters.
  if (path === '/api/documents' && method === 'GET') {
    if (account.role === 'driver' || account.role === 'labour') return fail('Not allowed.', 403);
    if (account.role === 'subadmin' && !(can(account, 'documents.review') || can(account, 'drivers.view'))) return fail('Not allowed.', 403);
    if (account.role === 'staff' && !(account.pages || []).includes('drivers')) return fail('Not allowed.', 403);
    const scope = account.role === 'subadmin' ? await subadminScope(env, account) : null;
    const drivers = new Map((await env.store.list('drivers')).map((d) => [d.id, d.data]));
    const companies = new Map((await env.store.list('companies')).map((c) => [c.id, c.data?.name]));
    const t = today(env);
    const docs = (await env.store.list(DOCS)).filter((d) => !d.data.deleted && d.data.status !== 'replaced' && (!scope || scope.driverIds.has(d.data.driverId)));
    return json({
      today: t,
      documents: docs.map((d) => {
        const drv = drivers.get(d.data.driverId) || {};
        const days = d.data.expiryDate ? Math.round((Date.parse(d.data.expiryDate) - Date.parse(t)) / 86400_000) : null;
        return {
          ...publicDoc(d, settings.documentTypes), driverName: drv.name || '(deleted driver)', driverStatus: drv.onboardingStatus || '',
          companyNames: driverCompanyIds(drv).filter((c) => !scope || scope.companyIds.has(c)).map((c) => companies.get(c)).filter(Boolean),
          companyIds: driverCompanyIds(drv).filter((c) => !scope || scope.companyIds.has(c)),
          daysToExpiry: days, expired: days !== null && days < 0,
        };
      }),
    });
  }

  // reviewers: applications and driver profiles
  if (path === '/api/onboarding/applications' && method === 'GET') {
    if (!['admin', 'manager', 'subadmin', 'staff'].includes(account.role)) return fail('Not allowed.', 403);
    if (account.role === 'subadmin' && !can(account, 'drivers.view') && !can(account, 'onboarding.review')) return fail('Not allowed.', 403);
    if (account.role === 'staff' && !(account.pages || []).includes('drivers')) return fail('Not allowed.', 403);
    const scope = account.role === 'subadmin' ? await subadminScope(env, account) : null;
    const companies = new Map((await env.store.list('companies')).map((c) => [c.id, c.data?.name]));
    const allDocs = await env.store.list(DOCS);
    const t = today(env);
    const list = (await env.store.list('drivers')).filter((d) => !scope || scope.driverIds.has(d.id)).map((d) => {
      const docs = allDocs.filter((x) => x.data.driverId === d.id && !x.data.deleted);
      const r = readiness(d.data, docs, settings, t);
      const live = docs.filter((x) => x.data.status !== 'replaced');
      const expiries = live.filter((x) => x.data.expiryDate && ['approved', 'pending'].includes(x.data.status)).map((x) => x.data.expiryDate).sort();
      return {
        id: d.id, name: d.data.name, email: d.data.email || '', mobile: d.data.mobile || '', active: d.data.active !== false,
        status: d.data.onboardingStatus || 'approved', statusLabel: statusLabel(d.data.onboardingStatus || 'approved'),
        selfRegistered: !!d.data.selfRegistered, invitedBy: String(d.data.invitedBy || ''), legacy: !!d.data.onboardingLegacy, submittedAt: d.data.submittedAt || '', registeredAt: d.data.createdAt || '',
        companyIds: driverCompanyIds(d.data).filter((c) => !scope || scope.companyIds.has(c)),
        companyNames: driverCompanyIds(d.data).filter((c) => !scope || scope.companyIds.has(c)).map((c) => companies.get(c)).filter(Boolean),
        percent: r.percent, docsMissing: r.docsMissing.length, docsPending: r.docsPendingReview.length, docsExpired: r.docsExpired.length, docsRejected: r.docsRejected.length,
        nextExpiry: expiries[0] || '', vehicle: d.data.vehicle?.rego ? `${d.data.vehicle.make || ''} ${d.data.vehicle.model || ''} · ${d.data.vehicle.rego}`.trim() : '',
      };
    });
    return json({ drivers: list, statuses: STATUSES, today: t });
  }

  const drvMatch = path.match(/^\/api\/onboarding\/driver\/([A-Za-z0-9_-]{4,80})(?:\/(action|profile))?$/);
  if (drvMatch) {
    const [, driverId, sub] = drvMatch;
    if (account.role === 'driver' || account.role === 'labour') return fail('Not allowed.', 403);
    if (!(await driverAccess(env, account, driverId))) return fail('Driver not found.', 404);
    if (!sub && method === 'GET') return json(await driverPacket(env, driverId, settings, false));
    if (sub === 'profile' && method === 'PUT') {
      if (!reviewerCan(account, 'drivers.manage')) return fail('You don\u2019t have permission to edit drivers.', 403);
      return saveProfile(env, account, driverId, await jsonBody(request), ip, settings);
    }
    if (sub === 'action' && method === 'POST') {
      const body = await jsonBody(request);
      const name = String(body?.action || '');
      const rule = ACTIONS[name];
      if (!rule) return fail('Unknown action.');
      if (!reviewerCan(account, rule.permission)) return fail('You don\u2019t have permission to do that.', 403);
      const note = str(body?.note, 1000);
      if (rule.needsNote && note.length < 3) return fail('Add a short note for the driver explaining why.');
      const driver = (await env.store.get('drivers', driverId))?.data;
      if (!driver) return fail('Driver not found.', 404);
      const from = (driver.onboardingStatus || 'approved') as Status;
      if (!rule.from.includes(from)) return fail(`You can't do that while the driver is "${statusLabel(from)}".`, 409);
      const r = readiness(driver, await driverDocs(env, driverId), settings, today(env));
      let to: Status = rule.to;
      if (name === 'approve' && !r.allRequiredApproved) return fail('Approve every required document first.', 409, { readiness: r });
      if (name === 'reinstate' && !r.allRequiredApproved) to = 'compliance_overdue';
      const next = await setStatus(env, driverId, driver, to, account, note, name === 'approve' ? { statusReason: '', onboardingLegacy: false } : {});
      const companies = driverCompanyIds(next);
      const mine = await driverRecipients(env, driverId);
      const msg: Record<string, any> = {
        request_info: { type: 'info_requested', title: 'More information needed for your application', body: note },
        approve: { type: 'driver_approved', title: 'You\u2019re approved to drive', body: 'Your application has been approved. You can now use the driver app for deliveries.' },
        reject: { type: 'driver_rejected', title: 'Your application was not approved', body: note },
        suspend: { type: 'driver_suspended', title: 'Your driver account has been suspended', body: note },
        reinstate: { type: 'driver_suspended', title: 'Your driver account is active again', body: to === 'approved' ? 'Your suspension has been lifted.' : 'Your suspension has been lifted, but some documents need updating before you can work.' },
      };
      if (msg[name]) await notify(env, mine, { ...msg[name], link: 'onboarding', driverId, companyIds: companies });
      if (['approve', 'reject', 'suspend', 'reinstate'].includes(name)) {
        await notify(env, await recipientsFor(env, { companyIds: companies, permission: 'onboarding.review', exclude: account.id }), {
          type: name === 'approve' ? 'driver_approved' : name === 'reject' ? 'driver_rejected' : 'driver_suspended',
          title: `${next.name}: ${rule.label.toLowerCase()} by ${account.name}`, body: note || `${next.name} is now ${statusLabel(to).toLowerCase()}.`, link: `driver-review/${driverId}`, driverId, companyIds: companies,
        });
      }
      const action = name === 'start_review' ? 'review' : name;
      await logActivity(env, account, { action, entity: 'drivers', entityId: driverId, driverId, summary: `${account.name}: ${rule.label.toLowerCase()} — ${next.name}${note ? ` (${note})` : ''}`, companyIds: companies, ip });
      return json({ ok: true, status: to });
    }
    return fail('Method not allowed.', 405);
  }

  return null;
}

async function saveProfile(env: AppEnv, account: Account, driverId: string, body: any, ip: string, settings: Awaited<ReturnType<typeof complianceSettings>>) {
  const driver = (await env.store.get('drivers', driverId))?.data;
  if (!driver) return fail('Driver profile not found.', 404);
  const status = (driver.onboardingStatus || 'approved') as Status;
  if (account.role === 'driver' && ['registration_submitted', 'under_review'].includes(status)) return fail('Your application is being reviewed. You\u2019ll be able to make changes if the reviewer asks for more information.', 409);
  if (account.role === 'driver' && status === 'rejected') return fail('Your application was not approved.', 403);
  const updates: Record<string, unknown> = {};
  for (const section of ['personal', 'contact', 'vehicle', 'emergency']) {
    if (!(section in (body || {}))) continue;
    const res = validateProfile(section, body[section]);
    if (res.error) return fail(res.error, 400, { section });
    Object.assign(updates, res.value);
  }
  if (!Object.keys(updates).length) return fail('Nothing to save.');
  let next = { ...driver, ...updates };
  if (updates.firstName || updates.lastName) next.name = `${next.firstName || ''} ${next.lastName || ''}`.trim() || next.name;
  await env.store.put('drivers', driverId, next);
  // Keep the login's contact details in step.
  if (account.role === 'driver' && (updates.mobile || updates.email || next.name !== driver.name)) {
    const sdoc = await env.store.get('staff', account.id);
    if (sdoc) {
      const profile = { ...sdoc.data, name: next.name, mobile: next.mobile || sdoc.data.mobile, email: next.email || sdoc.data.email };
      await env.store.put('staff', account.id, profile);
      await syncAuthFromProfile(env, account.id, profile, {});
    }
  }
  const changed = Object.keys(updates).filter((k) => JSON.stringify((driver as any)[k]) !== JSON.stringify((updates as any)[k]));
  if (changed.length) await addHistory(env, driverId, account, { kind: 'profile', summary: `Updated ${changed.map((k) => k.replace(/([A-Z])/g, ' $1').toLowerCase()).join(', ')}` });
  if (['registration_started', 'documents_pending'].includes(status)) {
    const to = draftStatus(readiness(next, await driverDocs(env, driverId), settings, today(env)));
    if (to !== status) next = await setStatus(env, driverId, next, to, account);
  } else if (account.role === 'driver' && changed.length && ['approved', 'compliance_overdue', 'suspended'].includes(status)) {
    const companies = driverCompanyIds(next);
    await notify(env, await recipientsFor(env, { companyIds: companies, permission: 'drivers.view', exclude: account.id }), {
      type: 'driver_updated', title: `${next.name} updated their details`, body: `Changed: ${changed.join(', ')}.`, link: `driver-review/${driverId}`, driverId, companyIds: companies,
    });
  }
  if (changed.length) await logActivity(env, account, { action: 'update', entity: 'drivers', entityId: driverId, driverId, summary: `${account.name} updated ${next.name}'s ${changed.join(', ')}`, companyIds: driverCompanyIds(next), ip });
  return json({ ok: true, driver: next, status: next.onboardingStatus });
}

/** Everything about one driver for the onboarding screens. */
async function driverPacket(env: AppEnv, driverId: string, settings: Awaited<ReturnType<typeof complianceSettings>>, forDriver: boolean) {
  const driver = (await env.store.get('drivers', driverId))?.data || {};
  const docs = await driverDocs(env, driverId);
  const t = today(env);
  const r = readiness(driver, docs, settings, t);
  const companies = (await env.store.list('companies')).filter((c) => driverCompanyIds(driver).includes(c.id)).map((c) => ({ id: c.id, name: c.data.name }));
  const history = (await env.store.list(historyCollection(driverId))).sort((a, b) => b.id.localeCompare(a.id)).map((h) => ({ id: h.id, ...h.data }));
  const current = currentDocs(docs);
  return {
    driver: { id: driverId, ...driver }, companies, status: driver.onboardingStatus || 'approved', statusLabel: statusLabel(driver.onboardingStatus || 'approved'),
    documentTypes: settings.documentTypes, readiness: r, today: t,
    documents: docs.sort((a, b) => String(b.data.uploadedAt).localeCompare(String(a.data.uploadedAt))).map((d) => ({
      ...publicDoc(d, settings.documentTypes), current: current.get(d.data.type)?.id === d.id || !!validApproved(docs, d.data.type, t) && validApproved(docs, d.data.type, t)!.id === d.id,
      expired: isExpiredDoc(d.data, t), daysToExpiry: d.data.expiryDate ? Math.round((Date.parse(d.data.expiryDate) - Date.parse(t)) / 86400_000) : null,
    })),
    history: forDriver ? history.map(({ byId, ...h }) => h) : history,
    statuses: STATUSES, working: WORKING_STATUSES.includes(driver.onboardingStatus),
  };
}

/** After bank details are saved: note it in the history and move a draft application on. */
export async function afterBankSaved(env: AppEnv, driverId: string, actor: Partial<Account>, changed: boolean) {
  const doc = await env.store.get('drivers', driverId);
  if (!doc) return;
  let driver = doc.data;
  await addHistory(env, driverId, actor, { kind: 'profile', summary: changed ? 'Changed bank details' : 'Added bank details' });
  const status = driver.onboardingStatus;
  if (['registration_started', 'documents_pending'].includes(status)) {
    const settings = await complianceSettings(env);
    const to = draftStatus(readiness(driver, await driverDocs(env, driverId), settings, today(env)));
    if (to !== status) driver = await setStatus(env, driverId, driver, to, actor);
  }
}

export const joinCodeFor = () => randomToken(6).replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toUpperCase();
