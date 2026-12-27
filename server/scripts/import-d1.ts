// Copy everything from the old Cloudflare D1 database into DynamoDB.
//
// 1. On your computer (signed in to Cloudflare):
//      cd worker && npx wrangler d1 export uma-management-v2 --remote --output d1-backup.sql
// 2. Run this script with AWS access (AWS CloudShell is easiest — upload the file there):
//      DYNAMO_TABLE=<table> S3_BUCKET=<bucket> AWS_REGION=ap-southeast-2 \
//        npm run import-d1 -- d1-backup.sql
//    Add --dry-run to only count what would be copied.
//
// It copies every app document and every login (PINs stay the same).
// Sessions are not copied: everyone signs in once more on the new site.
// Running it again is safe: documents are overwritten with the same data.
import { readFileSync } from 'node:fs';
import { DynamoStore } from '../src/store/dynamo.js';
import { S3BlobStore } from '../src/blobs/s3.js';
import { MemoryStore } from '../src/store/memory.js';
import type { Store } from '../src/store/types.js';
import { runMigrations } from '../src/migrations.js';
import { makeMailer } from '../src/mail.js';

type Value = string | number | null;
export type Insert = { table: string; columns: string[]; values: Value[] };

// ---- A small reader for the INSERT statements in a SQLite / D1 export -------
export function parseInserts(sql: string): Insert[] {
  const out: Insert[] = [];
  let i = 0;
  const n = sql.length;
  const ws = () => { while (i < n && /\s/.test(sql[i])) i++; };
  const ident = (): string => {
    ws();
    if (sql[i] === '"' || sql[i] === '`' || sql[i] === '[') {
      const close = sql[i] === '[' ? ']' : sql[i];
      const start = ++i;
      while (i < n && sql[i] !== close) i++;
      return sql.slice(start, i++);
    }
    const start = i;
    while (i < n && /[A-Za-z0-9_]/.test(sql[i])) i++;
    return sql.slice(start, i);
  };
  const str = (): string => {
    i++; // opening quote
    let s = '';
    while (i < n) {
      if (sql[i] === "'") {
        if (sql[i + 1] === "'") { s += "'"; i += 2; continue; }
        i++; break;
      }
      s += sql[i++];
    }
    return s;
  };
  const expr = (): Value => {
    ws();
    const c = sql[i];
    if (c === "'") return str();
    if ((c === 'X' || c === 'x') && sql[i + 1] === "'") { i++; const hex = str(); return Buffer.from(hex, 'hex').toString('utf8'); }
    if (/[-0-9.]/.test(c)) { const start = i; i++; while (i < n && /[0-9.eE+-]/.test(sql[i])) i++; return Number(sql.slice(start, i)); }
    const name = ident();
    if (/^null$/i.test(name)) return null;
    ws();
    if (sql[i] !== '(') throw new Error(`Unexpected "${name}" near character ${i}`);
    i++;
    const args: Value[] = [];
    ws();
    if (sql[i] !== ')') { for (;;) { args.push(expr()); ws(); if (sql[i] === ',') { i++; continue; } break; } }
    ws(); i++; // ')'
    const fn = name.toLowerCase();
    if (fn === 'replace') return String(args[0] ?? '').split(String(args[1] ?? '')).join(String(args[2] ?? ''));
    if (fn === 'char') return String.fromCodePoint(...args.map(Number));
    if (fn === 'unistr') return String(args[0] ?? '').replace(/\\u([0-9a-fA-F]{4})|\\\\/g, (m, h) => (h ? String.fromCharCode(parseInt(h, 16)) : '\\'));
    throw new Error(`Unsupported SQL function ${name}()`);
  };
  while (i < n) {
    const at = sql.indexOf('INSERT INTO', i);
    if (at < 0) break;
    i = at + 'INSERT INTO'.length;
    const table = ident();
    ws();
    let columns: string[] = [];
    if (sql[i] === '(') {
      i++;
      for (;;) { columns.push(ident()); ws(); if (sql[i] === ',') { i++; continue; } break; }
      i++; // ')'
    }
    ws();
    if (!/^values/i.test(sql.slice(i, i + 6))) continue;
    i += 6;
    // One statement may carry several rows: VALUES(...),(...);
    for (;;) {
      ws();
      if (sql[i] !== '(') break;
      i++;
      const values: Value[] = [];
      for (;;) { values.push(expr()); ws(); if (sql[i] === ',') { i++; continue; } break; }
      i++; // ')'
      out.push({ table, columns, values });
      ws();
      if (sql[i] === ',') { i++; continue; }
      break;
    }
  }
  return out;
}

// Records are JSON. A stray raw line break inside a string is repaired rather than dropped.
function parseJsonLoose(text: string): any {
  try { return JSON.parse(text); } catch { /* repair below */ }
  try { return JSON.parse(text.replace(/[\u0000-\u001f]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))); } catch { return undefined; }
}

function row(ins: Insert, defaults: string[]) {
  const cols = ins.columns.length ? ins.columns : defaults;
  return Object.fromEntries(cols.map((c, k) => [c, ins.values[k]]));
}

export async function importInserts(store: Store, inserts: Insert[], log = console.log, dryRun = false) {
  const counts: Record<string, number> = {};
  const skipped: Record<string, number> = {};
  const jobs: Array<() => Promise<unknown>> = [];
  for (const ins of inserts) {
    if (ins.table === 'app_documents') {
      const r = row(ins, ['collection', 'doc_id', 'data_json', 'created_at', 'updated_at']);
      let data: any;
      data = parseJsonLoose(String(r.data_json));
      if (data === undefined) { skipped['unreadable record'] = (skipped['unreadable record'] || 0) + 1; continue; }
      const collection = String(r.collection);
      counts[collection] = (counts[collection] || 0) + 1;
      jobs.push(() => store.put(collection, String(r.doc_id), data, { createdAt: String(r.created_at || ''), updatedAt: String(r.updated_at || '') }));
    } else if (ins.table === 'app_auth_accounts') {
      const r = row(ins, ['staff_id', 'mobile_norm', 'pin_salt_hex', 'pin_hash_hex', 'active', 'failed_attempts', 'locked_until', 'created_at', 'updated_at']);
      counts['logins'] = (counts['logins'] || 0) + 1;
      jobs.push(() => store.put('_auth', String(r.staff_id), {
        mobileNorm: String(r.mobile_norm || ''), pinSalt: String(r.pin_salt_hex || ''), pinHash: String(r.pin_hash_hex || ''),
        active: Number(r.active) === 1 ? 1 : 0, failedAttempts: 0, lockedUntil: null,
      }, { createdAt: String(r.created_at || '') }));
    } else {
      skipped[ins.table] = (skipped[ins.table] || 0) + 1;
    }
  }
  log('To copy:', counts);
  if (Object.keys(skipped).length) log('Not copied (sessions, unused old tables):', skipped);
  if (dryRun) return { counts, skipped };
  let done = 0;
  const worker = async () => { for (;;) { const j = jobs.shift(); if (!j) return; await j(); if (++done % 200 === 0) log(`  ${done} written…`); } };
  await Promise.all(Array.from({ length: 8 }, worker));
  log(`Done: ${done} items written.`);
  return { counts, skipped };
}

// ---- Command line -------------------------------------------------------------
if (process.argv[1] && /import-d1\.(ts|js)$/.test(process.argv[1])) {
  const file = process.argv.slice(2).find((a) => !a.startsWith('--'));
  const dryRun = process.argv.includes('--dry-run');
  if (!file) { console.error('Usage: npm run import-d1 -- d1-backup.sql [--dry-run]'); process.exit(1); }
  const inserts = parseInserts(readFileSync(file, 'utf8'));
  let store: Store;
  if (process.env.DYNAMO_TABLE && process.env.S3_BUCKET) {
    store = new DynamoStore(process.env.DYNAMO_TABLE, new S3BlobStore(process.env.S3_BUCKET, process.env.AWS_REGION));
    console.log(`Importing into DynamoDB table ${process.env.DYNAMO_TABLE}`);
  } else if (dryRun) {
    store = new MemoryStore();
  } else {
    console.error('Set DYNAMO_TABLE and S3_BUCKET (from the CloudFormation stack outputs), or use --dry-run.');
    process.exit(1);
  }
  await importInserts(store, inserts, console.log, dryRun);
  if (!dryRun) {
    // Link drivers to companies etc. straight away (the server would also do it on start-up).
    await runMigrations({ store, blobs: null as any, mail: makeMailer(), clock: () => new Date(), config: {} as any });
  }
}
