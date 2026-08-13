import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';

/**
 * Wrap a single image into a one-page A4 PDF.
 *
 * WHY THIS EXISTS
 * The print client prints by running `lp` on whatever bytes it downloads, and
 * it is the backend's job to make sure those bytes are something a printer can
 * render. Handing CUPS the raw image did not do that: a JPEG went through the
 * filter chain's own JPEG reader and came out as a blank sheet — progressive
 * and CMYK JPEGs, both of which phones and the web produce constantly, are
 * exactly what that reader handles worst. PNG happened to work, which is why
 * the failure looked format-specific rather than structural.
 *
 * Decoding here with sharp and re-encoding to baseline sRGB removes that whole
 * class of problem: the image is decoded by a library that handles every
 * variant, and what reaches the printer is a PDF — the one path already proven
 * to print.
 *
 * It also fixes the measurement. Ink coverage used to be computed against the
 * image's own pixel area, so a small photo scored as though it covered the
 * whole sheet. Now the image sits on a real A4 page and the existing PDF
 * pipeline measures what will actually be laid down on paper.
 *
 * Pure: Buffer in, Buffer out, no fs and no env, so the standalone BullMQ
 * worker can call it directly and it can be tested without either.
 */

/** A4 at 72 points per inch, the PDF user-space unit. */
const A4_SHORT_PT = 595.28;
const A4_LONG_PT = 841.89;

/**
 * Margin on every side. 36pt = 0.5in, comfortably outside the ~4-5mm
 * non-printable edge every laser printer has, so nothing that was priced gets
 * silently clipped by the hardware.
 */
const PAGE_MARGIN_PT = 36;

/**
 * Ceiling on the embedded raster's resolution, measured against its *drawn*
 * size rather than its pixel count. 300 DPI is beyond what these printers
 * resolve, so anything above it is bytes the device downloads over a shop's
 * connection and then throws away — a 25 MB TIFF would otherwise become a
 * 40 MB PDF fetched inside a 5-minute presigned URL.
 */
const MAX_EMBED_DPI = 300;

/** Sources worth JPEG's lossy compression; everything else re-encodes as PNG. */
const PHOTOGRAPHIC = new Set(['.jpg', '.jpeg', '.webp']);

export async function imageToA4Pdf(
  input: Buffer,
  ext: string,
): Promise<Buffer> {
  // `animated: false` takes the first frame of an animated GIF or WebP. A print
  // is one sheet; there is no meaningful way to render the rest.
  const meta = await sharp(input, { animated: false }).metadata();
  if (!meta.width || !meta.height) {
    throw new Error(`Could not read image dimensions (format=${meta.format})`);
  }

  // EXIF orientations 5-8 are the quarter turns, which swap the axes. The
  // dimensions must be corrected here because the fit below is computed before
  // the pipeline runs, and `.rotate()` will have applied the turn by then.
  let width = meta.width;
  let height = meta.height;
  if (meta.orientation && meta.orientation >= 5) {
    [width, height] = [height, width];
  }

  // Rotate the PAGE to match the image, never the image to match the page. A
  // landscape photo forced onto a portrait sheet loses nearly half the usable
  // area, and post-change that lost area is also measured as unprinted ink.
  const landscape = width > height;
  const pageWidth = landscape ? A4_LONG_PT : A4_SHORT_PT;
  const pageHeight = landscape ? A4_SHORT_PT : A4_LONG_PT;

  const boxWidth = pageWidth - 2 * PAGE_MARGIN_PT;
  const boxHeight = pageHeight - 2 * PAGE_MARGIN_PT;

  // Contain, not cover: the whole image must be on the page. Upscaling is
  // allowed on purpose — "print my photo" means fill the sheet, and a customer
  // who uploads a small image expects a print, not a stamp in the corner.
  const scale = Math.min(boxWidth / width, boxHeight / height);
  const drawWidth = width * scale;
  const drawHeight = height * scale;

  let pipeline = sharp(input, { animated: false })
    // No argument: apply whatever the EXIF orientation says. Mandatory —
    // embedJpg ignores EXIF entirely, so without this every phone photo taken
    // in portrait prints on its side.
    .rotate()
    // Transparency becomes paper, matching what the printer will do with it and
    // what the old coverage calculation assumed.
    .flatten({ background: '#ffffff' })
    // CMYK JPEGs embed with inverted colours otherwise.
    .toColourspace('srgb');

  const maxPixels = Math.round((drawWidth / 72) * MAX_EMBED_DPI);
  if (width > maxPixels) {
    pipeline = pipeline.resize({ width: maxPixels, withoutEnlargement: true });
  }

  const photographic = PHOTOGRAPHIC.has(ext.toLowerCase());
  const encoded = photographic
    ? // 4:4:4 keeps chroma at full resolution. The default 4:2:0 is tuned for
      // screens at arm's length and shows on paper, particularly on the
      // saturated edges in a screenshot or a logo.
      await pipeline
        .jpeg({ quality: 92, chromaSubsampling: '4:4:4' })
        .toBuffer()
    : // Line art, screenshots and anything with flat colour: JPEG ringing is
      // visible on paper here, and the artefacts would also register as ink the
      // customer is then charged for.
      await pipeline.png({ compressionLevel: 9 }).toBuffer();

  const doc = await PDFDocument.create();
  const page = doc.addPage([pageWidth, pageHeight]);
  const image = photographic
    ? await doc.embedJpg(encoded)
    : await doc.embedPng(encoded);

  page.drawImage(image, {
    x: (pageWidth - drawWidth) / 2,
    y: (pageHeight - drawHeight) / 2,
    width: drawWidth,
    height: drawHeight,
  });

  return Buffer.from(await doc.save());
}
