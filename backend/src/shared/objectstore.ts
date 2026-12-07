import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, CreateBucketCommand } from '@aws-sdk/client-s3';

/** Files (sheet images, admit-card PDFs, photos) live here, never in Postgres. */
export interface ObjectStore {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Buffer | undefined>;
  exists(key: string): Promise<boolean>;
}

export class MemoryObjectStore implements ObjectStore {
  objects = new Map<string, { body: Buffer; contentType: string }>();
  async put(key: string, body: Buffer, contentType: string) { this.objects.set(key, { body, contentType }); }
  async get(key: string) { return this.objects.get(key)?.body; }
  async exists(key: string) { return this.objects.has(key); }
}

export class S3ObjectStore implements ObjectStore {
  private s3: S3Client;
  constructor(endpoint: string, private bucket: string, accessKeyId: string, secretAccessKey: string) {
    this.s3 = new S3Client({ endpoint, region: 'us-east-1', forcePathStyle: true, credentials: { accessKeyId, secretAccessKey } });
  }
  async init() {
    for (let i = 0; ; i++) {
      try {
        await this.s3.send(new CreateBucketCommand({ Bucket: this.bucket }));
        return;
      } catch (e: any) {
        const code = e?.name ?? e?.Code;
        if (code === 'BucketAlreadyOwnedByYou' || code === 'BucketAlreadyExists') return;
        if (i > 30) throw e;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }
  async put(key: string, body: Buffer, contentType: string) {
    await this.s3.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }));
  }
  async get(key: string) {
    try {
      const r = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      return Buffer.from(await r.Body!.transformToByteArray());
    } catch (e: any) {
      if (e?.name === 'NoSuchKey') return undefined;
      throw e;
    }
  }
  async exists(key: string) {
    try {
      await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch { return false; }
  }
}
