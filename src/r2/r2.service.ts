import { Injectable, Logger } from '@nestjs/common';
import { DeleteObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { getR2Bucket, getR2Client, putR2Object } from './r2.client';

/**
 * Customer documents live in a PRIVATE bucket.
 *
 * `uploadFile` returns the object *key*, not a URL — there is deliberately no
 * method here that produces a durable link. Reads go through
 * `getSignedDownloadUrl`, which mints a URL that expires in minutes and is only
 * ever handed to a caller whose ownership has already been checked.
 *
 * OPERATIONAL PREREQUISITE: public access on the R2 bucket must be turned off in
 * the Cloudflare dashboard and the r2.dev / custom public domain unbound. Until
 * that is done, objects uploaded before this change stay publicly readable by
 * anyone holding (or guessing) their URL. See docs/hardening-plan.md #2.
 */
/**
 * Build a `Content-Disposition` value that survives a filename containing
 * quotes, backslashes, newlines or non-ASCII.
 *
 * The name reaching here is a customer-supplied upload name. It is already
 * sanitised for display (`sanitizeUploadFilename`), but this is a *header*: a
 * stray quote ends the parameter early and a stray newline splits the header,
 * so it is escaped again at the point of use rather than trusted second-hand.
 *
 * Both forms are emitted, per RFC 6266: a plain ASCII `filename` every client
 * understands, and a `filename*` carrying the real UTF-8 name for those that do.
 */
function contentDisposition(filename: string): string {
  const ascii = filename
    .replace(/[^\x20-\x7e]/g, '_') // non-ASCII, and every control character
    .replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

@Injectable()
export class R2Service {
  private readonly logger = new Logger(R2Service.name);

  /**
   * Presigned GET lifetime: long enough to start a download, short enough that a
   * URL leaked through a log or a Referer header is near-worthless.
   */
  static readonly DOWNLOAD_URL_TTL_SECONDS = 300;

  /**
   * Upload one multipart file. Delegates to `putR2Object` so the worker, which
   * has no Nest injector and uploads plain buffers, shares exactly this path.
   *
   * The key, not a URL. Callers that want a link must presign one.
   */
  async uploadFile(file: Express.Multer.File, key: string): Promise<string> {
    return putR2Object(
      key,
      file.buffer,
      file.mimetype || 'application/octet-stream',
    );
  }

  /**
   * Short-lived, credentialed download URL for a single object.
   *
   * This method authorises nothing — the caller MUST have already verified that
   * the requester is entitled to this object.
   *
   * `overrides` set the response headers R2 sends with the object. The download
   * path needs them because the key it signs is no longer the key the file was
   * uploaded under: a `.docx` upload is served as its converted PDF, and
   * without an override the browser would save PDF bytes under the original
   * `.docx` name.
   */
  async getSignedDownloadUrl(
    key: string,
    ttlSeconds: number = R2Service.DOWNLOAD_URL_TTL_SECONDS,
    overrides?: { contentType?: string; filename?: string },
  ): Promise<string> {
    return getSignedUrl(
      getR2Client(),
      new GetObjectCommand({
        Bucket: getR2Bucket(),
        Key: key,
        ResponseContentType: overrides?.contentType,
        ResponseContentDisposition: overrides?.filename
          ? contentDisposition(overrides.filename)
          : undefined,
      }),
      { expiresIn: ttlSeconds },
    );
  }

  /**
   * Remove one object.
   *
   * There was no delete method here at all, so `DELETE /file-process/:id`
   * removed the database row and left the customer's document in the bucket
   * indefinitely — every deleted upload, and every re-upload forced by an
   * abandoned checkout, leaked one object. That is both unbounded storage growth
   * and a document nobody can see, account for, or delete any more, since the
   * key only ever existed on the row that was just dropped.
   *
   * Returns rather than throws on failure. The caller has already removed the
   * row the key came from; turning a bucket hiccup into a 500 would tell the
   * customer their delete failed when the only thing they can observe about it
   * already succeeded. S3 deletes are idempotent, so a retry costs nothing.
   */
  async deleteObject(key: string): Promise<boolean> {
    try {
      await getR2Client().send(
        new DeleteObjectCommand({ Bucket: getR2Bucket(), Key: key }),
      );
      return true;
    } catch (err) {
      this.logger.error(
        `Could not delete R2 object ${key}; it is now orphaned: ${String(err)}`,
      );
      return false;
    }
  }
}
