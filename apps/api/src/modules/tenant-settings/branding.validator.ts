/**
 * FR-PLAT-04 & INTEGRATIONS.md §6:
 * Per-tenant clinic logo upload validation.
 * - Accepts safe raster formats ONLY (PNG, JPEG, WebP) up to 2 MB.
 * - Verifies binary magic bytes (never trusts Content-Type header alone).
 * - Explicitly rejects SVG until a vetted sanitization/rasterization pipeline passes threat tests.
 */

export const MAX_LOGO_BYTES = 2 * 1024 * 1024; // 2 MB

export type ValidRasterMime = 'image/png' | 'image/jpeg' | 'image/webp';

export interface LogoValidationResult {
  valid: boolean;
  detectedMime?: ValidRasterMime;
  errorCode?: 'LOGO_TOO_LARGE' | 'LOGO_EMPTY' | 'SVG_DEFERRED_FOR_SECURITY' | 'UNSUPPORTED_LOGO_FORMAT';
  message?: string;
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
    return { valid: true, detectedMime: 'image/png' };
  }

  // JPEG: FF D8 FF
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { valid: true, detectedMime: 'image/jpeg' };
  }

  // WebP: "RIFF" .... "WEBP"
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { valid: true, detectedMime: 'image/webp' };
  }

  // Detect SVG explicitly to surface clear V4.1 policy message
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
