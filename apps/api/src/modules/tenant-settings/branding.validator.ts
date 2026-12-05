/**
 * FR-PLAT-04 & INTEGRATIONS.md §6:
 * Per-tenant clinic logo upload validation.
 * - Accepts safe raster formats ONLY (PNG, JPEG, WebP) up to 2 MB.
 * - Verifies binary magic bytes (never trusts Content-Type header alone).
 * - Parses decoded raster dimensions (width x height) and enforces max dimension & 16 MP cap
 *   to block decompression bombs.
 * - Surfaces a print-resolution quality warning when source dimensions are low without falsely
 *   claiming 300 DPI detail.
 * - Explicitly rejects SVG until a vetted sanitization/rasterization pipeline passes threat tests.
 */

import { createHash } from 'node:crypto';

export const MAX_LOGO_BYTES = 2 * 1024 * 1024; // 2 MB
export const MAX_LOGO_EDGE_PX = 8192;
export const MAX_LOGO_MEGAPIXELS = 16_000_000; // 16 MP decompression-bomb cap
export const MIN_PRINT_WIDTH_PX = 300;
export const MIN_PRINT_HEIGHT_PX = 100;

export type ValidRasterMime = 'image/png' | 'image/jpeg' | 'image/webp';

export interface LogoValidationResult {
  valid: boolean;
  detectedMime?: ValidRasterMime;
  width?: number;
  height?: number;
  sha256Hex?: string;
  qualityWarning?: 'LOW_RESOLUTION_FOR_PRINT' | null;
  errorCode?:
    | 'LOGO_TOO_LARGE'
    | 'LOGO_EMPTY'
    | 'SVG_DEFERRED_FOR_SECURITY'
    | 'UNSUPPORTED_LOGO_FORMAT'
    | 'CORRUPT_IMAGE_HEADER'
    | 'LOGO_DIMENSIONS_EXCEEDED';
  message?: string;
}

function parsePngDimensions(buffer: Buffer): { width: number; height: number } | null {
  // PNG signature (8) + IHDR length (4) + "IHDR" (4) + width (4) + height (4) = 24 bytes
  if (buffer.length < 24) return null;
  if (buffer.subarray(12, 16).toString('ascii') !== 'IHDR') return null;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width < 1 || height < 1) return null;
  return { width, height };
}

function parseJpegDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 11) return null;
  let offset = 2; // Skip SOI 0xFF 0xD8
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < buffer.length && buffer[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buffer.length) break;
    const marker = buffer[offset];
    offset += 1;

    // Standalone markers without length
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (offset + 2 > buffer.length) break;
    const segmentLen = buffer.readUInt16BE(offset);
    if (segmentLen < 2 || offset + segmentLen > buffer.length) break;

    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15 (exclude DHT 0xC4, JPG 0xC8, DAC 0xCC)
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (offset + 7 > buffer.length) return null;
      const height = buffer.readUInt16BE(offset + 3);
      const width = buffer.readUInt16BE(offset + 5);
      if (width < 1 || height < 1) return null;
      return { width, height };
    }
    offset += segmentLen;
  }
  return null;
}

function parseWebpDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 30) return null;
  const chunk = buffer.subarray(12, 16).toString('ascii');
  if (chunk === 'VP8X') {
    // Extended WebP: 24-bit little-endian (width - 1) at 24..26, (height - 1) at 27..29
    const width = 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16));
    const height = 1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16));
    return width >= 1 && height >= 1 ? { width, height } : null;
  }
  if (chunk === 'VP8 ') {
    // Lossy VP8 bitstream: frame tag starts at byte 20, 3-byte start code 0x9D 0x01 0x2A at 23..25
    if (buffer[23] !== 0x9d || buffer[24] !== 0x01 || buffer[25] !== 0x2a) return null;
    const width = buffer.readUInt16LE(26) & 0x3fff;
    const height = buffer.readUInt16LE(28) & 0x3fff;
    return width >= 1 && height >= 1 ? { width, height } : null;
  }
  if (chunk === 'VP8L') {
    // Lossless VP8L: signature byte 0x2F at 20, packed 14-bit width-1 and 14-bit height-1 at 21..24
    if (buffer[20] !== 0x2f) return null;
    const bits = buffer.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return width >= 1 && height >= 1 ? { width, height } : null;
  }
  return null;
}

export function validateClinicLogoBuffer(buffer: Buffer): LogoValidationResult {
  if (!buffer || buffer.length === 0) {
    return { valid: false, errorCode: 'LOGO_EMPTY', message: 'Logo file is empty.' };
  }
  if (buffer.length > MAX_LOGO_BYTES) {
    return {
      valid: false,
      errorCode: 'LOGO_TOO_LARGE',
      message: `Logo exceeds maximum allowed size of ${MAX_LOGO_BYTES} bytes (2 MB).`,
    };
  }

  let detectedMime: ValidRasterMime | null = null;
  let dims: { width: number; height: number } | null = null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    detectedMime = 'image/png';
    dims = parsePngDimensions(buffer);
  } else if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    detectedMime = 'image/jpeg';
    dims = parseJpegDimensions(buffer);
  } else if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    detectedMime = 'image/webp';
    dims = parseWebpDimensions(buffer);
  }

  if (!detectedMime) {
    const headText = buffer.subarray(0, 256).toString('utf8').trimStart().toLowerCase();
    if (headText.startsWith('<svg') || (headText.startsWith('<?xml') && headText.includes('<svg'))) {
      return {
        valid: false,
        errorCode: 'SVG_DEFERRED_FOR_SECURITY',
        message: 'SVG logos are deferred under V4.1 FR-PLAT-04; please upload PNG, JPEG, or WebP up to 2 MB.',
      };
    }
    return {
      valid: false,
      errorCode: 'UNSUPPORTED_LOGO_FORMAT',
      message: 'Unsupported image format. Allowed raster formats: PNG, JPEG, WebP (max 2 MB).',
    };
  }

  if (!dims) {
    return {
      valid: false,
      errorCode: 'CORRUPT_IMAGE_HEADER',
      message: `Unable to verify decoded dimensions from ${detectedMime} header.`,
    };
  }

  if (
    dims.width > MAX_LOGO_EDGE_PX ||
    dims.height > MAX_LOGO_EDGE_PX ||
    dims.width * dims.height > MAX_LOGO_MEGAPIXELS
  ) {
    return {
      valid: false,
      errorCode: 'LOGO_DIMENSIONS_EXCEEDED',
      message: `Logo dimensions ${dims.width}x${dims.height} exceed maximum allowed ${MAX_LOGO_EDGE_PX}px edge or 16 MP cap.`,
    };
  }

  const sha256Hex = createHash('sha256').update(buffer).digest('hex');
  const qualityWarning =
    dims.width < MIN_PRINT_WIDTH_PX || dims.height < MIN_PRINT_HEIGHT_PX
      ? 'LOW_RESOLUTION_FOR_PRINT'
      : null;

  return {
    valid: true,
    detectedMime,
    width: dims.width,
    height: dims.height,
    sha256Hex,
    qualityWarning,
  };
}
