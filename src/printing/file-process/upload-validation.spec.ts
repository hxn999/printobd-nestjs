import { BadRequestException } from '@nestjs/common';
import {
  assertContentMatchesExtension,
  hasAllowedUploadExtension,
  resolveUploadExtension,
  sanitizeUploadFilename,
  uploadKindForExtension,
  ALLOWED_UPLOAD_EXTENSIONS,
} from './upload-validation';

/**
 * Guards docs/hardening-plan.md #3. The traversal cases matter most: before this,
 * `originalname` was interpolated straight into the R2 object key.
 */
describe('resolveUploadExtension', () => {
  it.each(['a.pdf', 'a.PDF', 'a.PdF', 'photo.jpeg', 'doc.docx', 'sheet.ods'])
    ('accepts %s', (name) => {
      expect(resolveUploadExtension(name)).toBe(
        `.${name.split('.').pop()!.toLowerCase()}`,
      );
    });

  it.each([
    ['double extension', 'invoice.pdf.exe'],
    ['no extension', 'invoice'],
    ['bare dotfile', '.pdf'],
    ['executable', 'run.sh'],
    ['svg (script-bearing)', 'x.svg'],
    ['archive', 'x.zip'],
    ['empty', ''],
  ])('rejects %s', (_label, name) => {
    expect(() => resolveUploadExtension(name)).toThrow(BadRequestException);
  });

  it('rejects a traversal filename rather than deriving a key from it', () => {
    expect(() => resolveUploadExtension('../../etc/passwd')).toThrow(
      BadRequestException,
    );
  });

  it('does not treat a path-embedded allowed extension as the final extension', () => {
    expect(() => resolveUploadExtension('a.pdf/../../evil.exe')).toThrow(
      BadRequestException,
    );
  });

  it('hasAllowedUploadExtension agrees with resolveUploadExtension', () => {
    for (const name of ['a.pdf', 'a.exe', 'a', 'a.PNG']) {
      let resolved = true;
      try {
        resolveUploadExtension(name);
      } catch {
        resolved = false;
      }
      expect(hasAllowedUploadExtension(name)).toBe(resolved);
    }
  });
});

describe('assertContentMatchesExtension', () => {
  const pdf = Buffer.from('%PDF-1.7\nrest');
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]);
  const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]);
  const ole2 = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  const webp = Buffer.concat([
    Buffer.from('RIFF'),
    Buffer.from([0x24, 0x00, 0x00, 0x00]),
    Buffer.from('WEBP'),
  ]);
  const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]);

  it.each([
    ['.pdf', pdf],
    ['.png', png],
    ['.jpg', jpeg],
    ['.jpeg', jpeg],
    ['.docx', zip],
    ['.odt', zip],
    ['.doc', ole2],
    ['.webp', webp],
  ])('accepts genuine %s content', (ext, buf) => {
    expect(() => assertContentMatchesExtension(buf, ext)).not.toThrow();
  });

  it('rejects an ELF binary renamed to .pdf', () => {
    expect(() => assertContentMatchesExtension(elf, '.pdf')).toThrow(
      BadRequestException,
    );
  });

  it('rejects a PDF renamed to .png (extension/content mismatch either way)', () => {
    expect(() => assertContentMatchesExtension(pdf, '.png')).toThrow(
      BadRequestException,
    );
  });

  it('rejects an empty buffer', () => {
    expect(() => assertContentMatchesExtension(Buffer.alloc(0), '.pdf')).toThrow(
      BadRequestException,
    );
  });

  it('rejects a buffer shorter than the signature', () => {
    expect(() =>
      assertContentMatchesExtension(Buffer.from([0x25, 0x50]), '.pdf'),
    ).toThrow(BadRequestException);
  });

  it('requires WEBP to match both RIFF and WEBP markers, not just RIFF', () => {
    const riffOnly = Buffer.concat([
      Buffer.from('RIFF'),
      Buffer.from([0x24, 0x00, 0x00, 0x00]),
      Buffer.from('AVI '),
    ]);
    expect(() => assertContentMatchesExtension(riffOnly, '.webp')).toThrow(
      BadRequestException,
    );
  });

  it('rejects an extension outside the allowlist even with matching bytes', () => {
    expect(() => assertContentMatchesExtension(pdf, '.exe')).toThrow(
      BadRequestException,
    );
  });
});

describe('sanitizeUploadFilename', () => {
  it.each([
    ['strips posix traversal', '../../etc/passwd', 'passwd'],
    ['strips windows paths', 'C:\\Users\\me\\secret.pdf', 'secret.pdf'],
    ['strips a mixed path', 'a/b\\c/report.pdf', 'report.pdf'],
    ['drops leading dots', '...hidden.pdf', 'hidden.pdf'],
    ['trims surrounding space', '  spaced.pdf  ', 'spaced.pdf'],
    ['keeps a normal name', 'Lecture Notes 3.pdf', 'Lecture Notes 3.pdf'],
    ['keeps non-ascii text', 'বাংলা.pdf', 'বাংলা.pdf'],
  ])('%s', (_label, input, expected) => {
    expect(sanitizeUploadFilename(input)).toBe(expected);
  });

  it('removes CR/LF so a filename cannot forge a log line', () => {
    const forged = 'a.pdf\n[Nest] ERROR fake log line';
    const result = sanitizeUploadFilename(forged);
    expect(result).not.toMatch(/[\r\n]/);
    expect(result).toBe('a.pdf[Nest] ERROR fake log line');
  });

  it('removes NUL and other control characters', () => {
    expect(sanitizeUploadFilename('a\u0000b\u0007c.pdf')).toBe('abc.pdf');
  });

  it('removes bidi overrides used to disguise an extension', () => {
    // "fdp.exe" wrapped in RLO renders as "exe.pdf" in many UIs.
    expect(sanitizeUploadFilename('\u202Efdp.exe')).toBe('fdp.exe');
  });

  it('caps length at 200 characters', () => {
    const long = 'a'.repeat(500) + '.pdf';
    expect(sanitizeUploadFilename(long)).toHaveLength(200);
  });

  it('falls back to "upload" when nothing survives', () => {
    expect(sanitizeUploadFilename('../../')).toBe('upload');
    expect(sanitizeUploadFilename('...')).toBe('upload');
    expect(sanitizeUploadFilename('')).toBe('upload');
  });
});

/**
 * The kind lookup is the single source of truth for which processing branch an
 * upload takes. The worker used to keep its own copy of these lists, and the
 * two had already drifted — which is exactly how `.bmp` came to be accepted
 * here and unprocessable there.
 */
describe('uploadKindForExtension', () => {
  it.each(['.pdf'])('classifies %s as pdf', (ext) => {
    expect(uploadKindForExtension(ext)).toBe('pdf');
  });

  it.each(['.jpg', '.jpeg', '.png', '.gif', '.tif', '.tiff', '.webp'])(
    'classifies %s as image',
    (ext) => {
      expect(uploadKindForExtension(ext)).toBe('image');
    },
  );

  it.each([
    '.docx',
    '.xlsx',
    '.pptx',
    '.odt',
    '.ods',
    '.odp',
    '.doc',
    '.xls',
    '.ppt',
  ])('classifies %s as office', (ext) => {
    expect(uploadKindForExtension(ext)).toBe('office');
  });

  it('is case-insensitive', () => {
    expect(uploadKindForExtension('.PDF')).toBe('pdf');
    expect(uploadKindForExtension('.JPEG')).toBe('image');
  });

  it('returns null for anything not accepted', () => {
    expect(uploadKindForExtension('.exe')).toBeNull();
    expect(uploadKindForExtension('')).toBeNull();
  });

  // Every accepted extension must have a branch that can process it, or the
  // upload is admitted only to fail minutes later with nothing the customer
  // can act on.
  it('covers every allowed extension', () => {
    for (const ext of ALLOWED_UPLOAD_EXTENSIONS) {
      expect(uploadKindForExtension(ext)).not.toBeNull();
    }
  });
});

/**
 * `.bmp` was accepted here for as long as this allowlist existed, but sharp —
 * the only image decoder in the pipeline — has no BMP loader, so every BMP
 * upload was admitted, queued, and recorded FAILED ~30s later with nothing the
 * customer could act on. Rejecting it at the door is the same outcome told
 * honestly. Re-adding it means adding a decoder, not just the table entry.
 */
describe('.bmp is not accepted', () => {
  it('is absent from the allowlist', () => {
    expect(ALLOWED_UPLOAD_EXTENSIONS).not.toContain('.bmp');
    expect(hasAllowedUploadExtension('photo.bmp')).toBe(false);
  });

  it('is rejected at upload rather than failing in the worker', () => {
    expect(() => resolveUploadExtension('photo.bmp')).toThrow(
      BadRequestException,
    );
  });
});
