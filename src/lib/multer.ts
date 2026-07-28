import { BadRequestException } from '@nestjs/common';
import { MulterOptions } from '@nestjs/platform-express/multer/interfaces/multer-options.interface';
import { memoryStorage } from 'multer';
import {
  ALLOWED_UPLOAD_EXTENSIONS,
  hasAllowedUploadExtension,
} from 'src/printing/file-process/upload-validation';

/**
 * Upload limits for `POST /file-process`.
 *
 * This object used to be exported and never referenced — `FileInterceptor('file')`
 * was called with no options and there was no `MulterModule.register`, so in
 * practice there was NO size limit and NO type filter at all. It is now passed
 * explicitly at the interceptor (see file-process.controller.ts).
 *
 * `fileFilter` is a cheap first pass on the filename only; multer runs it before
 * the body is buffered, so the real content check (magic bytes) happens in
 * FileProcessService.create once the buffer exists.
 */

/** Default cap. Printing jobs are routinely larger than the 5 MB this file used to claim. */
const DEFAULT_MAX_UPLOAD_MB = 25;

function maxUploadBytes(): number {
  const configured = Number(process.env.MAX_UPLOAD_MB);
  const mb =
    Number.isFinite(configured) && configured > 0
      ? configured
      : DEFAULT_MAX_UPLOAD_MB;
  return Math.floor(mb * 1024 * 1024);
}

export const multerConfig: MulterOptions = {
  storage: memoryStorage(),
  fileFilter: (_req, file, callback) => {
    if (!hasAllowedUploadExtension(file.originalname)) {
      return callback(
        new BadRequestException(
          `Unsupported file type. Allowed: ${ALLOWED_UPLOAD_EXTENSIONS.join(', ')}`,
        ),
        false,
      );
    }
    callback(null, true);
  },
  limits: {
    fileSize: maxUploadBytes(),
    // One file, one field, no filename longer than this. Bounds what multer will
    // buffer before any of our code runs.
    files: 1,
    fields: 4,
    fieldNameSize: 100,
  },
};
