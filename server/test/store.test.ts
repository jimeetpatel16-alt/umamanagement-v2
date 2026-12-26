import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/store/memory.js';
import { DynamoStore } from '../src/store/dynamo.js';
import { FsBlobStore } from '../src/blobs/fs.js';
import { Store } from '../src/store/types.js';
import { startDynalite } from './helpers.js';

function suite(name: string, make: () => Promise<Store>) {
  describe(name, () => {
    let s: Store;
    before(async () => { s = await make(); });

    it('creates, reads, lists in creation order and deletes', async () => {
      await s.put('drivers', 'b', { name: 'B' }, { createdAt: '2026-01-02T00:00:00.000Z' });
      await s.put('drivers', 'a', { name: 'A' }, { createdAt: '2026-01-01T00:00:00.000Z' });
      assert.equal((await s.get('drivers', 'a'))?.data.name, 'A');
      assert.deepEqual((await s.list('drivers')).map((d) => d.id), ['a', 'b']);
      await s.delete('drivers', 'a');
      assert.equal(await s.get('drivers', 'a'), null);
      assert.deepEqual((await s.list('drivers')).map((d) => d.id), ['b']);
    });

    it('keeps createdAt when a document is replaced', async () => {
      await s.put('c', 'x', { v: 1 }, { createdAt: '2025-05-05T00:00:00.000Z' });
      await s.put('c', 'x', { v: 2 });
      const d = await s.get('c', 'x');
      assert.equal(d?.data.v, 2);
      assert.equal(d?.createdAt, '2025-05-05T00:00:00.000Z');
    });

    it('honours ifNotExists and ifUpdatedAt', async () => {
      assert.equal(await s.put('locks', 'job', { a: 1 }, { ifNotExists: true }), true);
      assert.equal(await s.put('locks', 'job', { a: 2 }, { ifNotExists: true }), false);
      const cur = await s.get('locks', 'job');
      assert.equal(await s.put('locks', 'job', { a: 3 }, { ifUpdatedAt: 'nope' }), false);
      assert.equal(await s.put('locks', 'job', { a: 3 }, { ifUpdatedAt: cur!.updatedAt }), true);
      assert.equal((await s.get('locks', 'job'))?.data.a, 3);
    });

    it('hides expired documents and lets them be re-created', async () => {
      await s.put('_sessions', 'old', { u: 1 }, { expiresAt: Math.floor(Date.now() / 1000) - 5 });
      assert.equal(await s.get('_sessions', 'old'), null);
      assert.equal((await s.list('_sessions')).length, 0);
      assert.equal(await s.put('_sessions', 'old', { u: 2 }, { ifNotExists: true }), true);
    });

    it('stores documents larger than 400 KB', async () => {
      const big = { photos: ['x'.repeat(600_000)], n: 7 };
      await s.put('routePhotos', 'p1', big);
      assert.equal((await s.get('routePhotos', 'p1'))?.data.photos[0].length, 600_000);
      assert.equal((await s.list('routePhotos'))[0].data.n, 7);
      await s.put('routePhotos', 'p1', { photos: [], n: 8 });
      assert.equal((await s.get('routePhotos', 'p1'))?.data.n, 8);
    });

    it('pages through big collections', async () => {
      for (let i = 0; i < 60; i++) await s.put('geocache', 'g' + i, { pad: 'y'.repeat(30_000), i });
      assert.equal((await s.list('geocache')).length, 60);
    });
  });
}

suite('MemoryStore', async () => new MemoryStore());

let dyn: Awaited<ReturnType<typeof startDynalite>>;
suite('DynamoStore (dynalite)', async () => {
  dyn = await startDynalite();
  return new DynamoStore(dyn.table, new FsBlobStore(mkdtempSync(join(tmpdir(), 'blobs-'))), dyn.client);
});
after(async () => { await dyn?.close(); });
