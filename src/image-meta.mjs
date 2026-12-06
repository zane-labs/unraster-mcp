import { readFileSync, statSync } from 'node:fs';

export const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
export const MAX_DECK_PDF_BYTES = 20 * 1024 * 1024;
export const MAX_IMAGE_PIXELS = 25_000_000;

/**
 * Detects file media type from binary magic bytes.
 * @param {Uint8Array} bytes
 * @returns {'image/png' | 'image/jpeg' | 'image/webp' | 'application/pdf' | null}
 */
export function sniffFileType(bytes) {
  if (!bytes || bytes.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  // WEBP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  // PDF: %PDF-
  if (
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return 'application/pdf';
  }
  return null;
}

function readU16BE(b, off) {
  return (b[off] << 8) | b[off + 1];
}
function readU16LE(b, off) {
  return b[off] | (b[off + 1] << 8);
}
function readU24LE(b, off) {
  return b[off] | (b[off + 1] << 8) | (b[off + 2] << 16);
}
function readU32BE(b, off) {
  return (
    ((b[off] << 24) >>> 0) + (b[off + 1] << 16) + (b[off + 2] << 8) + b[off + 3]
  );
}

function parsePngDimensions(b) {
  if (b.length < 24) return null;
  if (b[12] !== 0x49 || b[13] !== 0x48 || b[14] !== 0x44 || b[15] !== 0x52) {
    return null;
  }
  const width = readU32BE(b, 16);
  const height = readU32BE(b, 20);
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

function parseJpegDimensions(b) {
  let i = 2;
  while (i + 4 < b.length) {
    if (b[i] !== 0xff) {
      i += 1;
      continue;
    }
    while (i < b.length && b[i] === 0xff) i += 1;
    if (i >= b.length) break;
    const marker = b[i];
    i += 1;
    // Standalone markers
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) continue;
    if (i + 2 > b.length) break;
    const len = readU16BE(b, i);
    if (len < 2 || i + len > b.length) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && i + 7 <= b.length) {
      const height = readU16BE(b, i + 3);
      const width = readU16BE(b, i + 5);
      if (width > 0 && height > 0) return { width, height };
    }
    i += len;
  }
  return null;
}

function parseWebpDimensions(b) {
  if (b.length < 30) return null;
  const tag = String.fromCharCode(b[12], b[13], b[14], b[15]);
  if (tag === 'VP8X') {
    const width = readU24LE(b, 24) + 1;
    const height = readU24LE(b, 27) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (tag === 'VP8 ') {
    // Keyframe start code 9D 01 2A at offset 23
    if (b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
      const width = readU16LE(b, 26) & 0x3fff;
      const height = readU16LE(b, 28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
  }
  if (tag === 'VP8L') {
    if (b[20] === 0x2f && b.length >= 25) {
      const bits =
        b[21] | (b[22] << 8) | (b[23] << 16) | ((b[24] & 0x0f) << 24);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
  }
  return null;
}

/**
 * Extracts width & height from PNG, JPEG, or WebP bytes without native deps.
 * @param {Uint8Array} bytes
 * @param {string} mediaType
 */
export function readImageDimensions(bytes, mediaType) {
  if (mediaType === 'image/png') return parsePngDimensions(bytes);
  if (mediaType === 'image/jpeg') return parseJpegDimensions(bytes);
  if (mediaType === 'image/webp') return parseWebpDimensions(bytes);
  return null;
}

/**
 * Inspects a local image or PDF file and checks Unraster upload limits.
 * @param {string} filePath
 */
export function inspectLocalFile(filePath) {
  const st = statSync(filePath);
  if (!st.isFile()) {
    throw new Error(`Path is not a file: ${filePath}`);
  }
  const bytes = new Uint8Array(readFileSync(filePath));
  const mediaType = sniffFileType(bytes);
  if (!mediaType) {
    return {
      ok: false,
      bytes: st.size,
      mediaType: null,
      reason: 'Unsupported file format. Expected PNG, JPEG, WebP, or PDF.',
    };
  }
  if (mediaType === 'application/pdf') {
    const fitsLimit = st.size > 0 && st.size <= MAX_DECK_PDF_BYTES;
    return {
      ok: fitsLimit,
      bytes: st.size,
      mediaType,
      fitsDeckLimit: fitsLimit,
      reason: fitsLimit
        ? null
        : `PDF is ${(st.size / 1048576).toFixed(1)} MiB; /v1/decks limit is 20 MiB (or split locally into PNGs with split_pdf_slides).`,
    };
  }
  const dims = readImageDimensions(bytes, mediaType);
  const pixels = dims ? dims.width * dims.height : null;
  const tooHeavy = st.size > MAX_IMAGE_BYTES;
  const tooManyPixels = pixels !== null && pixels > MAX_IMAGE_PIXELS;
  return {
    ok: !tooHeavy && !tooManyPixels && st.size > 0,
    bytes: st.size,
    mediaType,
    width: dims?.width ?? null,
    height: dims?.height ?? null,
    pixels,
    fitsImageLimit: !tooHeavy && !tooManyPixels,
    reason: tooHeavy
      ? `Image is ${(st.size / 1048576).toFixed(1)} MiB; limit is 25 MiB.`
      : tooManyPixels
        ? `Image has ${pixels.toLocaleString()} pixels; limit is 25,000,000 pixels.`
        : null,
  };
}
