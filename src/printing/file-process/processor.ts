// processor.ts
import * as dotenv from 'dotenv';
import * as path from 'path';
import { existsSync } from 'fs';

// Local runs read the repo-root .env; in containers the environment is
// supplied by compose `env_file:` and this file simply doesn't exist.
const localEnvPath = path.resolve(__dirname, '../../../../.env');
if (existsSync(localEnvPath)) dotenv.config({ path: localEnvPath });

import { validateEnv } from 'src/config/env.validation';
import { Worker, Job } from 'bullmq';
import { redisConnection } from 'src/lib/redis.config';
import { FileProcessStatus, PrismaClient } from 'src/generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { execFile } from 'child_process';
import { promisify } from 'util';
import {
  writeFile,
  readFile,
  unlink,
  mkdir,
  mkdtemp,
  readdir,
  rmdir,
  access,
} from 'fs/promises';
import { tmpdir } from 'os';
import { join, extname, basename } from 'path';
import sharp from 'sharp';
import { getR2ObjectBuffer, putR2Object } from 'src/r2/r2.client';
import { imageToA4Pdf } from './image-to-pdf';
import { uploadKindForExtension, type UploadKind } from './upload-validation';

const execFileAsync = promisify(execFile);

// Same fail-fast contract as the API: a worker with a broken .env must die at
// boot rather than dequeue jobs it cannot complete.
validateEnv(process.env as Record<string, unknown>);

// ── Prisma setup ──────────────────────────────────────────────────────────────
const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter });

// ── Constants ─────────────────────────────────────────────────────────────────

/**
 * Ghostscript rasterization DPI.
 * 150 DPI gives a good balance of accuracy vs. speed for coverage calculation.
 * At 150 DPI, an A4 page is 1240 × 1754 px = ~2.17 million pixels.
 * Increasing to 300 DPI quadruples pixel count and processing time.
 */
const RASTER_DPI = 150;

/**
 * Pixel brightness threshold (0–255) below which a pixel is considered "inked".
 * 240 means anything slightly off-white counts as ink.
 * Raise to 250 to ignore very light ink; lower to 220 to be more strict.
 */
const WHITE_THRESHOLD = 240;

/**
 * Hard cap on pages rasterized per PDF (docs/hardening-plan.md #37). Without
 * this, a small PDF holding tens of thousands of pages makes the worker
 * rasterize and pixel-count every one of them — unbounded CPU/time per job
 * regardless of the 25 MB upload size limit. Passed to Ghostscript as
 * `-dLastPage` so the excess pages are never rendered at all, not just
 * discarded after the fact.
 */
const MAX_PDF_PAGES = Number(process.env.WORKER_MAX_PDF_PAGES) || 500;

/**
 * Hard wall-clock cap per Ghostscript/LibreOffice child process. A
 * pathological PDF (deeply nested objects, huge vector paths) can stall
 * rasterization far past what page count alone predicts; this bounds a
 * single job's worst case regardless of cause.
 */
const JOB_TIMEOUT_MS = Number(process.env.WORKER_JOB_TIMEOUT_MS) || 120_000;

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Fetch the object bytes for a job.
 *
 * Prefers `fileKey` and reads through the S3 API with credentials, because the R2
 * bucket is private (docs/hardening-plan.md #2). `fileUrl` is the legacy path,
 * kept only for jobs enqueued before that change; it stops working the moment
 * public bucket access is disabled, which is intended.
 */
async function fetchJobBytes(job: {
  fileKey?: string | null;
  fileUrl?: string | null;
}): Promise<Buffer> {
  if (job.fileKey) {
    return getR2ObjectBuffer(job.fileKey);
  }
  if (job.fileUrl) {
    const res = await fetch(job.fileUrl);
    if (!res.ok) {
      throw new Error(
        `Failed to download legacy file URL: ${res.status} ${res.statusText}`,
      );
    }
    return Buffer.from(await res.arrayBuffer());
  }
  throw new Error('Job carries neither fileKey nor fileUrl');
}

async function writeToTemp(
  buffer: Buffer,
  suffix: string,
): Promise<{ tmpPath: string; fileSizeBytes: number }> {
  const tmpDir = join(tmpdir(), 'printo-workers');
  await mkdir(tmpDir, { recursive: true });
  const tmpPath = join(
    tmpDir,
    `job-${Date.now()}-${Math.random().toString(36).slice(2)}${suffix}`,
  );
  await writeFile(tmpPath, buffer);
  return { tmpPath, fileSizeBytes: buffer.byteLength };
}

async function safeUnlink(...paths: string[]) {
  for (const p of paths) {
    try {
      await unlink(p);
    } catch {}
  }
}

async function safeRmdir(dir: string) {
  try {
    await rmdir(dir, { recursive: true } as any);
  } catch {}
}

/**
 * The processing branch for an object key.
 *
 * Delegates to the upload allowlist rather than restating it. This function
 * used to carry its own copy of the extension lists, which had already drifted
 * from the one admission control uses — `.bmp` was accepted at upload and named
 * here as an image, but sharp cannot decode BMP, so those uploads were admitted
 * only to fail. One list, one place.
 */
function getFileType(url: string): UploadKind | 'unknown' {
  const ext = extname(url.split('?')[0].toLowerCase());
  return uploadKindForExtension(ext) ?? 'unknown';
}

/**
 * Rough pre-job time estimate shown in logs so you can spot slow jobs.
 *
 * PDF rasterization cost:
 *   GS at 150 DPI: ~1–2 s/page on a t3.small, scales with page count not file size.
 *   Pixel counting via sharp: ~50–100 ms/page.
 *
 * LibreOffice conversion:
 *   Cold start: 5–8 s baseline. Each additional MB of content: ~1–2 s extra.
 *   After conversion it goes through the PDF pipeline above.
 *
 * Image:
 *   sharp decode + re-encode into an A4 PDF, then the PDF pipeline above over
 *   its single page. Dominated by the rasterize, not by the wrapping.
 */
function estimateProcessingTime(
  fileType: UploadKind,
  fileSizeBytes: number,
): string {
  const mb = fileSizeBytes / (1024 * 1024);
  switch (fileType) {
    case 'pdf':
      // Can't know page count yet, so estimate from file size (~1 page per 100 KB for text PDFs)
      const estimatedPages = Math.max(1, Math.round(mb * 10));
      return `~${estimatedPages * 2}–${estimatedPages * 4} s (est. ${estimatedPages} pages @ ${RASTER_DPI} DPI)`;
    case 'image':
      return `~${(mb * 0.3 + 2).toFixed(1)}–${(mb * 0.5 + 4).toFixed(1)} s (A4 wrap + PDF pipeline)`;
    case 'office':
      return `~${Math.max(8, Math.round(mb * 2 + 8))}–${Math.max(15, Math.round(mb * 4 + 12))} s (LibreOffice + PDF pipeline)`;
  }
}

// ── Core: pixel-level ink area coverage ───────────────────────────────────────

/**
 * Count the fraction of pixels below WHITE_THRESHOLD in a grayscale image buffer.
 * Returns a value in [0, 1] representing the ink AREA percentage.
 *
 * Why grayscale?
 *   After GS renders to pnggray, each byte is a single luminance value (0 = black, 255 = white).
 *   A pixel is "inked" if its brightness < WHITE_THRESHOLD.
 *   This is a true area measurement: 0.15 means 15% of the page surface has ink on it.
 */
function computeAreaCoverage(data: Buffer, totalPixels: number): number {
  let inkPixels = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] < WHITE_THRESHOLD) inkPixels++;
  }
  return parseFloat((inkPixels / totalPixels).toFixed(5));
}

// ── PDF processing ────────────────────────────────────────────────────────────

/**
 * Rasterizes each PDF page to a grayscale PNG via Ghostscript, then counts
 * non-white pixels to compute ink AREA percentage per page.
 *
 * Why not gs inkcov?
 *   `inkcov` reports the *average ink density* per CMYK channel (0 = no ink,
 *   1 = fully saturated). A page with a single light-gray pixel covering the
 *   whole surface would report ~0.2 density — but 100% area coverage.
 *   Conversely, a page with one tiny black dot reports near-zero density but
 *   a tiny non-zero area. Area coverage is what actually determines ink cost.
 *
 * GS device: pnggray
 *   Renders each page as an 8-bit grayscale PNG.  White paper = 255.
 *   Output files: page-001.png, page-002.png, …
 */
async function processPdf(
  pdfPath: string,
): Promise<{ inkCoveragePct: number[]; totalPages: number }> {
  const outDir = join(tmpdir(), `printo-gs-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(outDir, { recursive: true });

  try {
    await execFileAsync(
      'gs',
      [
        '-dNOSAFER',
        '-dBATCH',
        '-dNOPAUSE',
        `-sDEVICE=pnggray`,
        `-r${RASTER_DPI}`,
        // Render one page past the cap, not the whole document — enough to
        // detect an oversized PDF without paying for the pages we're about
        // to reject anyway.
        `-dLastPage=${MAX_PDF_PAGES + 1}`,
        `-sOutputFile=${join(outDir, 'page-%03d.png')}`,
        pdfPath,
      ],
      { timeout: JOB_TIMEOUT_MS, killSignal: 'SIGKILL' },
    );

    const pageFiles = (await readdir(outDir))
      .filter((f) => f.startsWith('page-') && f.endsWith('.png'))
      .sort(); // lexicographic sort keeps page order

    if (pageFiles.length === 0) {
      throw new Error('Ghostscript produced no output pages — PDF may be corrupt or empty.');
    }

    if (pageFiles.length > MAX_PDF_PAGES) {
      throw new Error(
        `PDF exceeds the ${MAX_PDF_PAGES}-page processing limit`,
      );
    }

    const coverages: number[] = [];

    for (const file of pageFiles) {
      const pagePath = join(outDir, file);

      // sharp reads the grayscale PNG; channels=1 so each byte is one pixel
      const { data, info } = await sharp(pagePath)
        .grayscale()
        .raw()
        .toBuffer({ resolveWithObject: true });

      const totalPixels = info.width * info.height;
      coverages.push(computeAreaCoverage(data, totalPixels));
    }

    return { inkCoveragePct: coverages, totalPages: coverages.length };
  } finally {
    await safeRmdir(outDir);
  }
}

// ── Conversion to a printable PDF ─────────────────────────────────────────────
//
// Every upload becomes a PDF before anything else happens to it, because a PDF
// is the only thing the print client can reliably put on paper. The device runs
// `lp` on what it downloads and carries no filter chain of its own: an Office
// document was accepted by CUPS and then died inside the filter, which under
// the default ErrorPolicy=stop-printer disabled the queue and stalled every
// order behind it, and a JPEG came out as a blank sheet.
//
// The conversion is not new work. LibreOffice already ran here to count pages,
// and its output was deleted; it is now kept and uploaded. What is new is that
// the result is measured *and* served, so the pages priced are the pages
// printed.

/**
 * Convert an Office document to PDF via LibreOffice headless.
 *
 * `workDir` must be unique per job: LibreOffice derives the output name from
 * the input's basename, so two jobs sharing a directory can collide on it and
 * one silently reads the other's document.
 */
async function officeToPdf(
  officePath: string,
  workDir: string,
): Promise<string> {
  await execFileAsync(
    'libreoffice',
    ['--headless', '--convert-to', 'pdf', '--outdir', workDir, officePath],
    { timeout: JOB_TIMEOUT_MS, killSignal: 'SIGKILL' },
  );

  const convertedPdf = join(
    workDir,
    `${basename(officePath, extname(officePath))}.pdf`,
  );

  // LibreOffice exits 0 having produced nothing on some malformed inputs. Left
  // unchecked that surfaces further down as a Ghostscript error about a file it
  // cannot open, which sends whoever reads the log looking in the wrong place.
  try {
    await access(convertedPdf);
  } catch {
    throw new Error(
      `LibreOffice reported success but produced no PDF for ${basename(officePath)}`,
    );
  }

  return convertedPdf;
}

/** Wrap an image into a one-page A4 PDF. See image-to-pdf.ts for the reasoning. */
async function imageToPdf(
  imagePath: string,
  ext: string,
  workDir: string,
): Promise<string> {
  const pdfPath = join(workDir, 'page.pdf');
  await writeFile(pdfPath, await imageToA4Pdf(await readFile(imagePath), ext));
  return pdfPath;
}

// ── Main job processor ────────────────────────────────────────────────────────

const processJob = async (
  job: Job<{ fileKey?: string | null; fileUrl?: string | null; id: number }>,
) => {
  const { fileKey, fileUrl, id } = job.data;
  const pid = process.pid;
  const jobStart = Date.now();

  console.log('================================');
  console.log(`Worker PID: ${pid} | Job: ${job.id} | FileProcess: ${id}`);
  // Log the object key, never a presigned URL — a signed URL in a log line is a
  // bearer credential for the document.
  console.log(`Object: ${fileKey ?? '(legacy URL)'}`);

  // Type is decided from the stored name, which no longer has query-string noise
  // in it now that the key rather than a URL is the reference.
  const nameForType = fileKey ?? fileUrl ?? '';
  const fileType = getFileType(nameForType);
  console.log(`Detected file type: ${fileType}`);

  if (fileType === 'unknown') {
    throw new Error(`Unsupported file type for object: ${nameForType}`);
  }

  const cleanName = nameForType.split('?')[0];
  const ext = extname(cleanName);
  const extMap = {
    pdf: '.pdf',
    image: ext || '.img',
    office: ext,
  };

  // The row's jobId is the UUID both object keys are built from, so the
  // printable lands beside the original under a name derived the same way.
  const { jobId } = await prisma.fileProcess.findUniqueOrThrow({
    where: { id },
    select: { jobId: true },
  });

  console.log('Downloading file…');
  const buffer = await fetchJobBytes({ fileKey, fileUrl });
  const { tmpPath, fileSizeBytes } = await writeToTemp(
    buffer,
    extMap[fileType] || '.bin',
  );
  console.log(`Downloaded: ${tmpPath} (${(fileSizeBytes / 1024).toFixed(1)} KB)`);
  console.log(`Time estimate: ${estimateProcessingTime(fileType, fileSizeBytes)}`);

  const workDir = await mkdtemp(join(tmpdir(), 'printo-job-'));

  try {
    const processStart = Date.now();

    // Everything becomes a PDF first, then exactly one measurement path runs
    // over it. Images used to be measured against their own pixel area, which
    // priced a small photo as though it covered the whole sheet; now the thing
    // measured is the thing that goes on the paper.
    const pdfPath =
      fileType === 'pdf'
        ? tmpPath
        : fileType === 'office'
          ? await officeToPdf(tmpPath, workDir)
          : await imageToPdf(tmpPath, ext, workDir);

    const result = await processPdf(pdfPath);

    // A PDF upload is already printable, so it is served straight from its own
    // key — no duplicate object, and nothing extra to keep in step on delete.
    // The column means "the key to serve", not "the key of a converted file".
    const printableKey =
      fileType === 'pdf'
        ? fileKey
        : // Keyed by the row's UUID, so a retry overwrites this exact object
          // instead of orphaning the last attempt's.
          await putR2Object(
            `prints/${jobId}.pdf`,
            await readFile(pdfPath),
            'application/pdf',
          );

    const processDuration = ((Date.now() - processStart) / 1000).toFixed(2);
    const totalDuration = ((Date.now() - jobStart) / 1000).toFixed(2);

    console.log(
      `Coverage result (${result.totalPages} page${result.totalPages !== 1 ? 's' : ''}):`,
      result.inkCoveragePct.map((v, i) => `  page ${i + 1}: ${(v * 100).toFixed(2)}%`).join('\n'),
    );
    console.log(`Printable: ${printableKey}`);
    console.log(`Processing: ${processDuration}s | Total (incl. download): ${totalDuration}s`);

    // DONE is written only once a printable key exists. It is the signal that
    // lets a file be added to an order, so a DONE row with nothing printable
    // behind it is the original bug relocated rather than fixed.
    await prisma.fileProcess.update({
      where: { id },
      data: {
        inkCoveragePct: result.inkCoveragePct,
        totalPages: result.totalPages,
        printableKey,
        status: FileProcessStatus.DONE,
      },
    });

    console.log(`Job finished: ${job.id} | PID: ${pid}`);
    console.log('================================');

    return result;
  } catch (err) {
    await prisma.fileProcess
      .update({
        where: { id },
        data: { status: FileProcessStatus.FAILED },
      })
      .catch(() => {});

    console.error(`Job failed: ${job.id} | PID: ${pid}`, err);
    throw err;
  } finally {
    await safeUnlink(tmpPath);
    await safeRmdir(workDir);
  }
};

// ── Worker bootstrap ──────────────────────────────────────────────────────────

const queueName = 'file-process';

const worker = new Worker(queueName, processJob, {
  connection: redisConnection,
  concurrency: 2,
});

worker.on('completed', (job) => {
  console.log(`Job completed: ${job.id} | PID: ${process.pid}`);
});

worker.on('failed', (job, err) => {
  console.error(`Job failed: ${job?.id}`, err.message);
});

// Surface connection health so a dropped/reconnecting Redis link is visible.
worker.on('ready', () => {
  console.log(`Worker connected to Redis and ready | PID: ${process.pid}`);
});

worker.on('error', (err) => {
  console.error('Worker error:', err);
});

worker.on('stalled', (jobId) => {
  console.warn(`Job stalled: ${jobId}`);
});

// ── Liveness heartbeat ────────────────────────────────────────────────────────
//
// The worker has no HTTP surface, so Docker's HEALTHCHECK reads this file
// instead. It is only refreshed when the worker is actually running AND Redis
// answers a PING — which is precisely the "silently stopped consuming" failure
// mode that `maxRetriesPerRequest: null` in redis.config.ts guards against.
// A stale file (> 60s) means the container is unhealthy and Docker restarts it.

const HEARTBEAT_FILE = process.env.WORKER_HEARTBEAT_FILE ?? '/tmp/worker-heartbeat';
const HEARTBEAT_INTERVAL_MS = 15_000;

const heartbeat = setInterval(() => {
  void (async () => {
    try {
      if (!worker.isRunning()) return;
      const client = await worker.client;
      if ((await client.ping()) !== 'PONG') return;
      await writeFile(HEARTBEAT_FILE, String(Date.now()));
    } catch (err) {
      console.error('Heartbeat failed:', (err as Error).message);
    }
  })();
}, HEARTBEAT_INTERVAL_MS);
heartbeat.unref();

// ── Graceful shutdown ─────────────────────────────────────────────────────────
//
// Without this, `docker compose up -d` during a deploy SIGTERMs the container
// mid-job and the in-flight FileProcess row is left stuck in PROCESSING until
// BullMQ's stall timeout. `worker.close()` waits for active jobs to finish.

let shuttingDown = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received — finishing active jobs before exit…`);
    clearInterval(heartbeat);
    void (async () => {
      try {
        await worker.close();
        await prisma.$disconnect();
      } catch (err) {
        console.error('Error during shutdown:', err);
      } finally {
        process.exit(0);
      }
    })();
  });
}

console.log(`Worker started for queue "${queueName}" | PID: ${process.pid}`);