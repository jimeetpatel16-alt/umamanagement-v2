// Amazon DynamoDB store (production).
//
// One table, keyed by pk = collection and sk = document id. DynamoDB encrypts
// everything at rest, and the CloudFormation template turns on point-in-time
// recovery (restore to any second in the last 35 days).
//
// A DynamoDB item can hold at most 400 KB, so a larger document (e.g. a route
// with proof-of-delivery photos) is kept in the private file store and the
// item only points to it.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { BlobStore } from '../blobs/types.js';
import { Doc, PutOptions, Store, isExpired, nowIso } from './types.js';

const SPILL_BYTES = 350_000;

export class DynamoStore implements Store {
  private db: DynamoDBDocumentClient;

  constructor(private table: string, private blobs: BlobStore, client?: DynamoDBClient) {
    this.db = DynamoDBDocumentClient.from(client || new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  }

  private spillKey(collection: string, id: string) {
    return `_spill/${encodeURIComponent(collection)}/${encodeURIComponent(id)}.json`;
  }

  private async toDoc(item: any): Promise<Doc | null> {
    if (!item || isExpired(item.ttl)) return null;
    let raw: string | undefined = item.d;
    if (item.spill) {
      const blob = await this.blobs.get(item.spill);
      raw = blob ? new TextDecoder().decode(blob.body) : undefined;
    }
    if (raw === undefined) return null;
    try { return { id: item.sk, data: JSON.parse(raw), createdAt: item.ca, updatedAt: item.ua }; } catch { return null; }
  }

  async get(collection: string, id: string) {
    const out = await this.db.send(new GetCommand({ TableName: this.table, Key: { pk: collection, sk: id }, ConsistentRead: true }));
    return this.toDoc(out.Item);
  }

  async list(collection: string) {
    const items: any[] = [];
    let start: Record<string, any> | undefined;
    do {
      const out = await this.db.send(new QueryCommand({
        TableName: this.table, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': collection },
        ExclusiveStartKey: start, ConsistentRead: true,
      }));
      items.push(...(out.Items || []));
      start = out.LastEvaluatedKey;
    } while (start);
    const docs = (await Promise.all(items.map((i) => this.toDoc(i)))).filter((d): d is Doc => !!d);
    return docs.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async put(collection: string, id: string, data: any, opts: PutOptions = {}) {
    const json = JSON.stringify(data);
    const ts = nowIso();
    const names: Record<string, string> = { '#ttl': 'ttl' };
    const values: Record<string, any> = { ':ua': opts.updatedAt || ts, ':ca': opts.createdAt || ts };
    const set = ['ua = :ua', 'ca = if_not_exists(ca, :ca)'];
    const remove: string[] = [];
    let spilled = false;
    if (Buffer.byteLength(json) > SPILL_BYTES) {
      const key = this.spillKey(collection, id);
      await this.blobs.put(key, new TextEncoder().encode(json), 'application/json');
      set.push('spill = :spill'); values[':spill'] = key; remove.push('d');
      spilled = true;
    } else {
      set.push('d = :d'); values[':d'] = json; remove.push('spill');
    }
    if (opts.expiresAt) { set.push('#ttl = :ttl'); values[':ttl'] = opts.expiresAt; } else remove.push('#ttl');
    const conditions: string[] = [];
    const nowSec = Math.floor(Date.now() / 1000);
    if (opts.ifNotExists) { conditions.push('(attribute_not_exists(pk) OR (attribute_exists(#ttl) AND #ttl < :now))'); values[':now'] = nowSec; }
    if (opts.ifUpdatedAt !== undefined) { conditions.push('ua = :expectUa'); values[':expectUa'] = opts.ifUpdatedAt; }
    try {
      const out = await this.db.send(new UpdateCommand({
        TableName: this.table, Key: { pk: collection, sk: id },
        UpdateExpression: `SET ${set.join(', ')} REMOVE ${remove.join(', ')}`,
        ConditionExpression: conditions.length ? conditions.join(' AND ') : undefined,
        ExpressionAttributeNames: names, ExpressionAttributeValues: values,
        ReturnValues: 'UPDATED_OLD',
      }));
      // The document used to be stored as a separate file and now fits: remove the file.
      if (!spilled && out.Attributes?.spill) await this.blobs.delete(out.Attributes.spill).catch(() => {});
      return true;
    } catch (e: any) {
      if (e?.name === 'ConditionalCheckFailedException') return false;
      throw e;
    }
  }

  async delete(collection: string, id: string) {
    const out = await this.db.send(new DeleteCommand({ TableName: this.table, Key: { pk: collection, sk: id }, ReturnValues: 'ALL_OLD' }));
    if (out.Attributes?.spill) await this.blobs.delete(out.Attributes.spill).catch(() => {});
  }

  async ping() {
    try { await this.db.send(new GetCommand({ TableName: this.table, Key: { pk: '_health', sk: 'ping' } })); return true; } catch { return false; }
  }
}
