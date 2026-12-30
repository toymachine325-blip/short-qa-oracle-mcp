/**
 * src/visual_qa.js
 * Pure Web-Standard Zero-Dependency Visual & Safe-Zone QA Engine
 * - Decodes PNG (IHDR + zlib IDAT via DecompressionStream('deflate') + all 5 scanline filters)
 * - Parses JPEG dimensions (SOF0/SOF1/SOF2 markers)
 * - Checks resolution, aspect ratio, brightness/contrast/blackout/washout
 * - Computes edge density in platform safeRect vs dangerZones (clutter/UI collision heuristic)
 * - Checks explicit overlay elements[] bounding boxes with exact overlap ratio & suggestedSafeBox
 * - SSRF-protected remote image fetcher (blocks private/loopback/link-local hosts, 5MB cap, 10s timeout)
 */

import { getPlatformSpec, computeRectOverlap, suggestSafeBox } from './safe_zones.js';

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_DECODE_DIMENSION = 2400;
const FETCH_TIMEOUT_MS = 10000;

function readUint32BE(bytes, offset) {
  return (
    ((bytes[offset] << 24) >>> 0) +
    (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) +
    bytes[offset + 3]
  ) >>> 0;
}

function readUint16BE(bytes, offset) {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function isPngBytes(bytes) {
  if (!bytes || bytes.length < 8) return false;
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

export function isJpegBytes(bytes) {
  return Boolean(bytes && bytes.length >= 4 && bytes[0] === 0xFF && bytes[1] === 0xD8);
}

/**
 * Decodes PNG header and (for 8-bit non-interlaced Gray/RGB/RGBA up to 2400x2400) full RGBA pixels.
 */
export async function decodePng(uint8Array) {
  if (!isPngBytes(uint8Array)) {
    throw new Error('Invalid PNG signature.');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let ihdrSeen = false;
  const idatChunks = [];
  let totalIdatBytes = 0;

  while (offset + 8 <= uint8Array.length) {
    const length = readUint32BE(uint8Array, offset);
    const type = String.fromCharCode(
      uint8Array[offset + 4],
      uint8Array[offset + 5],
      uint8Array[offset + 6],
      uint8Array[offset + 7]
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd > uint8Array.length) {
      throw new Error(`Truncated PNG chunk '${type}'.`);
    }

    if (type === 'IHDR') {
      if (length < 13) throw new Error('Invalid PNG IHDR length.');
      width = readUint32BE(uint8Array, dataStart);
      height = readUint32BE(uint8Array, dataStart + 4);
      bitDepth = uint8Array[dataStart + 8];
      colorType = uint8Array[dataStart + 9];
      interlace = uint8Array[dataStart + 12];
      ihdrSeen = true;
    } else if (type === 'IDAT') {
      const slice = uint8Array.subarray(dataStart, dataEnd);
      idatChunks.push(slice);
      totalIdatBytes += slice.length;
    } else if (type === 'IEND') {
      break;
    }

    offset = dataEnd + 4; // skip CRC
  }

  if (!ihdrSeen || width === 0 || height === 0) {
    throw new Error('PNG missing valid IHDR header.');
  }

  const supportedColorType = colorType === 0 || colorType === 2 || colorType === 6;
  const canDecodePixels =
    bitDepth === 8 &&
    interlace === 0 &&
    supportedColorType &&
    width <= MAX_DECODE_DIMENSION &&
    height <= MAX_DECODE_DIMENSION &&
    idatChunks.length > 0;

  if (!canDecodePixels) {
    return {
      format: 'png',
      width,
      height,
      bitDepth,
      colorType,
      interlace,
      pixelsDecoded: false,
      rgba: null
    };
  }

  const compressed = new Uint8Array(totalIdatBytes);
  let pos = 0;
  for (const chunk of idatChunks) {
    compressed.set(chunk, pos);
    pos += chunk.length;
  }

  // PNG IDAT uses zlib-wrapped deflate (RFC 1950) -> DecompressionStream('deflate')
  const ds = new DecompressionStream('deflate');
  const writer = ds.writable.getWriter();
  writer.write(compressed);
  writer.close();
  const inflatedBuf = await new Response(ds.readable).arrayBuffer();
  const raw = new Uint8Array(inflatedBuf);

  const channels = colorType === 6 ? 4 : (colorType === 2 ? 3 : 1);
  const stride = width * channels;
  const expectedLen = height * (1 + stride);
  if (raw.length < expectedLen) {
    throw new Error(`PNG decompressed data too short (${raw.length} < ${expectedLen}).`);
  }

  const prevRow = new Uint8Array(stride);
  const currRow = new Uint8Array(stride);
  const rgba = new Uint8Array(width * height * 4);

  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + stride);
    const filterType = raw[rowStart];
    const dataOffset = rowStart + 1;

    for (let i = 0; i < stride; i++) {
      const x = raw[dataOffset + i];
      const a = i >= channels ? currRow[i - channels] : 0;
      const b = prevRow[i];
      const c = i >= channels ? prevRow[i - channels] : 0;

      let recon = x;
      if (filterType === 1) {
        recon = (x + a) & 0xFF;
      } else if (filterType === 2) {
        recon = (x + b) & 0xFF;
      } else if (filterType === 3) {
        recon = (x + ((a + b) >> 1)) & 0xFF;
      } else if (filterType === 4) {
        recon = (x + paethPredictor(a, b, c)) & 0xFF;
      } else if (filterType !== 0) {
        throw new Error(`Unsupported PNG filter type: ${filterType}`);
      }
      currRow[i] = recon;
    }

    const dstBase = y * width * 4;
    if (colorType === 6) {
      rgba.set(currRow, dstBase);
    } else if (colorType === 2) {
      for (let px = 0; px < width; px++) {
        const s = px * 3;
        const d = dstBase + px * 4;
        rgba[d] = currRow[s];
        rgba[d + 1] = currRow[s + 1];
        rgba[d + 2] = currRow[s + 2];
        rgba[d + 3] = 255;
      }
    } else {
      for (let px = 0; px < width; px++) {
        const g = currRow[px];
        const d = dstBase + px * 4;
        rgba[d] = g;
        rgba[d + 1] = g;
        rgba[d + 2] = g;
        rgba[d + 3] = 255;
      }
    }

    prevRow.set(currRow);
  }

  return {
    format: 'png',
    width,
    height,
    bitDepth,
    colorType,
    interlace,
    pixelsDecoded: true,
    rgba
  };
}

/**
 * Parses JPEG SOF0/SOF1/SOF2 markers to extract exact width & height.
 */
export function parseJpegDimensions(uint8Array) {
  if (!isJpegBytes(uint8Array)) {
    throw new Error('Invalid JPEG signature.');
  }
  let offset = 2;
  while (offset + 4 < uint8Array.length) {
    if (uint8Array[offset] !== 0xFF) {
      offset++;
      continue;
    }
    const marker = uint8Array[offset + 1];
    if (marker === 0xFF) {
      offset++;
      continue;
    }
    // Standalone markers without length
    if (marker === 0xD8 || marker === 0xD9 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) {
      offset += 2;
      continue;
    }
    const segLen = readUint16BE(uint8Array, offset + 2);
    if (segLen < 2 || offset + 2 + segLen > uint8Array.length) break;

    if (marker === 0xC0 || marker === 0xC1 || marker === 0xC2) {
      if (segLen < 7) break;
      const height = readUint16BE(uint8Array, offset + 5);
      const width = readUint16BE(uint8Array, offset + 7);
      if (width > 0 && height > 0) {
        return { format: 'jpeg', width, height, pixelsDecoded: false, rgba: null };
      }
    }
    offset += 2 + segLen;
  }
  throw new Error('Could not find JPEG dimensions (SOF marker missing).');
}

/**
 * Safe Base64 decoder (strips optional data URI prefix, enforces 5MB cap, no spread overflow).
 */
export function decodeImageBase64(rawInput) {
  if (typeof rawInput !== 'string' || !rawInput.trim()) {
    throw new Error('imageBase64 must be a non-empty string.');
  }
  let cleaned = rawInput.trim();
  const dataUriIdx = cleaned.indexOf(',');
  if (cleaned.startsWith('data:') && dataUriIdx !== -1) {
    cleaned = cleaned.slice(dataUriIdx + 1);
  }
  cleaned = cleaned.replace(/\s+/g, '');
  const approxBytes = Math.floor((cleaned.length * 3) / 4);
  if (approxBytes > MAX_IMAGE_BYTES) {
    throw new Error('Decoded image exceeds 5MB limit.');
  }
  if (!/^[A-Za-z0-9+/=_-]+$/.test(cleaned)) {
    throw new Error('imageBase64 contains invalid base64 characters.');
  }
  const normalized = cleaned.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(normalized);
  if (bin.length > MAX_IMAGE_BYTES) {
    throw new Error('Decoded image exceeds 5MB limit.');
  }
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

/**
 * SSRF protection: blocks private, loopback, link-local, metadata, and internal hosts.
 */
export function isSafePublicUrl(urlStr) {
  let parsed;
  try {
    parsed = new URL(String(urlStr || '').trim());
  } catch (_) {
    return { safe: false, reason: 'Invalid URL format.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { safe: false, reason: 'Only http:// and https:// URLs are allowed.' };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) {
    return { safe: false, reason: 'URL hostname is empty.' };
  }

  if (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '::' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    host === 'metadata.google.internal'
  ) {
    return { safe: false, reason: 'Private or loopback hostname is blocked for security.' };
  }

  // IPv4 private/reserved range checks
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return { safe: false, reason: 'Private, loopback, or link-local IP address is blocked.' };
    }
  }

  // Basic IPv6 private/link-local checks (fc00::/7, fe80::/10, mapped IPv4)
  if (host.includes(':')) {
    if (
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('fe8') ||
      host.startsWith('fe9') ||
      host.startsWith('fea') ||
      host.startsWith('feb') ||
      host.startsWith('::ffff:')
    ) {
      return { safe: false, reason: 'Private or mapped IPv6 address is blocked.' };
    }
  }

  return { safe: true, url: parsed.toString() };
}

export async function fetchImageSafe(urlStr, fetchFn = fetch) {
  const check = isSafePublicUrl(urlStr);
  if (!check.safe) {
    throw new Error(`Unsafe imageUrl rejected: ${check.reason}`);
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS) : null;
  try {
    const res = await fetchFn(check.url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller ? controller.signal : undefined
    });
    if (res.status >= 300 && res.status < 400) {
      throw new Error('Image URL redirects are not allowed for security; provide a direct URL.');
    }
    if (!res.ok) {
      throw new Error(`Failed to fetch imageUrl (HTTP ${res.status}).`);
    }
    const contentLengthHeader = res.headers.get('content-length');
    if (contentLengthHeader && Number(contentLengthHeader) > MAX_IMAGE_BYTES) {
      throw new Error('Remote image exceeds 5MB limit.');
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length > MAX_IMAGE_BYTES) {
      throw new Error('Remote image exceeds 5MB limit.');
    }
    return buf;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function luma(rgba, idx) {
  return 0.2126 * rgba[idx] + 0.7152 * rgba[idx + 1] + 0.0722 * rgba[idx + 2];
}

function analyzeRegion(rgba, imgW, imgH, rect, step) {
  const x0 = Math.max(0, Math.floor(rect.x * imgW));
  const y0 = Math.max(0, Math.floor(rect.y * imgH));
  const x1 = Math.min(imgW, Math.ceil((rect.x + rect.width) * imgW));
  const y1 = Math.min(imgH, Math.ceil((rect.y + rect.height) * imgH));

  let count = 0;
  let sum = 0;
  let sumSq = 0;
  let edges = 0;
  let comparisons = 0;

  for (let y = y0; y < y1; y += step) {
    for (let x = x0; x < x1; x += step) {
      const idx = (y * imgW + x) * 4;
      const lum = luma(rgba, idx);
      count++;
      sum += lum;
      sumSq += lum * lum;

      if (x + step < x1) {
        const rightLum = luma(rgba, (y * imgW + (x + step)) * 4);
        comparisons++;
        if (Math.abs(lum - rightLum) > 35) edges++;
      }
      if (y + step < y1) {
        const downLum = luma(rgba, ((y + step) * imgW + x) * 4);
        comparisons++;
        if (Math.abs(lum - downLum) > 35) edges++;
      }
    }
  }

  if (count === 0) {
    return { meanLuminance: 0, stdLuminance: 0, edgeDensity: 0, samples: 0 };
  }
  const mean = sum / count;
  const variance = Math.max(0, sumSq / count - mean * mean);
  return {
    meanLuminance: Number(mean.toFixed(2)),
    stdLuminance: Number(Math.sqrt(variance).toFixed(2)),
    edgeDensity: comparisons > 0 ? Number((edges / comparisons).toFixed(4)) : 0,
    samples: count
  };
}

function normalizeElementBox(el, refW, refH) {
  let x = Number(el.x);
  let y = Number(el.y);
  let width = Number(el.width);
  let height = Number(el.height);
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
    return null;
  }
  const usePx = el.unit === 'px' || (el.unit !== 'normalized' && (x > 1 || y > 1 || width > 1 || height > 1));
  if (usePx) {
    x /= refW;
    y /= refH;
    width /= refW;
    height /= refH;
  }
  return { x, y, width, height };
}

function boxToPx(box, refW, refH) {
  return {
    x: Math.round(box.x * refW),
    y: Math.round(box.y * refH),
    width: Math.round(box.width * refW),
    height: Math.round(box.height * refH)
  };
}

/**
 * Main Frame / Thumbnail Visual QA Auditor
 */
export async function auditFrameVisualQa({
  platform = 'youtube_shorts',
  imageBase64 = null,
  imageUrl = null,
  width = null,
  height = null,
  elements = null,
  fetchFn = fetch
} = {}) {
  const spec = getPlatformSpec(platform);
  if (!spec) {
    throw new Error(`Unsupported platform: '${platform}'. Use youtube_shorts, tiktok, instagram_reels, or youtube_thumbnail.`);
  }

  const hasElements = Array.isArray(elements) && elements.length > 0;
  const hasImage = Boolean(
    (typeof imageBase64 === 'string' && imageBase64.trim()) ||
    (typeof imageUrl === 'string' && imageUrl.trim())
  );

  if (!hasImage && !hasElements) {
    throw new Error('Provide at least one of `imageBase64`, `imageUrl`, or `elements`.');
  }
  if (hasElements && elements.length > 100) {
    throw new Error('Too many elements (max 100 per call).');
  }

  let decoded = null;
  if (typeof imageBase64 === 'string' && imageBase64.trim()) {
    const bytes = decodeImageBase64(imageBase64);
    if (isPngBytes(bytes)) {
      decoded = await decodePng(bytes);
    } else if (isJpegBytes(bytes)) {
      decoded = parseJpegDimensions(bytes);
    } else {
      throw new Error('Unsupported image format in imageBase64. Provide PNG or JPEG.');
    }
  } else if (typeof imageUrl === 'string' && imageUrl.trim()) {
    const bytes = await fetchImageSafe(imageUrl, fetchFn);
    if (isPngBytes(bytes)) {
      decoded = await decodePng(bytes);
    } else if (isJpegBytes(bytes)) {
      decoded = parseJpegDimensions(bytes);
    } else {
      throw new Error('Unsupported remote image format. Provide PNG or JPEG.');
    }
  }

  const imgW = decoded ? decoded.width : (Number(width) > 0 ? Number(width) : spec.recommendedSize.width);
  const imgH = decoded ? decoded.height : (Number(height) > 0 ? Number(height) : spec.recommendedSize.height);

  const issues = [];
  const fixes = [];
  let penalty = 0;

  // 1. Resolution & Aspect Ratio Audit
  const expectedRatio = spec.recommendedSize.width / spec.recommendedSize.height;
  const actualRatio = imgW / imgH;
  const ratioDiff = Math.abs(actualRatio - expectedRatio) / expectedRatio;

  if (ratioDiff > 0.15) {
    penalty += 25;
    issues.push({
      code: 'ASPECT_RATIO_MISMATCH',
      severity: 'fail',
      message: `Frame aspect ratio (${imgW}x${imgH}, ${actualRatio.toFixed(2)}) does not match ${spec.name} (${spec.aspectRatio}, ${expectedRatio.toFixed(2)}).`
    });
    fixes.push({
      action: 'resize_canvas',
      recommendedWidth: spec.recommendedSize.width,
      recommendedHeight: spec.recommendedSize.height
    });
  } else if (imgW < 720) {
    penalty += 10;
    issues.push({
      code: 'LOW_RESOLUTION',
      severity: 'warn',
      message: `Resolution (${imgW}x${imgH}) is below recommended 720px+ width for sharp mobile text.`
    });
    fixes.push({
      action: 'upscale_export',
      recommendedWidth: spec.recommendedSize.width,
      recommendedHeight: spec.recommendedSize.height
    });
  }

  // 2. Pixel-Level Readability & Danger-Zone Clutter Heuristic (PNG decoded)
  let pixelMetrics = null;
  if (decoded && decoded.pixelsDecoded && decoded.rgba) {
    const step = Math.max(1, Math.floor(Math.max(imgW, imgH) / 360));
    const globalStats = analyzeRegion(decoded.rgba, imgW, imgH, { x: 0, y: 0, width: 1, height: 1 }, step);
    const safeStats = analyzeRegion(decoded.rgba, imgW, imgH, spec.safeRect, step);

    const dangerZoneStats = {};
    for (const zone of spec.dangerZones) {
      const zStats = analyzeRegion(decoded.rgba, imgW, imgH, zone, step);
      dangerZoneStats[zone.id] = zStats;

      if (zone.severity === 'fail' && zStats.edgeDensity >= 0.08) {
        penalty += 18;
        issues.push({
          code: 'DANGER_ZONE_VISUAL_CLUTTER',
          severity: 'fail',
          zoneId: zone.id,
          zoneLabel: zone.label,
          edgeDensity: zStats.edgeDensity,
          message: `High visual activity/edge density (${(zStats.edgeDensity * 100).toFixed(1)}%) detected inside UI danger zone '${zone.id}'. Likely text or graphic hidden behind platform UI.`
        });
        fixes.push({
          action: 'clear_danger_zone',
          zoneId: zone.id,
          keepContentInsideSafeRect: spec.safeRect,
          keepContentInsideSafeRectPx: boxToPx(spec.safeRect, imgW, imgH)
        });
      }
    }

    if (globalStats.meanLuminance < 12 && globalStats.stdLuminance < 8) {
      penalty += 35;
      issues.push({
        code: 'PITCH_BLACK_FRAME',
        severity: 'fail',
        meanLuminance: globalStats.meanLuminance,
        stdLuminance: globalStats.stdLuminance,
        message: 'Frame appears nearly pitch black (possible broken render, fade-in gap, or missing background).'
      });
      fixes.push({
        action: 'inspect_frame_timestamp',
        note: 'Verify rendering started after fade-in and background layer is enabled.'
      });
    } else if (globalStats.meanLuminance > 245 && globalStats.stdLuminance < 8) {
      penalty += 30;
      issues.push({
        code: 'WASHED_OUT_WHITE_FRAME',
        severity: 'fail',
        meanLuminance: globalStats.meanLuminance,
        stdLuminance: globalStats.stdLuminance,
        message: 'Frame appears nearly solid white / overexposed.'
      });
    } else if (safeStats.stdLuminance < 18) {
      penalty += 10;
      issues.push({
        code: 'LOW_CONTRAST_SAFE_AREA',
        severity: 'warn',
        stdLuminance: safeStats.stdLuminance,
        message: `Low contrast inside safe area (std=${safeStats.stdLuminance}). Captions or foreground visuals may look flat.`
      });
    }

    pixelMetrics = {
      sampleStep: step,
      global: globalStats,
      safeRect: safeStats,
      dangerZones: dangerZoneStats
    };
  }

  // 3. Explicit Element Bounding-Box Collision Audit
  const elementResults = [];
  if (hasElements) {
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i] || {};
      const box = normalizeElementBox(el, imgW, imgH);
      if (!box) {
        issues.push({
          code: 'INVALID_ELEMENT_BOX',
          severity: 'warn',
          elementId: el.id || `el_${i}`,
          message: `Element #${i} has invalid x/y/width/height coordinates.`
        });
        continue;
      }

      const collisions = [];
      let hasFailCollision = false;
      for (const zone of spec.dangerZones) {
        const ov = computeRectOverlap(box, zone);
        if (ov.overlaps && ov.overlapRatioOfElement > 0.01) {
          collisions.push({
            zoneId: zone.id,
            zoneLabel: zone.label,
            severity: zone.severity,
            overlapRatioOfElement: ov.overlapRatioOfElement,
            reason: zone.reason
          });
          if (zone.severity === 'fail') hasFailCollision = true;
        }
      }

      if (collisions.length > 0) {
        const suggestedNorm = suggestSafeBox(box, spec.safeRect);
        const suggestedPx = boxToPx(suggestedNorm, imgW, imgH);
        const sev = hasFailCollision ? 'fail' : 'warn';
        penalty += hasFailCollision ? 20 : 8;
        issues.push({
          code: 'ELEMENT_UI_COLLISION',
          severity: sev,
          elementId: el.id || `el_${i}`,
          elementLabel: el.label || el.type || `element_${i}`,
          collisions,
          message: `Element '${el.label || el.id || i}' overlaps platform UI zone(s): ${collisions.map(c => `${c.zoneId} (${(c.overlapRatioOfElement * 100).toFixed(1)}%)`).join(', ')}.`
        });
        fixes.push({
          action: 'reposition_element',
          elementId: el.id || `el_${i}`,
          suggestedBox: suggestedNorm,
          suggestedBoxPx: suggestedPx
        });
        elementResults.push({
          id: el.id || `el_${i}`,
          status: sev,
          collisions,
          suggestedBox: suggestedNorm,
          suggestedBoxPx: suggestedPx
        });
      } else {
        elementResults.push({
          id: el.id || `el_${i}`,
          status: 'pass',
          collisions: []
        });
      }
    }
  }

  const score = Math.max(0, Math.min(100, Math.round(100 - penalty)));
  const hasFail = issues.some(i => i.severity === 'fail');
  const status = hasFail || score < 65 ? 'fail' : (issues.length > 0 || score < 88 ? 'warn' : 'pass');

  return {
    platform: spec.id,
    imageFormat: decoded ? decoded.format : null,
    dimensions: { width: imgW, height: imgH },
    pixelsDecoded: Boolean(decoded && decoded.pixelsDecoded),
    status,
    score,
    safeRect: spec.safeRect,
    safeRectPx: boxToPx(spec.safeRect, imgW, imgH),
    pixelMetrics,
    elementResults,
    issues,
    fixes
  };
}
