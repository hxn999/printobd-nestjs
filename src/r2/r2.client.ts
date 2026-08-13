import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

/**
 * Plain, framework-free R2 access shared by the Nest API (via R2Service) and the
 * standalone BullMQ worker (src/printing/file-process/processor.ts), which has no
 * Nest injector.
 *
 * The bucket is private: nothing here produces a durable public URL, and the
 * worker fetches object bytes with credentials rather than over a public URL.
 */

let cached: S3Client | null = null;

export function getR2Client(): S3Client {
  if (cached) return cached;

  const endpoint = process.env.R2_ENDPOINT;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;

  if (!endpoint || !accessKeyId || !secretAccessKey) {
    // validateEnv() already enforces these at boot in both processes; this is a
    // guard against a caller that bypassed it.
    throw new Error(
      'R2 is not configured (R2_ENDPOINT / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY)',
    );
  }

  cached = new S3Client({
    region: 'auto',
    endpoint,
    credentials: { accessKeyId, secretAccessKey },
  });
  return cached;
}

export function getR2Bucket(): string {
  const bucket = process.env.R2_BUCKET;
  if (!bucket) throw new Error('R2_BUCKET is not configured');
  return bucket;
}

/**
 * Write one object.
 *
 * The only upload primitive, so bucket and credential resolution live in one
 * place. Both callers need it: `R2Service.uploadFile` for the API's multipart
 * upload, and the standalone worker for the converted printable PDF — the
 * worker has no Nest injector and so cannot reach R2Service at all.
 *
 * Returns the key, never a URL. The bucket is private and nothing here is
 * allowed to produce a durable link.
 */
export async function putR2Object(
  key: string,
  body: Buffer,
  contentType = 'application/octet-stream',
): Promise<string> {
  await getR2Client().send(
    new PutObjectCommand({
      Bucket: getR2Bucket(),
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
  );
  return key;
}

/**
 * Download an object's bytes using credentials. Used by the worker, which must
 * keep working once public bucket access is switched off.
 */
export async function getR2ObjectBuffer(key: string): Promise<Buffer> {
  const res = await getR2Client().send(
    new GetObjectCommand({ Bucket: getR2Bucket(), Key: key }),
  );
  if (!res.Body) {
    throw new Error(`R2 object ${key} returned an empty body`);
  }
  // Node stream -> Buffer. `transformToByteArray` is provided by the SDK's
  // stream mixin in Node runtimes.
  const bytes = await res.Body.transformToByteArray();
  return Buffer.from(bytes);
}
