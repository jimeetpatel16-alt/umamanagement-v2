// Amazon S3 file storage. The bucket blocks all public access and encrypts
// every object (set up by the CloudFormation template); the app streams files
// to users after checking their permissions.
import { DeleteObjectCommand, GetObjectCommand, GetObjectTaggingCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { BlobInfo, BlobStore } from './types.js';

export class S3BlobStore implements BlobStore {
  private s3: S3Client;
  constructor(private bucket: string, region?: string) {
    this.s3 = new S3Client({ region });
  }

  async put(key: string, body: Uint8Array, contentType: string, meta: Record<string, string> = {}) {
    await this.s3.send(new PutObjectCommand({
      Bucket: this.bucket, Key: key, Body: body, ContentType: contentType, Metadata: meta,
      ServerSideEncryption: 'AES256',
    }));
  }

  async get(key: string) {
    try {
      const out = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      const body = new Uint8Array(await out.Body!.transformToByteArray());
      return { body, info: { contentType: out.ContentType || 'application/octet-stream', size: body.length, tags: await this.tags(key) } };
    } catch (e: any) {
      if (e?.name === 'NoSuchKey' || e?.$metadata?.httpStatusCode === 404) return null;
      throw e;
    }
  }

  async head(key: string): Promise<BlobInfo | null> {
    try {
      const out = await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { contentType: out.ContentType || 'application/octet-stream', size: Number(out.ContentLength || 0), tags: await this.tags(key) };
    } catch (e: any) {
      if (e?.name === 'NotFound' || e?.$metadata?.httpStatusCode === 404) return null;
      throw e;
    }
  }

  private async tags(key: string) {
    try {
      const t = await this.s3.send(new GetObjectTaggingCommand({ Bucket: this.bucket, Key: key }));
      return Object.fromEntries((t.TagSet || []).map((x) => [x.Key || '', x.Value || '']));
    } catch { return {}; }
  }

  async delete(key: string) {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }
}
