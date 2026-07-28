import { Injectable, Logger } from '@nestjs/common';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { getR2Bucket, getR2Client } from './r2.client';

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
@Injectable()
export class R2Service {
  private readonly logger = new Logger(R2Service.name);

  /**
   * Presigned GET lifetime: long enough to start a download, short enough that a
   * URL leaked through a log or a Referer header is near-worthless.
   */
  static readonly DOWNLOAD_URL_TTL_SECONDS = 300;

  async uploadFile(file: Express.Multer.File, key: string): Promise<string> {
    await getR2Client().send(
      new PutObjectCommand({
        Bucket: getR2Bucket(),
        Key: key,
        Body: file.buffer,
        ContentType: file.mimetype,
      }),
    );

    // The key, not a URL. Callers that want a link must presign one.
    return key;
  }

  /**
   * Short-lived, credentialed download URL for a single object.
   *
   * This method authorises nothing — the caller MUST have already verified that
   * the requester is entitled to this object.
   */
  async getSignedDownloadUrl(
    key: string,
    ttlSeconds: number = R2Service.DOWNLOAD_URL_TTL_SECONDS,
  ): Promise<string> {
    return getSignedUrl(
      getR2Client(),
      new GetObjectCommand({ Bucket: getR2Bucket(), Key: key }),
      { expiresIn: ttlSeconds },
    );
  }
}
