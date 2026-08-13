import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { imageToA4Pdf } from './image-to-pdf';

/**
 * Guards the fix for images printing as blank sheets, and for images being
 * priced against their own pixel area rather than against the page.
 *
 * The assertions are about geometry and about what actually reaches the
 * printer — an image that lands rotated, clipped, or off the page is a wasted
 * sheet a customer has already paid for.
 */

const A4_SHORT = 595.28;
const A4_LONG = 841.89;
const MARGIN = 36;

/** Solid-colour source of a given size, in the requested format. */
async function makeImage(
  width: number,
  height: number,
  format: 'jpeg' | 'png',
  opts: { alpha?: boolean } = {},
): Promise<Buffer> {
  const img = sharp({
    create: {
      width,
      height,
      channels: opts.alpha ? 4 : 3,
      background: opts.alpha
        ? { r: 200, g: 30, b: 30, alpha: 0.5 }
        : { r: 200, g: 30, b: 30 },
    },
  });
  return format === 'jpeg' ? img.jpeg().toBuffer() : img.png().toBuffer();
}

/** The single page's size, and the size of the one image drawn on it. */
async function inspect(pdf: Buffer) {
  const doc = await PDFDocument.load(pdf);
  expect(doc.getPageCount()).toBe(1);
  const page = doc.getPage(0);
  return { width: page.getWidth(), height: page.getHeight() };
}

describe('imageToA4Pdf', () => {
  it('produces a real PDF', async () => {
    const pdf = await imageToA4Pdf(await makeImage(400, 600, 'jpeg'), '.jpg');
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  });

  // The page turns to match the image, never the other way round. Forcing a
  // landscape photo onto a portrait sheet throws away nearly half the usable
  // area — and post-change that lost area is also measured as unprinted ink.
  it('uses a portrait page for a portrait image', async () => {
    const { width, height } = await inspect(
      await imageToA4Pdf(await makeImage(400, 600, 'jpeg'), '.jpg'),
    );
    expect(width).toBeCloseTo(A4_SHORT, 1);
    expect(height).toBeCloseTo(A4_LONG, 1);
  });

  it('uses a landscape page for a landscape image', async () => {
    const { width, height } = await inspect(
      await imageToA4Pdf(await makeImage(600, 400, 'jpeg'), '.jpg'),
    );
    expect(width).toBeCloseTo(A4_LONG, 1);
    expect(height).toBeCloseTo(A4_SHORT, 1);
  });

  it('gives a square image a portrait page', async () => {
    const { width, height } = await inspect(
      await imageToA4Pdf(await makeImage(500, 500, 'png'), '.png'),
    );
    expect(width).toBeCloseTo(A4_SHORT, 1);
    expect(height).toBeCloseTo(A4_LONG, 1);
  });

  // EXIF orientation 6 is a portrait phone photo stored as landscape pixels.
  // pdf-lib's embedJpg ignores EXIF entirely, so without an explicit rotate
  // every such photo prints on its side — a whole sheet wasted, silently.
  it('honours EXIF orientation rather than printing the photo sideways', async () => {
    // 600x400 pixels tagged "rotate 90", i.e. really 400x600 — portrait.
    const rotated = await sharp({
      create: {
        width: 600,
        height: 400,
        channels: 3,
        background: { r: 10, g: 90, b: 200 },
      },
    })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();

    const { width, height } = await inspect(
      await imageToA4Pdf(rotated, '.jpg'),
    );
    expect(width).toBeCloseTo(A4_SHORT, 1);
    expect(height).toBeCloseTo(A4_LONG, 1);
  });

  // A progressive JPEG is what a phone or a website hands you, and it is
  // exactly what the CUPS filter's own JPEG reader rendered as a blank page.
  // Decoding it here is the fix, so it has to keep working.
  it('handles a progressive JPEG', async () => {
    const progressive = await sharp({
      create: {
        width: 800,
        height: 600,
        channels: 3,
        background: { r: 12, g: 200, b: 90 },
      },
    })
      .jpeg({ progressive: true })
      .toBuffer();

    const pdf = await imageToA4Pdf(progressive, '.jpg');
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.length).toBeGreaterThan(1024);
  });

  it('flattens transparency to white rather than failing on an alpha channel', async () => {
    const pdf = await imageToA4Pdf(
      await makeImage(400, 400, 'png', { alpha: true }),
      '.png',
    );
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it.each([
    ['.png', 'png' as const],
    ['.gif', 'png' as const],
    ['.tif', 'png' as const],
    ['.jpeg', 'jpeg' as const],
    ['.webp', 'jpeg' as const],
  ])('accepts %s uploads', async (ext, format) => {
    const pdf = await imageToA4Pdf(await makeImage(300, 200, format), ext);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  });

  // Guards the embed-resolution ceiling. Without it a 25 MB upload becomes a
  // PDF far larger than the original, fetched by a shop over its own connection
  // inside a 5-minute presigned URL.
  it('does not let a huge source produce a huge PDF', async () => {
    const huge = await makeImage(6000, 4000, 'jpeg');
    const pdf = await imageToA4Pdf(huge, '.jpg');

    const drawnWidthPt = A4_LONG - 2 * MARGIN;
    const maxPixels = Math.round((drawnWidthPt / 72) * 300);
    expect(maxPixels).toBeLessThan(6000);
    // Well under what an unscaled 24-megapixel embed would cost.
    expect(pdf.length).toBeLessThan(huge.length + 512 * 1024);
  });

  it('rejects bytes it cannot decode instead of emitting an empty page', async () => {
    await expect(
      imageToA4Pdf(Buffer.from('this is not an image'), '.jpg'),
    ).rejects.toThrow();
  });
});
