// One-off data updates, run automatically when the server starts. Each runs
// once (recorded in _meta/migrations) and is safe to repeat.
import type { AppEnv } from './env.js';
import { logActivity } from './activity.js';

type Migration = { id: string; run: (env: AppEnv) => Promise<string> };

const norm = (v: unknown) => String(v ?? '').trim().toLowerCase();

const MIGRATIONS: Migration[] = [
  {
    // Sub-Admins see drivers by company, so every driver needs a company list.
    // Work it out from which companies each driver has done deliveries for.
    id: '2026-12-driver-companies',
    async run(env) {
      const companies = await env.store.list('companies');
      const byName = new Map(companies.map((c) => [norm(c.data?.name), c.id]));
      const seen = new Map<string, Set<string>>();
      for (const day of await env.store.list('days')) {
        for (const r of day.data?.records || []) {
          const cid = r.companyId && companies.some((c) => c.id === r.companyId) ? String(r.companyId) : byName.get(norm(r.companyName));
          if (!cid) continue;
          const key = norm(r.driverName);
          if (!seen.has(key)) seen.set(key, new Set());
          seen.get(key)!.add(cid);
        }
      }
      let updated = 0;
      for (const d of await env.store.list('drivers')) {
        if (Array.isArray(d.data?.companyIds)) continue;
        const ids = [...(seen.get(norm(d.data?.name)) || [])];
        await env.store.put('drivers', d.id, { ...d.data, companyIds: ids }, { updatedAt: d.updatedAt });
        updated++;
      }
      return `linked ${updated} drivers to their companies`;
    },
  },
  {
    // Drivers added before onboarding existed are already working: mark them approved.
    id: '2026-12-existing-drivers-approved',
    async run(env) {
      let updated = 0;
      for (const d of await env.store.list('drivers')) {
        if (d.data?.onboardingStatus) continue;
        await env.store.put('drivers', d.id, { ...d.data, onboardingStatus: 'approved', onboardingLegacy: true }, { updatedAt: d.updatedAt });
        updated++;
      }
      return `marked ${updated} existing drivers as approved`;
    },
  },
  {
    // The business is now The Big Box Group. Rename it if it still has the old default name.
    id: '2026-12-the-big-box-group-name',
    async run(env) {
      const doc = await env.store.get('settings', 'config');
      const name = String(doc?.data?.businessName || '').trim();
      if (!doc || !/^(uma management( services)?( pty ltd)?|big box group)$/i.test(name)) return name ? `kept the business name "${name}"` : 'no business name saved';
      await env.store.put('settings', 'config', { ...doc.data, businessName: 'The Big Box Group' });
      return `renamed the business from "${name}" to "The Big Box Group"`;
    },
  },
];

export async function runMigrations(env: AppEnv, log = console.log) {
  const meta = (await env.store.get('_meta', 'migrations'))?.data || { done: {} };
  for (const m of MIGRATIONS) {
    if (meta.done[m.id]) continue;
    // Only one server instance runs a migration at a time.
    const lock = await env.store.put('_meta', `lock-${m.id}`, { at: env.clock().toISOString() }, { ifNotExists: true, expiresAt: Math.floor(env.clock().getTime() / 1000) + 300 });
    if (!lock) continue;
    try {
      const result = await m.run(env);
      meta.done[m.id] = { at: env.clock().toISOString(), result };
      await env.store.put('_meta', 'migrations', meta);
      await logActivity(env, null, { action: 'data_update', entity: 'system', entityId: m.id, summary: `Automatic data update: ${result}`, companyIds: [] });
      log(`Migration ${m.id}: ${result}`);
    } finally {
      await env.store.delete('_meta', `lock-${m.id}`);
    }
  }
}
