import { BadRequestException } from '@nestjs/common';
import { extname } from 'path';

/**
 * Upload admission control.
 *
 * Three separate jobs, deliberately not conflated:
 *   1. `resolveUploadExtension` — pick the extension from an allowlist. It is the
 *      ONLY thing allowed to influence the R2 object key.
 *   2. `assertContentMatchesExtension` — check the bytes really are that format,
 *      so `payload.exe` renamed to `.pdf` is refused before it reaches the worker.
 *   3. `sanitizeUploadFilename` — produce a safe display name for the DB.
 *
 * The extension set matches what the worker can actually process (see
 * `getFileType` in processor.ts). It is intentionally wider than the old
 * `src/lib/multer.ts` filter, which was dead code and never ran — narrowing to
 * its 4 types would have broken office and webp uploads that work today.
 */

export type UploadKind = 'pdf' | 'image' | 'office';

/** A byte-signature test at a given offset. */
type Signature = { offset: number; bytes: number[] };

/** ZIP container: .docx/.xlsx/.pptx and the OpenDocument formats. */
const PK_ZIP: Signature[] = [
  { offset: 0, bytes: [0x50, 0x4b, 0x03, 0x04] }, // normal
  { offset: 0, bytes: [0x50, 0x4b, 0x05, 0x06] }, // empty archive
  { offset: 0, bytes: [0x50, 0x4b, 0x07, 0x08] }, // spanned
];

/** Legacy Office (OLE2 compound file): .doc/.xls/.ppt */
const OLE2: Signature[] = [
  { offset: 0, bytes: [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] },
];

const TIFF: Signature[] = [
  { offset: 0, bytes: [0x49, 0x49, 0x2a, 0x00] }, // little-endian, II*\0
  { offset: 0, bytes: [0x4d, 0x4d, 0x00, 0x2a] }, // big-endian, MM\0*
];

const ALLOWED: Record<string, { kind: UploadKind; signatures: Signature[] }> = {
  '.pdf': {
    kind: 'pdf',
    signatures: [{ offset: 0, bytes: [0x25, 0x50, 0x44, 0x46] }], // %PDF
  },

  '.jpg': {
    kind: 'image',
    signatures: [{ offset: 0, bytes: [0xff, 0xd8, 0xff] }],
  },
  '.jpeg': {
    kind: 'image',
    signatures: [{ offset: 0, bytes: [0xff, 0xd8, 0xff] }],
  },
  '.png': {
    kind: 'image',
    signatures: [
      { offset: 0, bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
    ],
  },
  '.gif': {
    kind: 'image',
    signatures: [
      { offset: 0, bytes: [0x47, 0x49, 0x46, 0x38, 0x37, 0x61] }, // GIF87a
      { offset: 0, bytes: [0x47, 0x49, 0x46, 0x38, 0x39, 0x61] }, // GIF89a
    ],
  },
  // NOTE: `.bmp` is deliberately absent. It was accepted here, but sharp — the
  // only image decoder in the pipeline — has no BMP loader, so every BMP upload
  // has always died in the worker ~30s later and been recorded as FAILED with
  // no explanation the customer could act on. Rejecting it up front is the same
  // outcome delivered honestly and immediately. Nothing regresses: no BMP has
  // ever printed. Re-adding it means adding a decoder, not just this line.
  '.tif': { kind: 'image', signatures: TIFF },
  '.tiff': { kind: 'image', signatures: TIFF },
  '.webp': {
    kind: 'image',
    // RIFF....WEBP — the 4 length bytes at offset 4 are skipped, so BOTH of
    // these must match (see REQUIRES_ALL_SIGNATURES).
    signatures: [
      { offset: 0, bytes: [0x52, 0x49, 0x46, 0x46] },
      { offset: 8, bytes: [0x57, 0x45, 0x42, 0x50] },
    ],
  },

  '.docx': { kind: 'office', signatures: PK_ZIP },
  '.xlsx': { kind: 'office', signatures: PK_ZIP },
  '.pptx': { kind: 'office', signatures: PK_ZIP },
  '.odt': { kind: 'office', signatures: PK_ZIP },
  '.ods': { kind: 'office', signatures: PK_ZIP },
  '.odp': { kind: 'office', signatures: PK_ZIP },
  '.doc': { kind: 'office', signatures: OLE2 },
  '.xls': { kind: 'office', signatures: OLE2 },
  '.ppt': { kind: 'office', signatures: OLE2 },
};

/** WEBP needs *all* its signatures; every other format needs any one of them. */
const REQUIRES_ALL_SIGNATURES = new Set(['.webp']);

export const ALLOWED_UPLOAD_EXTENSIONS = Object.keys(ALLOWED);

/** Longest display name kept. Bounds the column and log lines. */
const MAX_FILENAME_LENGTH = 200;

/**
 * The extension to use, taken from an allowlist rather than parsed out of
 * attacker input. Only the FINAL extension counts, so `invoice.pdf.exe` is
 * rejected — its extension is `.exe` — instead of being accepted as a PDF.
 */
export function resolveUploadExtension(originalname: string): string {
  const ext = extname(originalname ?? '').toLowerCase();

  if (!ext || !(ext in ALLOWED)) {
    throw new BadRequestException(
      `Unsupported file type "${ext || '(none)'}". Allowed: ${ALLOWED_UPLOAD_EXTENSIONS.join(', ')}`,
    );
  }
  return ext;
}

/** True when `originalname` ends in an allowed extension. For multer's fileFilter. */
export function hasAllowedUploadExtension(originalname: string): boolean {
  return extname(originalname ?? '').toLowerCase() in ALLOWED;
}

/**
 * Which processing branch an extension belongs to, or null if it is not
 * accepted at all.
 *
 * The single source of truth for that question. The worker used to keep its own
 * copy of these lists, which is how `.bmp` came to be accepted on this side and
 * unprocessable on the other — two lists that had to agree, with nothing making
 * them. Callers that need the kind import it from here.
 */
export function uploadKindForExtension(ext: string): UploadKind | null {
  return ALLOWED[ext.toLowerCase()]?.kind ?? null;
}

/**
 * Verify the bytes really are the claimed format.
 *
 * An extension check on its own is cosmetic — the uploader chooses the extension.
 * This is what actually keeps a renamed executable or a polyglot out of the
 * worker's `libreoffice` and `gs` subprocesses.
 */
export function assertContentMatchesExtension(
  buffer: Buffer,
  ext: string,
): void {
  const spec = ALLOWED[ext];
  if (!spec) {
    throw new BadRequestException(`Unsupported file type "${ext}"`);
  }

  const matches = (sig: Signature) =>
    buffer.length >= sig.offset + sig.bytes.length &&
    sig.bytes.every((b, i) => buffer[sig.offset + i] === b);

  const ok = REQUIRES_ALL_SIGNATURES.has(ext)
    ? spec.signatures.every(matches)
    : spec.signatures.some(matches);

  if (!ok) {
    // Refuse without echoing any of the bytes back.
    throw new BadRequestException(
      `File contents do not match its "${ext}" extension`,
    );
  }
}

/**
 * Display name only. Never used to build a storage key or a filesystem path, but
 * still cleaned: it is echoed back to clients and written to logs.
 *
 * A codepoint filter rather than a regex literal — explicit about exactly what is
 * dropped, and nothing to mis-escape.
 */
export function sanitizeUploadFilename(originalname: string): string {
  // Last path segment, treating both separators as separators.
  const base = (originalname ?? '').split(/[\\/]/).pop() ?? '';

  let cleaned = '';
  for (const ch of base) {
    const code = ch.codePointAt(0)!;

    // C0 controls, DEL, C1 controls. Includes the CR/LF that would otherwise let
    // a filename forge extra lines in the logs.
    if (code <= 0x1f) continue;
    if (code >= 0x7f && code <= 0x9f) continue;

    // Unicode bidi overrides/isolates — used to make "x.exe" render as "x.pdf".
    if (code >= 0x202a && code <= 0x202e) continue;
    if (code >= 0x2066 && code <= 0x2069) continue;

    cleaned += ch;
  }

  // No leading dots: no hidden files, no bare "..".
  cleaned = cleaned.replace(/^\.+/, '').trim();

  const safe = cleaned === '' ? 'upload' : cleaned;
  return safe.slice(0, MAX_FILENAME_LENGTH);
}
