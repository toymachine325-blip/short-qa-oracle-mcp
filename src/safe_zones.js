/**
 * src/safe_zones.js
 * Verified 2026 platform UI safe-zone coordinates & audio loudness standards
 * for YouTube Shorts, TikTok, Instagram Reels, and YouTube Thumbnails.
 * Zero dependencies, Web Standard ES Module (Cloudflare Workers + Node.js).
 */

export const PLATFORMS = {
  youtube_shorts: {
    id: 'youtube_shorts',
    name: 'YouTube Shorts',
    aspectRatio: '9:16',
    recommendedSize: { width: 1080, height: 1920 },
    audioStandards: {
      targetLufs: -14.0,
      toleranceLufs: 1.5,
      maxTruePeakDbtp: -1.0,
      recommendedSampleRateHz: 48000
    },
    captionStandards: {
      jpIdealCps: [4.0, 7.5],
      jpMaxCps: 12.0,
      enIdealCps: [12.0, 18.0],
      enMaxCps: 28.0,
      maxOpeningSilenceSec: 1.5,
      maxGapSec: 1.8
    },
    safeRect: { x: 0.05, y: 0.11, width: 0.79, height: 0.68 },
    dangerZones: [
      {
        id: 'top_header',
        label: 'Top Status & Search Bar',
        x: 0.0, y: 0.0, width: 1.0, height: 0.11,
        severity: 'warn',
        reason: 'Covered by mobile status bar, search icon, and Shorts top controls.'
      },
      {
        id: 'right_action_bar',
        label: 'Right Engagement Buttons (Like/Dislike/Comment/Share/Sound)',
        x: 0.84, y: 0.42, width: 0.16, height: 0.58,
        severity: 'fail',
        reason: 'Covered by YouTube Shorts right-side engagement buttons and sound thumbnail.'
      },
      {
        id: 'bottom_overlay',
        label: 'Bottom Channel Handle, Title & Audio Bar',
        x: 0.0, y: 0.79, width: 1.0, height: 0.21,
        severity: 'fail',
        reason: 'Covered by channel handle, subscribe button, caption text, and progress scrubber.'
      }
    ]
  },

  tiktok: {
    id: 'tiktok',
    name: 'TikTok',
    aspectRatio: '9:16',
    recommendedSize: { width: 1080, height: 1920 },
    audioStandards: {
      targetLufs: -14.0,
      toleranceLufs: 1.5,
      maxTruePeakDbtp: -1.0,
      recommendedSampleRateHz: 48000
    },
    captionStandards: {
      jpIdealCps: [4.5, 8.0],
      jpMaxCps: 12.5,
      enIdealCps: [13.0, 19.0],
      enMaxCps: 29.0,
      maxOpeningSilenceSec: 1.2,
      maxGapSec: 1.5
    },
    safeRect: { x: 0.05, y: 0.12, width: 0.78, height: 0.63 },
    dangerZones: [
      {
        id: 'top_header',
        label: 'Top Following / For You / Search Navigation',
        x: 0.0, y: 0.0, width: 1.0, height: 0.12,
        severity: 'warn',
        reason: 'Covered by TikTok top navigation bar and search icon.'
      },
      {
        id: 'right_action_bar',
        label: 'Right Profile, Like, Comment, Bookmark & Share Column',
        x: 0.83, y: 0.38, width: 0.17, height: 0.62,
        severity: 'fail',
        reason: 'Covered by TikTok right-side creator avatar, engagement buttons, and spinning disc.'
      },
      {
        id: 'bottom_overlay',
        label: 'Bottom Username, Description, Hashtags & Sound Ticker',
        x: 0.0, y: 0.75, width: 1.0, height: 0.25,
        severity: 'fail',
        reason: 'Covered by multi-line caption, hashtags, anchor links, and bottom nav bar.'
      }
    ]
  },

  instagram_reels: {
    id: 'instagram_reels',
    name: 'Instagram Reels',
    aspectRatio: '9:16',
    recommendedSize: { width: 1080, height: 1920 },
    audioStandards: {
      targetLufs: -14.0,
      toleranceLufs: 1.5,
      maxTruePeakDbtp: -1.0,
      recommendedSampleRateHz: 48000
    },
    captionStandards: {
      jpIdealCps: [4.0, 7.5],
      jpMaxCps: 12.0,
      enIdealCps: [12.0, 18.0],
      enMaxCps: 28.0,
      maxOpeningSilenceSec: 1.5,
      maxGapSec: 1.8
    },
    safeRect: { x: 0.05, y: 0.11, width: 0.79, height: 0.66 },
    dangerZones: [
      {
        id: 'top_header',
        label: 'Top Reels Header & Camera Icon',
        x: 0.0, y: 0.0, width: 1.0, height: 0.11,
        severity: 'warn',
        reason: 'Covered by Reels header label and camera shortcut.'
      },
      {
        id: 'right_action_bar',
        label: 'Right Like, Comment, Share & Audio Icons',
        x: 0.84, y: 0.45, width: 0.16, height: 0.55,
        severity: 'fail',
        reason: 'Covered by Instagram Reels right action column.'
      },
      {
        id: 'bottom_overlay',
        label: 'Bottom Profile, Caption & Audio Pill',
        x: 0.0, y: 0.77, width: 1.0, height: 0.23,
        severity: 'fail',
        reason: 'Covered by account name, follow button, caption preview, and audio bar.'
      }
    ]
  },

  youtube_thumbnail: {
    id: 'youtube_thumbnail',
    name: 'YouTube Thumbnail (16:9)',
    aspectRatio: '16:9',
    recommendedSize: { width: 1280, height: 720 },
    audioStandards: null,
    captionStandards: null,
    safeRect: { x: 0.04, y: 0.05, width: 0.92, height: 0.88 },
    dangerZones: [
      {
        id: 'duration_badge',
        label: 'Bottom-Right Timestamp / Duration Badge',
        x: 0.80, y: 0.80, width: 0.20, height: 0.20,
        severity: 'fail',
        reason: 'Covered by YouTube video duration badge (e.g. 12:34) and Watch Later hover icon.'
      },
      {
        id: 'edge_crop_margin',
        label: 'Outer Rounded-Corner Crop Margin (Top/Bottom 4%)',
        x: 0.0, y: 0.0, width: 1.0, height: 0.04,
        severity: 'warn',
        reason: 'May clip on rounded card thumbnails in mobile feeds.'
      }
    ]
  }
};

export function getPlatformSpec(platformId = 'youtube_shorts') {
  const key = String(platformId || 'youtube_shorts').trim().toLowerCase();
  return PLATFORMS[key] || null;
}

export function listPlatformSpecs(platformId = null) {
  if (platformId) {
    const spec = getPlatformSpec(platformId);
    if (!spec) return null;
    return [enrichPixelCoords(spec)];
  }
  return Object.values(PLATFORMS).map(enrichPixelCoords);
}

export function enrichPixelCoords(spec) {
  const { width, height } = spec.recommendedSize;
  const toPx = (r) => ({
    x: Math.round(r.x * width),
    y: Math.round(r.y * height),
    width: Math.round(r.width * width),
    height: Math.round(r.height * height)
  });
  return {
    ...spec,
    safeRectPx: toPx(spec.safeRect),
    dangerZones: spec.dangerZones.map(z => ({
      ...z,
      rectPx: toPx(z)
    }))
  };
}

/**
 * Computes intersection area & overlap ratio of boxA against boxB (both normalized 0..1).
 */
export function computeRectOverlap(boxA, boxB) {
  const x1 = Math.max(boxA.x, boxB.x);
  const y1 = Math.max(boxA.y, boxB.y);
  const x2 = Math.min(boxA.x + boxA.width, boxB.x + boxB.width);
  const y2 = Math.min(boxA.y + boxA.height, boxB.y + boxB.height);
  const interW = Math.max(0, x2 - x1);
  const interH = Math.max(0, y2 - y1);
  const interArea = interW * interH;
  const boxArea = Math.max(1e-9, boxA.width * boxA.height);
  return {
    overlaps: interArea > 0,
    intersectionArea: Number(interArea.toFixed(6)),
    overlapRatioOfElement: Number((interArea / boxArea).toFixed(4))
  };
}

/**
 * Clamps an element box inside the platform safeRect so an AI agent can auto-reposition it.
 */
export function suggestSafeBox(box, safeRect) {
  const w = Math.min(box.width, safeRect.width);
  const h = Math.min(box.height, safeRect.height);
  const x = Math.min(Math.max(box.x, safeRect.x), safeRect.x + safeRect.width - w);
  const y = Math.min(Math.max(box.y, safeRect.y), safeRect.y + safeRect.height - h);
  return {
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    width: Number(w.toFixed(4)),
    height: Number(h.toFixed(4))
  };
}
