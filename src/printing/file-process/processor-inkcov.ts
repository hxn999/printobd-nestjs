// processor.ts
import * as dotenv from 'dotenv';
import * as path from 'path';

dotenv.config({ path: path.resolve(__dirname, '../../../../.env') });

import { Worker, Job } from 'bullmq';
import { redisConnection } from 'src/lib/redis.config';
import { FileProcessStatus, PrismaClient } from 'src/generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { writeFile, unlink, mkdir } from 'fs/promises';
import { tmpdir } from 'os';
import { join, extname } from 'path';
import sharp from 'sharp';

const execFileAsync = promisify(execFile);

// ── Prisma setup ─────────────────────────────────────────────────────────────
const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter });

// ── Helpers ───────────────────────────────────────────────────────────────────

async function downloadToTemp(
  fileUrl: string,
  suffix: string,
): Promise<string> {
  const res = await fetch(fileUrl);
  if (!res.ok)
    throw new Error(`Failed to download file: ${res.status} ${res.statusText}`);
  const buffer = Buffer.from(await res.arrayBuffer());
  const tmpDir = join(tmpdir(), 'printo-workers');
  await mkdir(tmpDir, { recursive: true });
  const tmpPath = join(
    tmpDir,
    `job-${Date.now()}-${Math.random().toString(36).slice(2)}${suffix}`,
  );
  await writeFile(tmpPath, buffer);
  return tmpPath;
}

async function safeUnlink(...paths: string[]) {
  for (const p of paths) {
    try {
      await unlink(p);
    } catch {}
  }
}

function getFileType(url: string): 'pdf' | 'image' | 'office' | 'unknown' {
  // Strip query params (S3/R2 signed URLs have them)
  const clean = url.split('?')[0].toLowerCase();
  const ext = extname(clean);
  const imageExts = [
    '.jpg',
    '.jpeg',
    '.png',
    '.webp',
    '.tiff',
    '.tif',
    '.bmp',
    '.gif',
  ];
  const officeExts = [
    '.doc',
    '.docx',
    '.xls',
    '.xlsx',
    '.ppt',
    '.pptx',
    '.odt',
    '.ods',
    '.odp',
  ];
  if (ext === '.pdf') return 'pdf';
  if (imageExts.includes(ext)) return 'image';
  if (officeExts.includes(ext)) return 'office';
  return 'unknown';
}

function cmykToGrayCoverage(
  c: number,
  m: number,
  y: number,
  k: number,
): number {
  const r = (1 - c) * (1 - k);
  const g = (1 - m) * (1 - k);
  const b = (1 - y) * (1 - k);
  const luminance = 0.299 * r + 0.587 * g + 0.114 * b;
  return parseFloat((1 - luminance).toFixed(5));
}

// ── PDF processing (GS) ───────────────────────────────────────────────────────

async function processPdf(
  pdfPath: string,
): Promise<{ inkCoveragePct: number[]; totalPages: number }> {
  const { stdout } = await execFileAsync('gs', [
    '-o',
    '-',
    '-sDEVICE=inkcov',
    '-dNOSAFER',
    '-dBATCH',
    '-dNOPAUSE',
    pdfPath,
  ]);

  const coverages: number[] = [];
  for (const line of stdout.split('\n')) {
    const m = line.match(
      /^\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+CMYK/,
    );
    if (m) {
      const [, c, mg, y, k] = m.map(Number);
      coverages.push(cmykToGrayCoverage(c, mg, y, k));
    }
  }

  return {
    inkCoveragePct: coverages,
    totalPages: coverages.length,
  };
}

// ── Image processing (sharp) ──────────────────────────────────────────────────

async function processImage(
  imagePath: string,
): Promise<{ inkCoveragePct: number[]; totalPages: number }> {
  const { data, info } = await sharp(imagePath)
    .flatten({ background: '#ffffff' }) // flatten transparency → white bg
    .removeAlpha()
    .toColorspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });

  const pixelCount = info.width * info.height;
  let totalInk = 0;

  for (let i = 0; i < data.length; i += info.channels) {
    const r = data[i] / 255;
    const g = data[i + 1] / 255;
    const b = data[i + 2] / 255;
    const luminance = 0.299 * r + 0.587 * g + 0.114 * b;
    totalInk += 1 - luminance;
  }

  const coverage = parseFloat((totalInk / pixelCount).toFixed(5));
  return {
    inkCoveragePct: [coverage],
    totalPages: 1,
  };
}

// ── Office processing (LibreOffice → PDF → GS) ────────────────────────────────

async function processOffice(
  officePath: string,
): Promise<{ inkCoveragePct: number[]; totalPages: number }> {
  const outDir = join(tmpdir(), 'printo-workers');
  await mkdir(outDir, { recursive: true });

  // LibreOffice converts the file to PDF in outDir
  await execFileAsync('libreoffice', [
    '--headless',
    '--convert-to',
    'pdf',
    '--outdir',
    outDir,
    officePath,
  ]);

  // LibreOffice names the output after the input filename
  const baseName = path.basename(officePath, path.extname(officePath));
  const convertedPdf = join(outDir, `${baseName}.pdf`);

  try {
    return await processPdf(convertedPdf);
  } finally {
    await safeUnlink(convertedPdf);
  }
}

// ── Main job processor ────────────────────────────────────────────────────────

const processJob = async (job: Job<{ fileUrl: string; id: number }>) => {
  const { fileUrl, id } = job.data;
  const pid = process.pid;

  console.log('================================');
  console.log('Worker PID:', pid);
  console.log('Processing job:', job.id, '| FileProcess ID:', id);
  console.log('File URL:', fileUrl);

  const fileType = getFileType(fileUrl);
  console.log('Detected file type:', fileType);

  if (fileType === 'unknown') {
    throw new Error(`Unsupported file type for URL: ${fileUrl}`);
  }

  const extMap = {
    pdf: '.pdf',
    image: '.img',
    office: path.extname(fileUrl.split('?')[0]),
  };
  const tmpPath = await downloadToTemp(fileUrl, extMap[fileType] || '.bin');

  console.log('Downloaded to:', tmpPath);

  try {
    let result: { inkCoveragePct: number[]; totalPages: number };

    if (fileType === 'pdf') {
      result = await processPdf(tmpPath);
    } else if (fileType === 'image') {
      result = await processImage(tmpPath);
    } else {
      result = await processOffice(tmpPath);
    }

    console.log('Coverage result:', result);

    await prisma.fileProcess.update({
      where: { id },
      data: {
        inkCoveragePct: result.inkCoveragePct,
        totalPages: result.totalPages,
        status: FileProcessStatus.DONE,
      },
    });

    console.log('Job finished:', job.id, '| PID:', pid);
    console.log('================================');

    return result;
  } catch (err) {
    // Mark as failed in DB so the frontend knows
    await prisma.fileProcess
      .update({
        where: { id },
        data: { status: FileProcessStatus.FAILED },
      })
      .catch(() => {}); // don't mask original error

    console.error('Job failed:', job.id, '| PID:', pid, err);
    throw err;
  } finally {
    await safeUnlink(tmpPath);
  }
};

// ── Worker bootstrap ──────────────────────────────────────────────────────────

const queueName = 'file-process';

const worker = new Worker(queueName, processJob, {
  connection: redisConnection,
  concurrency: 2, // process 2 jobs simultaneously — tune to your EC2 vCPUs
});

worker.on('completed', (job) => {
  console.log('Job completed:', job.id, '| PID:', process.pid);
});

worker.on('failed', (job, err) => {
  console.error('Job failed:', job?.id, err.message);
});

console.log(`Worker started for queue "${queueName}" | PID: ${process.pid}`);
