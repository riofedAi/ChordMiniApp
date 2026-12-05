import 'server-only';

import { randomUUID } from 'node:crypto';
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const MAX_AUDIO_BYTES = 50 * 1024 * 1024;
const PUT_URL_TTL_SECONDS = 15 * 60;
const GET_URL_TTL_SECONDS = 24 * 60 * 60;

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function getR2Config() {
  const accountId = requiredEnv('R2_ACCOUNT_ID');
  const bucket = requiredEnv('R2_BUCKET');
  const endpoint = process.env.R2_ENDPOINT?.trim()
    || `https://${accountId}.r2.cloudflarestorage.com`;

  return {
    accountId,
    bucket,
    client: new S3Client({
      region: process.env.R2_REGION || 'auto',
      endpoint,
      forcePathStyle: true,
      credentials: {
        accessKeyId: requiredEnv('R2_ACCESS_KEY_ID'),
        secretAccessKey: requiredEnv('R2_SECRET_ACCESS_KEY'),
      },
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    }),
  };
}

function safeExtension(filename: string): string {
  const extension = filename.split('.').pop()?.toLowerCase().replace(/[^a-z0-9]/g, '');
  return extension && extension.length <= 8 ? `.${extension}` : '.audio';
}

export async function createR2AudioUpload(sizeBytes: number, contentType: string, filename: string) {
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_AUDIO_BYTES) {
    throw new Error('Audio file must be between 1 byte and 50 MB.');
  }

  if (!contentType.startsWith('audio/')) {
    throw new Error('Unsupported audio content type.');
  }

  const { bucket, client } = getR2Config();
  const key = `temp/${Date.now()}-${randomUUID()}${safeExtension(filename)}`;

  const uploadUrl = await getSignedUrl(
    client,
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      ContentType: contentType,
      ContentLength: sizeBytes,
    }),
    {
      expiresIn: PUT_URL_TTL_SECONDS,
      signableHeaders: new Set(['content-type', 'content-length']),
    },
  );

  // This GET URL remains usable for re-analysis during the temporary retention window.
  const offloadUrl = await getSignedUrl(
    client,
    new GetObjectCommand({ Bucket: bucket, Key: key }),
    { expiresIn: GET_URL_TTL_SECONDS },
  );

  return { key, uploadUrl, offloadUrl, putExpiresIn: PUT_URL_TTL_SECONDS, getExpiresIn: GET_URL_TTL_SECONDS };
}
