import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/store/memory.js';
import { runMigrations } from '../src/migrations.js';
import { makeMailer } from '../src/mail.js';

describe('automatic data updates', () => {
  it('renames the old UMA Management business name to The Big Box Group, but keeps a custom name', async () => {
    for (const [before, after] of [['UMA Management', 'The Big Box Group'], ['UMA Management Services Pty Ltd', 'The Big Box Group'], ['Big Box Group', 'The Big Box Group'], ['Swift Couriers', 'Swift Couriers']]) {
      const store = new MemoryStore();
      const env: any = { store, mail: makeMailer(), clock: () => new Date(), config: {} };
      await store.put('settings', 'config', { businessName: before, invoiceAbn: '12 345 678 901' });
      await runMigrations(env, () => {});
      const cfg = (await store.get('settings', 'config'))!.data;
      assert.equal(cfg.businessName, after);
      assert.equal(cfg.invoiceAbn, '12 345 678 901');
    }
  });

  it('links existing drivers to the companies they deliver for, once', async () => {
    const store = new MemoryStore();
    const env: any = { store, mail: makeMailer(), clock: () => new Date(), config: {} };
    await store.put('companies', 'A', { name: 'EWE' });
    await store.put('companies', 'B', { name: 'Amazon Flex' });
    await store.put('drivers', 'd1', { name: 'Ramesh Kumar' });
    await store.put('drivers', 'd2', { name: 'Priya Shah' });
    await store.put('drivers', 'd3', { name: 'New Person' });
    await store.put('drivers', 'd4', { name: 'Kept', companyIds: ['B'] });
    await store.put('days', '2026-12-01', { records: [{ driverName: 'ramesh kumar ', companyName: 'EWE' }, { driverName: 'Priya Shah', companyName: 'amazon flex' }, { driverName: 'Priya Shah', companyId: 'A' }] });
    await runMigrations(env, () => {});
    assert.deepEqual((await store.get('drivers', 'd1'))!.data.companyIds, ['A']);
    assert.deepEqual((await store.get('drivers', 'd2'))!.data.companyIds.sort(), ['A', 'B']);
    assert.deepEqual((await store.get('drivers', 'd3'))!.data.companyIds, []);
    assert.deepEqual((await store.get('drivers', 'd4'))!.data.companyIds, ['B']);
    assert.equal((await store.get('drivers', 'd1'))!.data.onboardingStatus, 'approved');
    await store.put('drivers', 'd5', { name: 'Later' });
    await runMigrations(env, () => {});
    assert.equal((await store.get('drivers', 'd5'))!.data.companyIds, undefined, 'runs only once');
  });
});
