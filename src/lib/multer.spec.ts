import { BadRequestException } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { multerConfig } from './multer';
import { ALLOWED_UPLOAD_EXTENSIONS } from 'src/printing/file-process/upload-validation';
import { FileProcessController } from 'src/printing/file-process/file-process.controller';

/**
 * Guards docs/hardening-plan.md #3, upload-limits half, and Tier 5's
 * "over-limit rejected".
 *
 * This config used to be exported and never referenced: `FileInterceptor('file')`
 * was called with no options and there was no `MulterModule.register`, so the
 * endpoint had **no size limit and no type filter at all**. Two things therefore
 * need asserting, and the second is the one that actually regressed: that the
 * limits are right, and that they are *wired*.
 */
describe('multerConfig', () => {
  const filter = (originalname: string) =>
    new Promise<{ error: unknown; accepted: unknown }>((resolve) => {
      multerConfig.fileFilter!(
        {} as any,
        { originalname } as Express.Multer.File,
        (error: unknown, accepted: unknown) => resolve({ error, accepted }),
      );
    });

  const MB = 1024 * 1024;

  describe('limits', () => {
    it('caps the file size at 25 MB by default', () => {
      // Deliberately not the 5 MB the dead version of this file claimed —
      // printing jobs are routinely larger, and narrowing it would break
      // uploads that work today.
      expect(multerConfig.limits!.fileSize).toBe(25 * MB);
    });

    it('takes the cap from MAX_UPLOAD_MB', () => {
      const previous = process.env.MAX_UPLOAD_MB;
      jest.resetModules();
      process.env.MAX_UPLOAD_MB = '5';
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const reloaded = require('./multer').multerConfig as typeof multerConfig;
        expect(reloaded.limits!.fileSize).toBe(5 * MB);
      } finally {
        if (previous === undefined) delete process.env.MAX_UPLOAD_MB;
        else process.env.MAX_UPLOAD_MB = previous;
        jest.resetModules();
      }
    });

    it.each(['0', '-1', 'lots', ''])(
      'falls back to the default rather than trusting MAX_UPLOAD_MB=%s',
      (value) => {
        // A misconfigured value must not become "no limit" — 0 would reject every
        // upload and a NaN would previously have propagated into multer.
        const previous = process.env.MAX_UPLOAD_MB;
        jest.resetModules();
        process.env.MAX_UPLOAD_MB = value;
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const reloaded = require('./multer')
            .multerConfig as typeof multerConfig;
          expect(reloaded.limits!.fileSize).toBe(25 * MB);
        } finally {
          if (previous === undefined) delete process.env.MAX_UPLOAD_MB;
          else process.env.MAX_UPLOAD_MB = previous;
          jest.resetModules();
        }
      },
    );

    it('bounds what multer buffers before any of our code runs', () => {
      // The size cap alone is not enough: without these a caller could send
      // hundreds of parts, or a megabyte-long field name.
      expect(multerConfig.limits).toMatchObject({
        files: 1,
        fieldNameSize: 100,
      });
      expect(multerConfig.limits!.fields).toBeLessThanOrEqual(10);
    });

    it('keeps the file in memory so the magic-byte check has a buffer', () => {
      // `assertContentMatchesExtension` reads `file.buffer`. Disk storage would
      // leave it undefined and the content check would silently do nothing.
      expect(multerConfig.storage).toBeDefined();
      expect(typeof (multerConfig.storage as any)._handleFile).toBe('function');
    });
  });

  describe('fileFilter', () => {
    it.each(ALLOWED_UPLOAD_EXTENSIONS)('accepts %s', async (ext) => {
      await expect(filter(`document${ext}`)).resolves.toEqual({
        error: null,
        accepted: true,
      });
    });

    it('accepts an uppercase extension', async () => {
      await expect(filter('REPORT.PDF')).resolves.toEqual({
        error: null,
        accepted: true,
      });
    });

    it.each([
      'payload.exe',
      'diagram.svg',
      'bundle.zip',
      'run.sh',
      'archive.tar.gz',
      'noextension',
      'trailing.',
      '../../etc/passwd',
    ])('rejects %s', async (name) => {
      const { error, accepted } = await filter(name);

      expect(error).toBeInstanceOf(BadRequestException);
      expect(accepted).toBe(false);
    });

    it('rejects on the final extension only, so a double extension cannot pass', async () => {
      // `invoice.pdf.exe` must not be read as a PDF.
      expect((await filter('invoice.pdf.exe')).accepted).toBe(false);
      // The converse is fine: the bytes are still checked in the service.
      expect((await filter('payload.exe.pdf')).accepted).toBe(true);
    });

    it('names the allowed types in the error, without echoing the filename', async () => {
      const { error } = await filter('<script>.exe');

      const message = (error as BadRequestException).message;
      expect(message).toContain('.pdf');
      expect(message).not.toContain('script');
    });
  });

  /**
   * The regression this whole file exists for. `FileInterceptor('file')` with no
   * second argument type-checks and runs perfectly happily — it just enforces
   * nothing. So asserting the config's contents is only half the job; the other
   * half is that the upload route is holding it.
   */
  it('is actually wired into the upload route', () => {
    const interceptors: any[] = Reflect.getMetadata(
      '__interceptors__',
      FileProcessController.prototype.create,
    );

    expect(interceptors).toHaveLength(1);

    // The mixin closes over the options and hands them to multer, so the live
    // multer instance is where the effective limits can be read back.
    const wired = new interceptors[0]().multer;
    const unconfigured = new (FileInterceptor('file') as any)().multer;

    // What the unwired version looked like — no limits object at all.
    expect(unconfigured.limits).toBeUndefined();

    expect(wired.limits).toEqual(multerConfig.limits);
    expect(wired.limits.fileSize).toBe(25 * MB);
  });
});
