import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseInserts, importInserts } from '../scripts/import-d1.js';
import { MemoryStore } from '../src/store/memory.js';

// A real `wrangler d1 export` of a test database (quotes, line breaks, unicode).
const SAMPLE = readFileSync(join(import.meta.dirname, 'fixtures', 'd1-export.sql'), 'utf8');

describe('D1 export import', () => {
  it('reads wrangler exports exactly', () => {
    const rows = parseInserts(SAMPLE);
    const staff = rows.find((r) => r.table === 'app_documents' && r.values[0] === 'staff')!;
    const raw = String(staff.values[2]);
    assert.ok(raw.includes('line1\nline2'));
    const data = JSON.parse(raw.replace(/\n/g, '\\n'));
    assert.equal(data.name, 'O\'Brien "Jim"');
    assert.equal(data.notes, 'line1\nline2');
    assert.equal(data.emoji, '配送完成 ✓');
    assert.equal(rows.filter((r) => r.table === 'app_auth_sessions').length, 1);
  });

  it('handles multi-row VALUES, NULL, numbers, hex and unistr', () => {
    const rows = parseInserts(`INSERT INTO t ("a","b") VALUES('x',NULL),(-1.5,X'6869');\nINSERT INTO t VALUES(unistr('caf\\u00e9'),char(65,66));`);
    assert.deepEqual(rows.map((r) => r.values), [['x', null], [-1.5, 'hi'], ['café', 'AB']]);
  });

  it('copies documents and logins, keeps timestamps, skips sessions', async () => {
    const store = new MemoryStore();
    const res = await importInserts(store, parseInserts(SAMPLE), () => {});
    assert.equal(res.counts.staff, 1);
    assert.equal(res.counts.logins, 1);
    const s = await store.get('staff', 's1');
    assert.equal(s?.createdAt, '2026-01-01T00:00:00.000Z');
    assert.equal((await store.get('_auth', 's1'))?.data.pinHash, 'ccdd');
    assert.equal((await store.list('_sessions')).length, 0);
    assert.equal((await store.get('days', '2026-11-10'))?.data.records[0].parcels, 5);
  });
});
