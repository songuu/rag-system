/**
 * S3-compatible binary offload adapter for large source-only documents (0057+).
 *
 * Prevents multi-megabyte raw PDFs/DOCXs (up to 50 MB) from inflating
 * PostgreSQL WAL, vacuum pressure, and backup volume when an S3-compatible
 * object store (AWS S3, SeaweedFS, Garage, RustFS, or R2) is configured.
 *
 * Default backend remains `postgres` so existing local and integration setups
 * require zero extra infrastructure.
 */

import { createHash } from 'node:crypto';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

export type SourceBlobBackend = 'postgres' | 's3';

export interface SourceBlobOffloadConfig {
  backend: SourceBlobBackend;
  thresholdBytes: number;
  bucket?: string;
  region?: string;
  endpoint?: string;
  prefix: string;
  forcePathStyle: boolean;
}

export interface StoredSourceBlobPointer {
  storage: SourceBlobBackend;
  sha256: string;
  byteSize: number;
  bucket?: string;
  objectKey?: string;
  inlineBytes?: Buffer;
}

export const DEFAULT_SOURCE_BLOB_S3_THRESHOLD_BYTES = 1024 * 1024; // 1 MiB

export function resolveSourceBlobOffloadConfig(
  env: Record<string, string | undefined> = process.env
): SourceBlobOffloadConfig {
  const rawBackend = (env.RAG_SOURCE_BLOB_STORE || 'postgres').trim().toLowerCase();
  if (rawBackend !== 'postgres' && rawBackend !== 's3') {
    throw new Error(`Unsupported RAG_SOURCE_BLOB_STORE: ${rawBackend}`);
  }
  const thresholdRaw = env.RAG_SOURCE_BLOB_S3_THRESHOLD_BYTES?.trim();
  const parsedThreshold = thresholdRaw ? Number(thresholdRaw) : DEFAULT_SOURCE_BLOB_S3_THRESHOLD_BYTES;
  const thresholdBytes = Number.isSafeInteger(parsedThreshold) && parsedThreshold >= 0
    ? parsedThreshold
    : DEFAULT_SOURCE_BLOB_S3_THRESHOLD_BYTES;
  const bucket = env.RAG_SOURCE_BLOB_S3_BUCKET?.trim();
  const region = env.RAG_SOURCE_BLOB_S3_REGION?.trim() || 'us-east-1';
  const endpoint = env.RAG_SOURCE_BLOB_S3_ENDPOINT?.trim() || undefined;
  const prefix = (env.RAG_SOURCE_BLOB_S3_PREFIX || 'rag-source-blobs/v1').replace(/^\/+|\/+$/g, '');
  const forcePathStyle = env.RAG_SOURCE_BLOB_S3_FORCE_PATH_STYLE?.trim().toLowerCase() !== 'false';

  if (rawBackend === 's3' && !bucket) {
    throw new Error('RAG_SOURCE_BLOB_S3_BUCKET is required when RAG_SOURCE_BLOB_STORE=s3.');
  }

  return {
    backend: rawBackend,
    thresholdBytes,
    bucket,
    region,
    endpoint,
    prefix,
    forcePathStyle,
  };
}

export function buildContentAddressedObjectKey(input: {
  prefix: string;
  tenantId: string;
  corpusId: string;
  sha256Hex: string;
}): string {
  const cleanSegment = (value: string, label: string) => {
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(value)) {
      throw new Error(`Invalid S3 key segment for ${label}`);
    }
    return value;
  };
  if (!/^[a-f0-9]{64}$/.test(input.sha256Hex)) {
    throw new Error('Invalid sha256 digest for content-addressed blob key.');
  }
  const tenant = cleanSegment(input.tenantId, 'tenantId');
  const corpus = cleanSegment(input.corpusId, 'corpusId');
  const shard = input.sha256Hex.slice(0, 2);
  return `${input.prefix}/${tenant}/${corpus}/${shard}/${input.sha256Hex}.bin`;
}

export interface SourceBlobS3Port {
  putObject(input: { bucket: string; key: string; body: Buffer; contentType: string; sha256Hex: string }): Promise<void>;
  getObject(input: { bucket: string; key: string }): Promise<Buffer>;
}

export function createAwsSourceBlobS3Port(config: SourceBlobOffloadConfig, env: NodeJS.ProcessEnv = process.env): SourceBlobS3Port {
  const accessKeyId = env.RAG_SOURCE_BLOB_S3_ACCESS_KEY_ID?.trim() || env.AWS_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.RAG_SOURCE_BLOB_S3_SECRET_ACCESS_KEY?.trim() || env.AWS_SECRET_ACCESS_KEY?.trim();
  const client = new S3Client({
    region: config.region || 'us-east-1',
    ...(config.endpoint ? { endpoint: config.endpoint } : {}),
    forcePathStyle: config.forcePathStyle,
    ...(accessKeyId && secretAccessKey ? { credentials: { accessKeyId, secretAccessKey } } : {}),
  });

  return {
    async putObject({ bucket, key, body, contentType, sha256Hex }) {
      await client.send(new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        Metadata: { sha256: sha256Hex },
      }));
    },
    async getObject({ bucket, key }) {
      const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      const bytes = await response.Body?.transformToByteArray();
      if (!bytes) throw new Error(`Missing S3 object body for ${key}`);
      return Buffer.from(bytes);
    },
  };
}

export async function storeSourceBlobWithOffload(input: {
  tenantId: string;
  corpusId: string;
  contentType: string;
  bytes: Buffer;
  config?: SourceBlobOffloadConfig;
  s3Port?: SourceBlobS3Port;
}): Promise<StoredSourceBlobPointer> {
  const config = input.config ?? resolveSourceBlobOffloadConfig();
  const sha256Hex = createHash('sha256').update(input.bytes).digest('hex');
  const sha256 = `sha256:${sha256Hex}`;

  if (config.backend !== 's3' || input.bytes.length < config.thresholdBytes) {
    return {
      storage: 'postgres',
      sha256,
      byteSize: input.bytes.length,
      inlineBytes: input.bytes,
    };
  }

  const bucket = config.bucket!;
  const objectKey = buildContentAddressedObjectKey({
    prefix: config.prefix,
    tenantId: input.tenantId,
    corpusId: input.corpusId,
    sha256Hex,
  });
  const s3 = input.s3Port ?? createAwsSourceBlobS3Port(config);
  await s3.putObject({
    bucket,
    key: objectKey,
    body: input.bytes,
    contentType: input.contentType,
    sha256Hex,
  });

  return {
    storage: 's3',
    sha256,
    byteSize: input.bytes.length,
    bucket,
    objectKey,
  };
}

export async function readSourceBlobWithIntegrity(input: {
  pointer: StoredSourceBlobPointer;
  config?: SourceBlobOffloadConfig;
  s3Port?: SourceBlobS3Port;
}): Promise<Buffer> {
  let bytes: Buffer;
  if (input.pointer.storage === 'postgres') {
    if (!input.pointer.inlineBytes) throw new Error('Inline PostgreSQL blob bytes are missing.');
    bytes = input.pointer.inlineBytes;
  } else {
    if (!input.pointer.bucket || !input.pointer.objectKey) {
      throw new Error('S3 blob pointer is missing bucket or objectKey.');
    }
    const config = input.config ?? resolveSourceBlobOffloadConfig();
    const s3 = input.s3Port ?? createAwsSourceBlobS3Port(config);
    bytes = await s3.getObject({ bucket: input.pointer.bucket, key: input.pointer.objectKey });
  }

  const actualDigest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  if (actualDigest !== input.pointer.sha256 || bytes.length !== input.pointer.byteSize) {
    throw new Error('Source blob integrity check failed: digest or byte length mismatch.');
  }
  return bytes;
}
