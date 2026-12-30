/**
 * src/caption_qa.js
 * Bilingual (Japanese / English) Caption & Script Pacing QA Engine
 * Parses SRT, LRC, or structured segment arrays and audits retention-critical
 * pacing, reading speed (CPS), opening hook latency, dead-air gaps, and line overflow.
 */

import { getPlatformSpec } from './safe_zones.js';

function parseSrtTime(ts) {
  const m = String(ts || '').trim().match(/^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})$/);
  if (!m) return null;
  const hh = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  const ss = parseInt(m[3], 10);
  const ms = parseInt(m[4].padEnd(3, '0'), 10);
  return hh * 3600 + mm * 60 + ss + ms / 1000;
}

export function parseSrt(srtText) {
  const blocks = String(srtText || '').replace(/\r\n/g, '\n').trim().split(/\n\s*\n/);
  const segments = [];
  for (const block of blocks) {
    const lines = block.split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    const timeLineIdx = lines.findIndex(l => l.includes('-->'));
    if (timeLineIdx === -1) continue;
    const parts = lines[timeLineIdx].split('-->');
    if (parts.length !== 2) continue;
    const startSec = parseSrtTime(parts[0]);
    const endSec = parseSrtTime(parts[1]);
    const text = lines.slice(timeLineIdx + 1).join('\n').trim();
    if (startSec !== null && endSec !== null && text) {
      segments.push({ startSec, endSec, text });
    }
  }
  return segments;
}

export function parseLrc(lrcText, fallbackDurationSec = 2.5) {
  const lines = String(lrcText || '').replace(/\r\n/g, '\n').split('\n');
  const raw = [];
  const tagRegex = /\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g;
  for (const line of lines) {
    const matches = [...line.matchAll(tagRegex)];
    if (matches.length === 0) continue;
    const text = line.replace(tagRegex, '').trim();
    if (!text) continue;
    for (const m of matches) {
      const mm = parseInt(m[1], 10);
      const ss = parseInt(m[2], 10);
      const frac = m[3] ? parseInt(m[3].padEnd(3, '0'), 10) / 1000 : 0;
      raw.push({ startSec: mm * 60 + ss + frac, text });
    }
  }
  raw.sort((a, b) => a.startSec - b.startSec);
  return raw.map((item, i) => {
    const nextStart = i + 1 < raw.length ? raw[i + 1].startSec : item.startSec + fallbackDurationSec;
    const endSec = Math.max(item.startSec + 0.4, Math.min(nextStart, item.startSec + 6.0));
    return {
      startSec: Number(item.startSec.toFixed(3)),
      endSec: Number(endSec.toFixed(3)),
      text: item.text
    };
  });
}

function detectLanguage(segments, explicitLang) {
  if (explicitLang === 'ja' || explicitLang === 'en') return explicitLang;
  const allText = segments.map(s => s.text || '').join('');
  if (!allText) return 'en';
  const cjkMatches = allText.match(/[\u3040-\u30FF\u4E00-\u9FFF]/g) || [];
  return (cjkMatches.length / allText.length) >= 0.2 ? 'ja' : 'en';
}

function countVisibleChars(text) {
  return String(text || '').replace(/\s+/g, '').length;
}

/**
 * Main Caption & Script Pacing QA Auditor
 */
export function auditCaptionPacing({
  platform = 'youtube_shorts',
  language = 'auto',
  srt = null,
  lrc = null,
  segments = null,
  totalDurationSec = null
} = {}) {
  const spec = getPlatformSpec(platform);
  if (!spec) {
    throw new Error(`Unsupported platform: '${platform}'. Use youtube_shorts, tiktok, or instagram_reels.`);
  }

  let parsed = [];
  let inputFormat = 'segments';
  if (Array.isArray(segments) && segments.length > 0) {
    parsed = segments.map((s, idx) => ({
      index: idx,
      startSec: Number(s.startSec ?? s.start ?? 0),
      endSec: Number(s.endSec ?? s.end ?? 0),
      text: String(s.text || '').trim()
    })).filter(s => s.text.length > 0);
  } else if (typeof srt === 'string' && srt.trim()) {
    inputFormat = 'srt';
    parsed = parseSrt(srt).map((s, idx) => ({ index: idx, ...s }));
  } else if (typeof lrc === 'string' && lrc.trim()) {
    inputFormat = 'lrc';
    parsed = parseLrc(lrc).map((s, idx) => ({ index: idx, ...s }));
  }

  if (parsed.length === 0) {
    throw new Error('No valid caption segments found. Provide non-empty `segments`, `srt`, or `lrc`.');
  }

  if (parsed.length > 500) {
    throw new Error('Too many caption segments (max 500 per audit call).');
  }

  const lang = detectLanguage(parsed, language);
  const thresholds = lang === 'ja'
    ? { idealMinCps: 4.0, idealMaxCps: 7.5, warnCps: 9.0, failCps: 12.0, warnLineChars: 14, failLineChars: 18 }
    : { idealMinCps: 12.0, idealMaxCps: 18.0, warnCps: 22.0, failCps: 28.0, warnLineChars: 32, failLineChars: 42 };

  const maxOpeningSilence = spec.captionStandards ? spec.captionStandards.maxOpeningSilenceSec : 1.5;
  const maxGapSec = spec.captionStandards ? spec.captionStandards.maxGapSec : 1.8;

  const issues = [];
  const fixes = [];
  let penalty = 0;

  const sorted = [...parsed].sort((a, b) => a.startSec - b.startSec);

  // 1. Opening Hook Latency Check (0.0s - 1.5s)
  const firstStart = sorted[0].startSec;
  if (firstStart > maxOpeningSilence) {
    const severity = firstStart > 2.5 ? 'fail' : 'warn';
    penalty += severity === 'fail' ? 25 : 12;
    issues.push({
      code: 'LATE_OPENING_HOOK',
      severity,
      segmentIndex: 0,
      message: `First caption appears at ${firstStart.toFixed(2)}s (threshold <= ${maxOpeningSilence}s). High early-swipe risk.`
    });
    fixes.push({
      segmentIndex: 0,
      action: 'shift_opening_earlier',
      suggestedStartSec: 0.2,
      note: 'Start visual/text hook within the first 0.5 seconds to prevent swipe-away.'
    });
  }

  let cpsSum = 0;
  let validDurCount = 0;
  let maxCps = 0;
  let maxLineLen = 0;
  let deadAirCount = 0;
  let overlapCount = 0;

  for (let i = 0; i < sorted.length; i++) {
    const seg = sorted[i];
    const dur = seg.endSec - seg.startSec;

    // 2. Invalid / negative duration
    if (!(dur > 0)) {
      penalty += 20;
      issues.push({
        code: 'INVALID_DURATION',
        severity: 'fail',
        segmentIndex: i,
        message: `Segment #${i} has non-positive duration (${seg.startSec}s -> ${seg.endSec}s).`
      });
      fixes.push({
        segmentIndex: i,
        action: 'fix_timestamps',
        suggestedEndSec: Number((seg.startSec + 1.5).toFixed(2))
      });
      continue;
    }

    // 3. Reading Speed (CPS)
    const chars = lang === 'ja' ? countVisibleChars(seg.text) : seg.text.replace(/\n/g, ' ').trim().length;
    const cps = chars / dur;
    cpsSum += cps;
    validDurCount++;
    if (cps > maxCps) maxCps = cps;

    if (cps > thresholds.failCps) {
      penalty += 15;
      issues.push({
        code: 'CPS_TOO_FAST',
        severity: 'fail',
        segmentIndex: i,
        cps: Number(cps.toFixed(2)),
        message: `Segment #${i} ("${seg.text.slice(0, 24)}") is too fast to read (${cps.toFixed(1)} chars/s > ${thresholds.failCps}).`
      });
      fixes.push({
        segmentIndex: i,
        action: 'extend_duration_or_shorten_text',
        minRecommendedDurationSec: Number((chars / thresholds.idealMaxCps).toFixed(2)),
        maxRecommendedChars: Math.max(4, Math.floor(dur * thresholds.idealMaxCps))
      });
    } else if (cps > thresholds.warnCps) {
      penalty += 6;
      issues.push({
        code: 'CPS_SLIGHTLY_FAST',
        severity: 'warn',
        segmentIndex: i,
        cps: Number(cps.toFixed(2)),
        message: `Segment #${i} reading speed is brisk (${cps.toFixed(1)} chars/s; ideal <= ${thresholds.idealMaxCps}).`
      });
    }

    // 4. Overly static caption (> 5.0s)
    if (dur > 5.0) {
      penalty += 5;
      issues.push({
        code: 'STATIC_CAPTION_TOO_LONG',
        severity: 'warn',
        segmentIndex: i,
        durationSec: Number(dur.toFixed(2)),
        message: `Segment #${i} stays static for ${dur.toFixed(1)}s (> 5.0s). Split into 2 visual beats for retention.`
      });
    }

    // 5. Line length overflow (9:16 mobile readability)
    const lines = seg.text.split('\n');
    const longestLine = Math.max(...lines.map(l => l.trim().length));
    if (longestLine > maxLineLen) maxLineLen = longestLine;

    if (longestLine > thresholds.failLineChars) {
      penalty += 10;
      issues.push({
        code: 'LINE_OVERFLOW',
        severity: 'fail',
        segmentIndex: i,
        lineLength: longestLine,
        message: `Segment #${i} has ${longestLine} chars on one line (max ${thresholds.failLineChars} for 9:16 mobile). Risk of UI collision or tiny font.`
      });
      fixes.push({
        segmentIndex: i,
        action: 'wrap_line',
        maxCharsPerLine: thresholds.warnLineChars
      });
    } else if (longestLine > thresholds.warnLineChars) {
      penalty += 4;
      issues.push({
        code: 'LINE_WIDE',
        severity: 'warn',
        segmentIndex: i,
        lineLength: longestLine,
        message: `Segment #${i} line is slightly wide (${longestLine} chars; ideal <= ${thresholds.warnLineChars}).`
      });
    }

    if (lines.length > 3) {
      penalty += 8;
      issues.push({
        code: 'TOO_MANY_LINES',
        severity: 'warn',
        segmentIndex: i,
        lineCount: lines.length,
        message: `Segment #${i} spans ${lines.length} lines (keep <= 2–3 lines to avoid blocking visuals).`
      });
    }

    // 6. Inter-segment gaps & overlaps
    if (i > 0) {
      const prev = sorted[i - 1];
      const gap = seg.startSec - prev.endSec;
      if (gap < -0.05) {
        overlapCount++;
        penalty += 12;
        issues.push({
          code: 'TIMESTAMP_OVERLAP',
          severity: 'fail',
          segmentIndex: i,
          overlapSec: Number(Math.abs(gap).toFixed(3)),
          message: `Segment #${i} overlaps previous segment by ${Math.abs(gap).toFixed(2)}s.`
        });
        fixes.push({
          segmentIndex: i,
          action: 'trim_previous_end',
          suggestedPrevEndSec: Number(seg.startSec.toFixed(3))
        });
      } else if (gap > maxGapSec) {
        deadAirCount++;
        const sev = gap > 2.8 ? 'fail' : 'warn';
        penalty += sev === 'fail' ? 14 : 6;
        issues.push({
          code: 'DEAD_AIR_GAP',
          severity: sev,
          segmentIndex: i,
          gapSec: Number(gap.toFixed(2)),
          message: `${gap.toFixed(2)}s caption silence gap before segment #${i} (threshold <= ${maxGapSec}s).`
        });
      }
    }
  }

  // 7. End-cutout check (if totalDurationSec provided)
  const lastEnd = sorted[sorted.length - 1].endSec;
  if (typeof totalDurationSec === 'number' && totalDurationSec > 0) {
    if (lastEnd > totalDurationSec + 0.1) {
      penalty += 15;
      issues.push({
        code: 'CAPTION_EXCEEDS_VIDEO_END',
        severity: 'fail',
        segmentIndex: sorted.length - 1,
        message: `Final caption ends at ${lastEnd.toFixed(2)}s, exceeding video duration (${totalDurationSec.toFixed(2)}s).`
      });
    }
  }

  const score = Math.max(0, Math.min(100, Math.round(100 - penalty)));
  const hasFail = issues.some(i => i.severity === 'fail');
  const status = hasFail || score < 65 ? 'fail' : (issues.length > 0 || score < 88 ? 'warn' : 'pass');

  return {
    platform: spec.id,
    inputFormat,
    detectedLanguage: lang,
    status,
    score,
    metrics: {
      segmentCount: sorted.length,
      firstCaptionStartSec: Number(firstStart.toFixed(3)),
      lastCaptionEndSec: Number(lastEnd.toFixed(3)),
      averageCps: validDurCount > 0 ? Number((cpsSum / validDurCount).toFixed(2)) : 0,
      maxCps: Number(maxCps.toFixed(2)),
      maxLineLength: maxLineLen,
      deadAirGapCount: deadAirCount,
      overlapCount
    },
    issues,
    fixes
  };
}
