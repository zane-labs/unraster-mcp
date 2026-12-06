import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  MAX_IMAGE_BYTES,
  MAX_IMAGE_PIXELS,
  readImageDimensions,
} from './image-meta.mjs';

const execFileAsync = promisify(execFile);

function commandExists(cmd) {
  try {
    const whichCmd = process.platform === 'win32' ? 'where' : 'which';
    execFileSync(whichCmd, [cmd], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function detectPdfBackends() {
  return {
    pdftoppm: commandExists('pdftoppm'),
    pdfinfo: commandExists('pdfinfo'),
    notebooklmSlides: commandExists('notebooklm-slides'),
    uvx: commandExists('uvx'),
    gs: commandExists('gs'),
  };
}

/**
 * Estimates total PDF page count via pdfinfo or lightweight PDF byte scan.
 * @param {string} pdfPath
 * @returns {number | null}
 */
export function getPdfPageCount(pdfPath) {
  if (commandExists('pdfinfo')) {
    try {
      const out = execFileSync('pdfinfo', [pdfPath], {
        encoding: 'utf8',
        timeout: 15_000,
      });
      const m = /^Pages:\s+(\d+)/m.exec(out);
      if (m) return Number(m[1]);
    } catch {
      // Fall through to lightweight scan.
    }
  }
  try {
    const buf = readFileSync(pdfPath);
    const latin = buf.toString('latin1');
    // Look for max /Count N on /Pages nodes, or count /Type /Page leaves.
    const counts = [
      ...latin.matchAll(/\/Type\s*\/Pages\b[\s\S]{0,400}?\/Count\s+(\d+)/g),
    ].map((m) => Number(m[1]));
    if (counts.length > 0) return Math.max(...counts);
    const pages = latin.match(/\/Type\s*\/Page\b(?!s)/g);
    return pages ? pages.length : null;
  } catch {
    return null;
  }
}

/**
 * Parses 1-based page specs like "1-3,5", "-3", "4-", "all".
 * @param {string | undefined} spec
 * @param {number | null} totalPages
 * @returns {number[] | null} null means all pages
 */
export function parsePageSpec(spec, totalPages) {
  const cleaned = String(spec || '').trim();
  if (!cleaned || cleaned.toLowerCase() === 'all') return null;

  const result = [];
  const seen = new Set();
  const addPage = (p) => {
    if (!Number.isInteger(p) || p < 1) {
      throw new Error(`Invalid page number "${p}" in spec "${cleaned}".`);
    }
    if (totalPages !== null && p > totalPages) {
      throw new Error(
        `Page ${p} exceeds PDF total page count (${totalPages}).`
      );
    }
    if (!seen.has(p)) {
      seen.add(p);
      result.push(p);
    }
  };

  for (const part of cleaned.split(',')) {
    const token = part.trim();
    if (!token) continue;
    if (/^\d+$/.test(token)) {
      addPage(Number(token));
      continue;
    }
    const range = /^(\d*)-(\d*)$/.exec(token);
    if (!range) {
      throw new Error(`Invalid page range "${token}" in "${cleaned}".`);
    }
    const start = range[1] ? Number(range[1]) : 1;
    const end = range[2]
      ? Number(range[2])
      : (totalPages ??
        (() => {
          throw new Error(
            `Open-ended page range "${token}" requires knowing total PDF pages.`
          );
        })());
    if (start < 1 || end < start) {
      throw new Error(`Invalid page range "${token}".`);
    }
    for (let p = start; p <= end; p++) addPage(p);
  }

  if (result.length === 0) {
    throw new Error(`No pages matched "${cleaned}".`);
  }
  result.sort((a, b) => a - b);
  return result;
}

/**
 * Validates /v1/decks page range format: single page ("3") or one contiguous
 * range ("1-5"). Matches services/conversion-api/decks.ts parsePageRange.
 * @param {string | undefined} spec
 * @param {number | null} [totalPages]
 */
export function parseDeckPageRange(spec, totalPages = null) {
  if (spec === undefined || spec === null || String(spec).trim() === '') {
    return null;
  }
  const value = String(spec).trim();
  const match = /^([1-9][0-9]{0,5})(?:-([1-9][0-9]{0,5}))?$/.exec(value);
  if (!match) {
    throw new Error(
      `Invalid deck pages "${value}". /v1/decks only accepts a single page (e.g. "3") or one contiguous range (e.g. "1-5"). For non-contiguous pages, use split_pdf_slides + convert_image.`
    );
  }
  const from = Number(match[1]);
  const to = Number(match[2] ?? match[1]);
  if (from > to) {
    throw new Error(`Invalid deck page range "${value}": start > end.`);
  }
  if (totalPages !== null && to > totalPages) {
    throw new Error(`Page ${to} exceeds PDF total page count (${totalPages}).`);
  }
  return { from, to, count: to - from + 1, value };
}

function getPdfMaxPagePt(pdfPath) {
  if (!commandExists('pdfinfo')) return null;
  try {
    const out = execFileSync('pdfinfo', [pdfPath], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    const m = /^Page size:\s+([\d.]+)\s+x\s+([\d.]+)\s+pts/m.exec(out);
    if (!m) return null;
    return Math.max(Number(m[1]), Number(m[2]));
  } catch {
    return null;
  }
}

function chooseDpi(pdfPath, { dpi, longEdge }) {
  if (dpi && Number.isFinite(dpi) && dpi >= 72 && dpi <= 600) {
    return Math.round(dpi);
  }
  const targetEdge = Math.min(4096, Math.max(800, Number(longEdge) || 2400));
  const maxPt = getPdfMaxPagePt(pdfPath);
  if (maxPt && maxPt > 0) {
    const computed = Math.round((targetEdge * 72) / maxPt);
    return Math.min(600, Math.max(72, computed));
  }
  // Typical 16:9 slide PDF is ~960x540 pt (13.33x7.5 in) or 792x612 pt.
  return Math.min(600, Math.max(120, Math.round((targetEdge * 72) / 960)));
}

/**
 * Splits a local PDF into high-resolution per-page PNGs + manifest.json.
 * Requires zero API keys and never uploads the PDF.
 */
export async function splitPdfSlides({
  pdfPath,
  pages,
  outputDir,
  longEdge = 2400,
  dpi,
}) {
  const absPdf = resolve(pdfPath);
  if (!existsSync(absPdf) || !statSync(absPdf).isFile()) {
    throw new Error(`PDF file not found: ${absPdf}`);
  }
  const stem = basename(absPdf, extname(absPdf)) || 'deck';
  const outDir = resolve(outputDir || join(dirname(absPdf), `${stem}-slides`));
  const totalPages = getPdfPageCount(absPdf);
  const selectedPages = parsePageSpec(pages, totalPages);
  const backends = detectPdfBackends();
  const renderDpi = chooseDpi(absPdf, { dpi, longEdge });

  mkdirSync(outDir, { recursive: true });
  const stageDir = join(outDir, '.split-tmp');
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });

  let usedBackend = '';
  try {
    if (backends.pdftoppm) {
      usedBackend = 'pdftoppm';
      if (selectedPages === null) {
        await execFileAsync(
          'pdftoppm',
          ['-png', '-r', String(renderDpi), absPdf, join(stageDir, 'page')],
          { timeout: 180_000 }
        );
      } else {
        for (const p of selectedPages) {
          await execFileAsync(
            'pdftoppm',
            [
              '-png',
              '-r',
              String(renderDpi),
              '-f',
              String(p),
              '-l',
              String(p),
              absPdf,
              join(stageDir, `sel-${String(p).padStart(4, '0')}`),
            ],
            { timeout: 60_000 }
          );
        }
      }
    } else if (backends.notebooklmSlides) {
      usedBackend = 'notebooklm-slides';
      const args = [absPdf, '-o', stageDir, '--long-edge', String(longEdge)];
      if (pages) args.push('--pages', String(pages));
      await execFileAsync('notebooklm-slides', args, { timeout: 180_000 });
    } else if (backends.gs) {
      usedBackend = 'ghostscript';
      const pageList =
        selectedPages ??
        Array.from({ length: totalPages || 1 }, (_, i) => i + 1);
      for (const p of pageList) {
        const outPng = join(
          stageDir,
          `slide-${String(p).padStart(4, '0')}.png`
        );
        await execFileAsync(
          'gs',
          [
            '-dSAFER',
            '-dBATCH',
            '-dNOPAUSE',
            '-sDEVICE=png16m',
            '-dAlphaBits=4',
            `-r${renderDpi}`,
            `-dFirstPage=${p}`,
            `-dLastPage=${p}`,
            `-sOutputFile=${outPng}`,
            absPdf,
          ],
          { timeout: 60_000 }
        );
      }
    } else {
      throw new Error(
        'No local PDF renderer found (checked pdftoppm, notebooklm-slides, gs). ' +
          'Install Poppler (`brew install poppler` on macOS, `apt install poppler-utils` on Linux) ' +
          'or `pip install notebooklm-slide-extractor`, or use `convert_pdf_deck` with an API key.'
      );
    }

    const rawPngs = readdirSync(stageDir)
      .filter((f) => f.toLowerCase().endsWith('.png'))
      .sort((a, b) => {
        const na = /(\d+)\.png$/i.exec(a);
        const nb = /(\d+)\.png$/i.exec(b);
        if (na && nb) return Number(na[1]) - Number(nb[1]);
        return a.localeCompare(b);
      });

    if (rawPngs.length === 0) {
      throw new Error('PDF renderer produced zero PNG slides.');
    }

    const padWidth = Math.max(2, String(totalPages || rawPngs.length).length);
    const slides = [];

    for (let i = 0; i < rawPngs.length; i++) {
      const src = join(stageDir, rawPngs[i]);
      const pageNum = selectedPages ? selectedPages[i] : i + 1;
      const finalName = `slide-${String(pageNum).padStart(padWidth, '0')}.png`;
      const dest = join(outDir, finalName);
      const bytes = readFileSync(src);
      writeFileSync(dest, bytes);
      const dims = readImageDimensions(new Uint8Array(bytes), 'image/png');
      const pixels = dims ? dims.width * dims.height : null;
      const ready =
        bytes.byteLength <= MAX_IMAGE_BYTES &&
        (pixels === null || pixels <= MAX_IMAGE_PIXELS);
      slides.push({
        page: pageNum,
        file: finalName,
        path: dest,
        width: dims?.width ?? null,
        height: dims?.height ?? null,
        pixels,
        bytes: bytes.byteLength,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        ready_for_unraster: ready,
      });
    }

    const manifest = {
      source_pdf: absPdf,
      output_dir: outDir,
      backend: usedBackend,
      dpi: renderDpi,
      total_pdf_pages: totalPages,
      slides_rendered: slides.length,
      slides,
      created_at: new Date().toISOString(),
    };
    const manifestPath = join(outDir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    return { ...manifest, manifest_path: manifestPath };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}
