// Bank details for paying drivers and labour. Kept apart from the driver and
// labour records (which Admins and Sub-contractors can see) in their own store,
// with the BSB and account number encrypted. Who can see them:
//   - the person themselves (account number masked, except the last 3 digits)
//   - Main Admins with "See bank details, invoices and pay rates" (finance.view)
//   - the Payments team
// Every change is logged and the person is emailed, so a changed account can't go unnoticed.
import type { AppEnv } from './env.js';
import { Account } from './access.js';
import { clientIp, currentAccount, fail, json, jsonBody } from './auth.js';
import { decrypt, encrypt } from './security/crypto.js';
import { logActivity } from './activity.js';

export const BANK = 'bankDetails';
export type Bank = { accountName: string; bsb: string; accountNumber: string; updatedAt: string; updatedBy: string };
const keyFor = (kind: 'driver' | 'labour', id: string) => `${kind}:${id}`;

export function canSeeBank(a: Account) {
  return a.role === 'payments' || (a.role === 'admin' && a.adminPermissions.includes('finance.view'));
}
export async function readBank(env: AppEnv, kind: 'driver' | 'labour', id: string): Promise<Bank | null> {
  const doc = await env.store.get(BANK, keyFor(kind, id));
  if (!doc) return null;
  try {
    return { accountName: doc.data.accountName, bsb: decrypt(doc.data.bsbEnc, env.config.encryptionKey), accountNumber: decrypt(doc.data.accountEnc, env.config.encryptionKey), updatedAt: doc.data.updatedAt, updatedBy: doc.data.updatedBy };
  } catch { return null; }
}
const masked = (b: Bank | null) => (b ? { set: true, accountName: b.accountName, bsb: b.bsb, account: `\u2022\u2022\u2022\u2022${b.accountNumber.slice(-3)}`, updatedAt: b.updatedAt } : { set: false });
export const formatBsb = (b: string) => (b.length === 6 ? `${b.slice(0, 3)}-${b.slice(3)}` : b);

function validate(body: any): { value?: { accountName: string; bsb: string; accountNumber: string }; error?: string } {
  const accountName = String(body?.accountName ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const bsb = String(body?.bsb ?? '').replace(/[\s-]/g, '');
  const accountNumber = String(body?.accountNumber ?? '').replace(/[\s-]/g, '');
  if (accountName.length < 2) return { error: 'Enter the name on the bank account.' };
  if (!/^\d{6}$/.test(bsb)) return { error: 'The BSB has 6 digits, like 062-000.' };
  if (!/^\d{5,10}$/.test(accountNumber)) return { error: 'Enter the account number (5 to 10 digits).' };
  return { value: { accountName, bsb, accountNumber } };
}

async function save(request: Request, env: AppEnv, account: Account, kind: 'driver' | 'labour', id: string, name: string, body: any) {
  const v = validate(body);
  if (v.error) return fail(v.error);
  const before = await readBank(env, kind, id);
  const at = env.clock().toISOString();
  await env.store.put(BANK, keyFor(kind, id), {
    kind, ownerId: id, accountName: v.value!.accountName,
    bsbEnc: encrypt(v.value!.bsb, env.config.encryptionKey), accountEnc: encrypt(v.value!.accountNumber, env.config.encryptionKey),
    updatedAt: at, updatedBy: account.name,
  });
  if (kind === 'driver') {
    const d = await env.store.get('drivers', id);
    if (d && !d.data?.bankDetailsSet) await env.store.put('drivers', id, { ...d.data, bankDetailsSet: true });
    const { afterBankSaved } = await import('./routes-onboarding.js');
    await afterBankSaved(env, id, account, !!before);
  }
  await logActivity(env, account, { action: before ? 'bank_changed' : 'bank_added', entity: kind === 'driver' ? 'drivers' : 'labour', entityId: id, ...(kind === 'driver' ? { driverId: id } : {}),
    summary: `${account.name} ${before ? 'changed' : 'added'} the bank details for ${name} (account ending ${v.value!.accountNumber.slice(-3)})`, companyIds: [], ip: clientIp(request) });
  if (before) {
    try {
      const { securityAlert } = await import('./auth.js');
      const login = (await env.store.list('staff')).find((st) => String(st.data?.[kind === 'driver' ? 'driverId' : 'labourId'] || '') === id);
      if (login) await securityAlert(env, login.id, 'Your bank details were changed', '', false, `The bank account your pay goes to was changed to one ending in ${v.value!.accountNumber.slice(-3)}. If this wasn\u2019t you, contact the office straight away.`);
    } catch { /* email is best-effort */ }
  }
  return json(masked(await readBank(env, kind, id)));
}

export async function bankRoutes(request: Request, env: AppEnv, path: string, method: string) {
  if (!path.startsWith('/api/bank')) return null;
  const account = await currentAccount(request, env);
  if (!account) return fail('Sign in required.', 401);

  if (path === '/api/bank/me') {
    const kind = account.role === 'driver' ? 'driver' : account.role === 'labour' ? 'labour' : null;
    const id = kind === 'driver' ? account.driverId : kind === 'labour' ? account.labourId : null;
    if (!kind || !id) return fail('Only driver and labour logins have bank details here.', 403);
    if (method === 'GET') return json(masked(await readBank(env, kind, id)));
    if (method === 'PUT') return save(request, env, account, kind, id, account.name, await jsonBody(request));
  }

  // Office: one driver's or worker's details (full numbers for those allowed to see them).
  const m = path.match(/^\/api\/bank\/(driver|labour)\/([A-Za-z0-9_.:@+-]{1,160})$/);
  if (m) {
    const kind = m[1] as 'driver' | 'labour';
    const allowedToChange = account.role === 'admin' && account.adminPermissions.includes('finance.view');
    if (!canSeeBank(account)) return fail('Only Main Admins with finance access and the payments team can see bank details.', 403);
    const owner = await env.store.get(kind === 'driver' ? 'drivers' : 'labour', m[2]);
    if (!owner) return fail('Not found.', 404);
    if (method === 'GET') {
      const b = await readBank(env, kind, m[2]);
      return json(b ? { set: true, accountName: b.accountName, bsb: formatBsb(b.bsb), accountNumber: b.accountNumber, updatedAt: b.updatedAt, updatedBy: b.updatedBy } : { set: false });
    }
    if (method === 'PUT') {
      if (!allowedToChange) return fail('Only a Main Admin with finance access can change someone\u2019s bank details.', 403);
      return save(request, env, account, kind, m[2], String(owner.data?.name || ''), await jsonBody(request));
    }
  }
  return null;
}
