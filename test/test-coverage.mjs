// test-coverage.mjs
// Usage: node test-coverage.mjs <file-path>
// Example: node test-coverage.mjs ./my-doc.pdf

import sharp from 'sharp';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { writeFile, unlink, mkdir, readdir, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join, extname, basename } from 'path';

const execFileAsync = promisify(execFile);

const A4_W = 1240;
const A4_H = 1754;

// ── Helpers ───────────────────────────────────────────────────────────────────

function getFileType(filePath) {
  const ext = extname(filePath).toLowerCase();
  const imageExts = ['.jpg', '.jpeg', '.png', '.webp', '.tiff', '.tif', '.bmp', '.gif'];
  const officeExts = ['.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp'];
  if (ext === '.pdf') return 'pdf';
  if (imageExts.includes(ext)) return 'image';
  if (officeExts.includes(ext)) return 'office';
  return 'unknown';
}

function cmykToGrayCoverage(c, m, y, k) {
  const r = (1 - c) * (1 - k);
  const g = (1 - m) * (1 - k);
  const b = (1 - y) * (1 - k);
  const luminance = 0.299 * r + 0.587 * g + 0.114 * b;
  return parseFloat((1 - luminance).toFixed(5));
}

async function safeRm(p) {
  try { await rm(p, { recursive: true, force: true }); } catch {}
}

// ── Core: A4 area coverage ────────────────────────────────────────────────────

async function measureA4Coverage(imagePath) {
  const meta = await sharp(imagePath).metadata();
  const srcW = meta.width;
  const srcH = meta.height;

  const scale = Math.min(1, A4_W / srcW, A4_H / srcH);
  const dstW = Math.round(srcW * scale);
  const dstH = Math.round(srcH * scale);
  const left = Math.round((A4_W - dstW) / 2);
  const top  = Math.round((A4_H - dstH) / 2);

  let contentBuf;
  if (scale < 1) {
    contentBuf = await sharp(imagePath).resize(dstW, dstH, { fit: 'fill' }).ensureAlpha().png().toBuffer();
  } else {
    contentBuf = await sharp(imagePath).ensureAlpha().png().toBuffer();
  }

  const { data, info } = await sharp({
    create: { width: A4_W, height: A4_H, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } },
  })
    .composite([{ input: contentBuf, left, top }])
    .raw()
    .toBuffer({ resolveWithObject: true });

  const ch = info.channels;
  let inkInContent = 0;

  for (let py = 0; py < A4_H; py++) {
    for (let px = 0; px < A4_W; px++) {
      if (px < left || px >= left + dstW || py < top || py >= top + dstH) continue;
      const idx = (py * A4_W + px) * ch;
      const r = data[idx], g = data[idx + 1], b = data[idx + 2], a = data[idx + 3];
      if (a < 200 || r < 240 || g < 240 || b < 240) inkInContent++;
    }
  }

  const contentPixels = dstW * dstH;
  return {
    scale: parseFloat(scale.toFixed(4)),
    placedSize: `${dstW}×${dstH}`,
    areaCoveragePct: parseFloat(((contentPixels / (A4_W * A4_H)) * 100).toFixed(2)),
    inkCoveragePct:  parseFloat(((inkInContent / contentPixels) * 100).toFixed(2)),
    effectiveCoveragePct: parseFloat(((inkInContent / (A4_W * A4_H)) * 100).toFixed(2)),
  };
}

// ── PDF ───────────────────────────────────────────────────────────────────────

async function processPdf(pdfPath) {
  // Pass 1: CMYK ink density via GS inkcov
  const { stdout } = await execFileAsync('gs', [
    '-o', '-', '-sDEVICE=inkcov', '-dNOSAFER', '-dBATCH', '-dNOPAUSE', pdfPath,
  ]);

  const inkCoverages = [];
  for (const line of stdout.split('\n')) {
    const m = line.match(/^\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+CMYK/);
    if (m) {
      const [, c, mg, y, k] = m.map(Number);
      inkCoverages.push(cmykToGrayCoverage(c, mg, y, k));
    }
  }

  // Pass 2: rasterize → area coverage
  const tmpDir = join(tmpdir(), `printo-test-${Date.now()}`);
  await mkdir(tmpDir, { recursive: true });

  try {
    await execFileAsync('gs', [
      '-dNOPAUSE', '-dBATCH', '-dSAFER',
      '-sDEVICE=png16m', '-r150',
      `-sOutputFile=${join(tmpDir, 'page-%03d.png')}`,
      pdfPath,
    ]);

    const pageFiles = (await readdir(tmpDir))
      .filter(f => f.startsWith('page-') && f.endsWith('.png'))
      .sort();

    const pages = [];
    for (let i = 0; i < pageFiles.length; i++) {
      const m = await measureA4Coverage(join(tmpDir, pageFiles[i]));
      pages.push({ page: i + 1, inkCoveragePct: inkCoverages[i] ?? 0, ...m });
    }
    return pages;
  } finally {
    await safeRm(tmpDir);
  }
}

// ── Image ─────────────────────────────────────────────────────────────────────

async function processImage(imagePath) {
  const { data, info } = await sharp(imagePath)
    .flatten({ background: '#ffffff' })
    .removeAlpha()
    .toColorspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });

  let totalInk = 0;
  for (let i = 0; i < data.length; i += info.channels) {
    const r = data[i] / 255, g = data[i + 1] / 255, b = data[i + 2] / 255;
    totalInk += 1 - (0.299 * r + 0.587 * g + 0.114 * b);
  }
  const inkCoveragePct = parseFloat((totalInk / (info.width * info.height) * 100).toFixed(2));

  const area = await measureA4Coverage(imagePath);
  return [{ page: 1, inkCoveragePct, ...area }];
}

// ── Office ────────────────────────────────────────────────────────────────────

async function processOffice(officePath) {
  const outDir = join(tmpdir(), `printo-test-${Date.now()}`);
  await mkdir(outDir, { recursive: true });

  try {
    await execFileAsync('libreoffice', [
      '--headless', '--convert-to', 'pdf', '--outdir', outDir, officePath,
    ]);
    const pdfPath = join(outDir, basename(officePath, extname(officePath)) + '.pdf');
    return await processPdf(pdfPath);
  } finally {
    await safeRm(outDir);
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const filePath = process.argv[2];
  if (!filePath) {
    console.error('Usage: node test-coverage.mjs <file-path>');
    process.exit(1);
  }

  const fileType = getFileType(filePath);
  if (fileType === 'unknown') {
    console.error(`Unsupported file type: ${extname(filePath)}`);
    process.exit(1);
  }

  console.log(`\nFile     : ${filePath}`);
  console.log(`Type     : ${fileType}`);
  console.log(`A4 canvas: ${A4_W}×${A4_H}px @ 150 DPI\n`);

  let pages;
  if (fileType === 'pdf')        pages = await processPdf(filePath);
  else if (fileType === 'image') pages = await processImage(filePath);
  else                           pages = await processOffice(filePath);

  for (const p of pages) {
    console.log(`── Page ${p.page} ${'─'.repeat(40)}`);
    console.log(`  Scale applied    : ${p.scale === 1 ? 'none (fits A4)' : `${p.scale}× (scaled down)`}`);
    console.log(`  Placed size      : ${p.placedSize}px`);
    console.log(`  Area coverage    : ${p.areaCoveragePct}%   ← content rect / A4`);
    console.log(`  Ink coverage     : ${p.inkCoveragePct}%   ← inked px / content rect`);
    console.log(`  Effective ink    : ${p.effectiveCoveragePct}%   ← inked px / full A4`);
  }

  if (pages.length > 1) {
    const avg = (key) => (pages.reduce((s, p) => s + p[key], 0) / pages.length).toFixed(2);
    console.log(`\n── Averages across ${pages.length} pages ${'─'.repeat(25)}`);
    console.log(`  Area coverage    : ${avg('areaCoveragePct')}%`);
    console.log(`  Ink coverage     : ${avg('inkCoveragePct')}%`);
    console.log(`  Effective ink    : ${avg('effectiveCoveragePct')}%`);
  }

  console.log('');
}

main().catch((err) => { console.error(err); process.exit(1); });
