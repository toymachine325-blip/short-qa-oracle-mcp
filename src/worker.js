/**
 * src/worker.js
 * Short QA Oracle MCP Server — Cloudflare Workers Entry Point
 * Zero-dependency Web Standard ES Module (MCP Streamable HTTP + Google A2A Agent Card + x402 v2 + API-key Hybrid Billing)
 */

import { listPlatformSpecs } from './safe_zones.js';
import { auditFrameVisualQa } from './visual_qa.js';
import { auditCaptionPacing } from './caption_qa.js';
import {
  TOOL_PRICES,
  getX402Config,
  encodeBase64Json,
  decodeBase64Json,
  sha256Hex,
  extractPaymentSignature,
  buildPaymentRequirements,
  buildPaymentRequiredEnvelope,
  createReplayGuard,
  verifyWithFacilitator,
  settleWithFacilitator
} from './x402.js';

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);
const MAX_BODY_BYTES = 8 * 1024 * 1024; // 8MB (supports 5MB Base64 PNG payloads)

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key, PAYMENT-SIGNATURE, X-PAYMENT',
  'Access-Control-Expose-Headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE, Retry-After'
};

const TOOL_GET_PLATFORM_SAFE_ZONES = {
  name: 'get_platform_safe_zones',
  description: '[Free / 0 USDC] Get verified 2026 UI safe-zone coordinates (normalized + pixels), danger zones, recommended resolution, audio loudness standards (LUFS/dBTP), and caption CPS targets for YouTube Shorts, TikTok, Instagram Reels, and YouTube Thumbnails. No key or payment required.',
  inputSchema: {
    type: 'object',
    properties: {
      platform: {
        type: 'string',
        description: 'Optional platform filter: youtube_shorts, tiktok, instagram_reels, or youtube_thumbnail. Omit to retrieve all.',
        enum: ['youtube_shorts', 'tiktok', 'instagram_reels', 'youtube_thumbnail']
      }
    }
  }
};

const TOOL_CHECK_FRAME_VISUAL_QA = {
  name: 'check_frame_visual_qa',
  description: '[$0.05 USDC via x402 or API Key] Audit a short-form video frame or thumbnail (PNG/JPEG Base64, public URL, or overlay element bounding boxes) for platform UI safe-zone collisions, resolution/aspect ratio mismatches, blackout/washout frames, low contrast, and edge clutter. Returns score (0-100), issues, and exact repositioned safeRect fix coordinates.',
  inputSchema: {
    type: 'object',
    properties: {
      platform: {
        type: 'string',
        enum: ['youtube_shorts', 'tiktok', 'instagram_reels', 'youtube_thumbnail'],
        description: 'Target platform (default: youtube_shorts).'
      },
      imageBase64: {
        type: 'string',
        description: 'PNG or JPEG image encoded as Base64 (optional data URI prefix accepted, max 5MB).'
      },
      imageUrl: {
        type: 'string',
        description: 'Direct public http/https URL of PNG or JPEG image (SSRF protected, no redirects, max 5MB).'
      },
      width: {
        type: 'number',
        description: 'Optional canvas width in px when auditing elements without an image (default: platform recommended).'
      },
      height: {
        type: 'number',
        description: 'Optional canvas height in px when auditing elements without an image (default: platform recommended).'
      },
      elements: {
        type: 'array',
        description: 'Optional list of text/logo/CTA bounding boxes to check for exact UI collision.',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            label: { type: 'string' },
            type: { type: 'string' },
            x: { type: 'number' },
            y: { type: 'number' },
            width: { type: 'number' },
            height: { type: 'number' },
            unit: { type: 'string', enum: ['normalized', 'px'] }
          },
          required: ['x', 'y', 'width', 'height']
        }
      },
      apiKey: {
        type: 'string',
        description: 'Optional API key (alternative to x402 PAYMENT-SIGNATURE header).'
      }
    }
  }
};

const TOOL_CHECK_CAPTION_PACING_QA = {
  name: 'check_caption_pacing_qa',
  description: '[$0.03 USDC via x402 or API Key] Audit Japanese or English short-form video captions/subtitles (SRT, LRC, or structured segments) for opening hook latency, reading speed (CPS), static caption duration, line overflow on 9:16 mobile, dead-air gaps, and timestamp overlaps. Returns score (0-100), metrics, issues, and actionable fixes.',
  inputSchema: {
    type: 'object',
    properties: {
      platform: {
        type: 'string',
        enum: ['youtube_shorts', 'tiktok', 'instagram_reels'],
        description: 'Target platform (default: youtube_shorts).'
      },
      language: {
        type: 'string',
        enum: ['auto', 'ja', 'en'],
        description: 'Caption language for CPS/line-width thresholds (default: auto).'
      },
      srt: {
        type: 'string',
        description: 'SRT subtitle text.'
      },
      lrc: {
        type: 'string',
        description: 'LRC timestamped lyrics/caption text.'
      },
      segments: {
        type: 'array',
        description: 'Structured caption array: [{ startSec, endSec, text }].',
        items: {
          type: 'object',
          properties: {
            startSec: { type: 'number' },
            endSec: { type: 'number' },
            text: { type: 'string' }
          },
          required: ['startSec', 'endSec', 'text']
        }
      },
      totalDurationSec: {
        type: 'number',
        description: 'Optional video duration in seconds to catch captions running past the end.'
      },
      apiKey: {
        type: 'string',
        description: 'Optional API key (alternative to x402 PAYMENT-SIGNATURE header).'
      }
    }
  }
};

const ALL_TOOLS = [
  TOOL_GET_PLATFORM_SAFE_ZONES,
  TOOL_CHECK_FRAME_VISUAL_QA,
  TOOL_CHECK_CAPTION_PACING_QA
];

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
      ...extraHeaders
    }
  });
}

function getClientIp(request) {
  const cf = request.headers.get('cf-connecting-ip');
  if (cf && cf.trim()) return cf.trim();
  const xff = request.headers.get('x-forwarded-for');
  if (xff && xff.trim()) return xff.split(',')[0].trim();
  return 'unknown';
}

function createRateLimiter(maxPerWindow, windowMs = 60000) {
  const hits = new Map();
  return function check(ip, now = Date.now()) {
    let list = hits.get(ip);
    if (!list) {
      list = [];
      hits.set(ip, list);
    }
    const cutoff = now - windowMs;
    while (list.length > 0 && list[0] <= cutoff) list.shift();
    if (list.length >= maxPerWindow) {
      const retryAfterSec = Math.max(1, Math.ceil((list[0] + windowMs - now) / 1000));
      return { allowed: false, retryAfterSec };
    }
    list.push(now);
    if (hits.size > 500) {
      for (const [k, arr] of hits.entries()) {
        if (arr.length === 0 || arr[arr.length - 1] <= cutoff) hits.delete(k);
      }
    }
    return { allowed: true, retryAfterSec: 0 };
  };
}

function getApiKeyFromHeaders(headers, bodyArgs = null) {
  const xKey = headers.get('x-api-key');
  if (xKey && xKey.trim()) return xKey.trim();
  const auth = headers.get('authorization') || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (m && m[1].trim()) return m[1].trim();
  if (bodyArgs && typeof bodyArgs.apiKey === 'string' && bodyArgs.apiKey.trim()) {
    return bodyArgs.apiKey.trim();
  }
  return null;
}

function parseConfiguredApiKeys(env) {
  const raw = typeof env?.API_KEYS === 'string' ? env.API_KEYS : '';
  const set = new Set();
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (trimmed) set.add(trimmed);
  }
  return set;
}

function isFreeBeta(env) {
  return String(env?.FREE_BETA || '').toLowerCase() === 'true';
}

function getBaseUrl(request) {
  const url = new URL(request.url);
  const proto = request.headers.get('x-forwarded-proto') || url.protocol.replace(':', '');
  const host = request.headers.get('host') || url.host;
  return `${proto}://${host}`.replace(/\/+$/, '');
}

function buildMcpMetadata(baseUrl, env) {
  const version = env?.SERVICE_VERSION || '1.0.0';
  return {
    $schema: 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json',
    name: 'io.github.toymachine325-blip/short-qa-oracle-mcp',
    title: 'Short QA Oracle MCP (Video, Thumbnail & Caption QA)',
    description: 'Automated pre-publish QA oracle for YouTube Shorts, TikTok, and Reels: UI safe-zone collision detection, visual readability checks, and JP/EN caption pacing audits with x402 v2 micropayments.',
    version,
    homepage: baseUrl,
    remotes: [
      {
        type: 'streamable-http',
        url: `${baseUrl}/mcp`
      }
    ]
  };
}

function buildAgentCard(baseUrl, env) {
  const version = env?.SERVICE_VERSION || '1.0.0';
  const x402Cfg = getX402Config(env);
  return {
    name: 'Short QA Oracle',
    description: 'Automated visual safe-zone, thumbnail readability, and JP/EN caption pacing QA agent for short-form video creators and autonomous AI pipelines.',
    url: `${baseUrl}/mcp`,
    version,
    provider: {
      organization: '創音知能 (Souon Chinou)',
      url: baseUrl
    },
    capabilities: {
      streaming: false,
      pushNotifications: false,
      stateTransitionHistory: false
    },
    defaultInputModes: ['application/json', 'text/plain'],
    defaultOutputModes: ['application/json'],
    authentication: {
      schemes: ['x402', 'bearer', 'apiKey']
    },
    skills: [
      {
        id: 'get_platform_safe_zones',
        name: 'Platform Safe Zones & Audio Specs',
        description: 'Free lookup of 2026 UI danger zones, safe rectangles, LUFS/dBTP audio targets, and caption CPS standards.',
        tags: ['safe-zone', 'youtube-shorts', 'tiktok', 'reels', 'free'],
        pricing: { amountUsdc: '0.00' }
      },
      {
        id: 'check_frame_visual_qa',
        name: 'Frame & Thumbnail Visual QA',
        description: 'Detects UI collisions, aspect ratio mismatches, blackout/washout frames, low contrast, and edge clutter with exact reposition coordinates.',
        tags: ['visual-qa', 'png', 'jpeg', 'safe-zone', 'collision'],
        pricing: { amountUsdc: TOOL_PRICES.check_frame_visual_qa.displayUsdc }
      },
      {
        id: 'check_caption_pacing_qa',
        name: 'Caption & Script Pacing QA (JP/EN)',
        description: 'Audits SRT/LRC/JSON captions for hook latency, reading speed (CPS), mobile line overflow, dead air, and overlaps.',
        tags: ['caption-qa', 'srt', 'lrc', 'retention', 'japanese', 'english'],
        pricing: { amountUsdc: TOOL_PRICES.check_caption_pacing_qa.displayUsdc }
      }
    ],
    extensions: {
      mcp: `${baseUrl}/mcp`,
      llmsTxt: `${baseUrl}/llms.txt`,
      x402: {
        enabled: x402Cfg.enabled,
        version: 2,
        network: x402Cfg.network,
        facilitator: x402Cfg.facilitatorUrl
      }
    }
  };
}

function buildLlmsTxt(baseUrl, env) {
  const x402Cfg = getX402Config(env);
  const freeBeta = isFreeBeta(env);
  return [
    '# Short QA Oracle MCP',
    '',
    '> Automated pre-publish QA oracle for YouTube Shorts, TikTok, Instagram Reels, and YouTube Thumbnails.',
    '> Machine-readable JSON scoring (0-100) + exact fix coordinates over MCP Streamable HTTP & x402 v2.',
    '',
    '## Endpoints',
    `- MCP JSON-RPC (POST): ${baseUrl}/mcp`,
    `- A2A Agent Card (GET): ${baseUrl}/.well-known/agent.json`,
    `- MCP Server Metadata (GET): ${baseUrl}/.well-known/mcp.json`,
    `- Safe Zones JSON (GET): ${baseUrl}/api/safe-zones`,
    `- Caption QA Live Demo (POST): ${baseUrl}/api/demo/caption-qa`,
    `- Health Check (GET): ${baseUrl}/health`,
    '',
    '## Payments',
    `- free_beta: ${freeBeta ? 'true (all tools 0 USDC)' : 'false'}`,
    `- x402_v2: ${x402Cfg.enabled ? `enabled (network: ${x402Cfg.network}, header: PAYMENT-SIGNATURE, facilitator: ${x402Cfg.facilitatorUrl})` : 'disabled (set X402_PAY_TO_ADDRESS)'}`,
    '- api_key: supported via x-api-key or Authorization: Bearer <key>',
    '',
    '## Tools',
    '- `get_platform_safe_zones`: Free (0 USDC). Returns UI safe rects, danger zones, LUFS/dBTP targets, and caption CPS standards.',
    '- `check_frame_visual_qa`: $0.05 USDC. Audits PNG/JPEG (Base64 or public URL) and/or element bounding boxes for UI collisions & readability.',
    '- `check_caption_pacing_qa`: $0.03 USDC. Audits JP/EN SRT, LRC, or segment arrays for hook timing, CPS, line overflow, overlaps, and gaps.',
    ''
  ].join('\n');
}

function renderLandingPage(baseUrl, env) {
  const x402Cfg = getX402Config(env);
  const freeBeta = isFreeBeta(env);
  const badgeText = freeBeta
    ? 'FREE BETA • 0 USDC'
    : (x402Cfg.enabled ? 'x402 v2 LIVE • BASE USDC' : 'MCP + A2A READY');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Short QA Oracle MCP — Automated Video &amp; Caption QA</title>
  <style>
    :root {
      --bg: #070b14;
      --card: #111827;
      --border: #1f2937;
      --text: #f8fafc;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --green: #10b981;
      --amber: #f59e0b;
      --red: #ef4444;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans JP", sans-serif;
      line-height: 1.55;
      padding: 20px 14px 64px;
      max-width: 720px;
      margin: 0 auto;
    }
    .badge {
      display: inline-block;
      background: rgba(16, 185, 129, 0.14);
      color: var(--green);
      border: 1px solid rgba(16, 185, 129, 0.4);
      border-radius: 999px;
      padding: 4px 12px;
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.04em;
      margin-bottom: 10px;
    }
    h1 { font-size: 26px; line-height: 1.25; margin-bottom: 8px; }
    p.lead { color: var(--muted); font-size: 14px; margin-bottom: 20px; }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px;
      margin-bottom: 16px;
    }
    .card h2 { font-size: 16px; margin-bottom: 10px; color: #fff; }
    .tool {
      border-top: 1px solid var(--border);
      padding-top: 10px;
      margin-top: 10px;
    }
    .tool:first-of-type { border-top: none; padding-top: 0; margin-top: 0; }
    .tool-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
    .tool-name { font-family: ui-monospace, Menlo, monospace; font-size: 13px; color: var(--accent); font-weight: 700; }
    .price { font-size: 12px; font-weight: 700; color: var(--green); }
    .tool-desc { font-size: 13px; color: var(--muted); margin-top: 4px; }
    code.ep {
      display: block;
      background: #020617;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px;
      font-family: ui-monospace, Menlo, monospace;
      font-size: 12px;
      color: var(--accent);
      word-break: break-all;
      margin-top: 6px;
    }
    label { display: block; font-size: 12px; color: var(--muted); margin: 8px 0 4px; }
    select, textarea {
      width: 100%;
      background: #020617;
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px;
      font-size: 13px;
    }
    select { min-height: 44px; }
    textarea { min-height: 110px; font-family: ui-monospace, Menlo, monospace; resize: vertical; }
    button {
      width: 100%;
      min-height: 44px;
      margin-top: 10px;
      background: var(--accent);
      color: #082f49;
      border: none;
      border-radius: 8px;
      font-size: 14px;
      font-weight: 800;
      cursor: pointer;
    }
    pre#demoOut {
      display: none;
      margin-top: 12px;
      background: #020617;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px;
      font-size: 12px;
      overflow-x: auto;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .links { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 10px; }
    .links a {
      color: var(--accent);
      font-size: 12px;
      text-decoration: none;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px 12px;
      min-height: 44px;
      display: inline-flex;
      align-items: center;
    }
  </style>
</head>
<body>
  <div class="badge">${badgeText}</div>
  <h1>Short QA Oracle MCP</h1>
  <p class="lead">Automated pre-publish QA for YouTube Shorts, TikTok, Instagram Reels &amp; Thumbnails. Built for AI agents that generate media but cannot inspect UI collisions or caption pacing themselves.</p>

  <section class="card">
    <h2>Connect Endpoint (MCP Streamable HTTP)</h2>
    <code class="ep">POST ${baseUrl}/mcp</code>
    <div class="links">
      <a href="/llms.txt">llms.txt</a>
      <a href="/.well-known/agent.json">A2A Agent Card</a>
      <a href="/.well-known/mcp.json">mcp.json</a>
      <a href="/api/safe-zones">Safe Zones JSON</a>
    </div>
  </section>

  <section class="card">
    <h2>Tools &amp; Pricing</h2>
    <div class="tool">
      <div class="tool-head">
        <span class="tool-name">get_platform_safe_zones</span>
        <span class="price">FREE (0 USDC)</span>
      </div>
      <div class="tool-desc">2026 UI danger zones, safe rectangles (normalized + px), LUFS/dBTP targets, and caption CPS standards.</div>
    </div>
    <div class="tool">
      <div class="tool-head">
        <span class="tool-name">check_frame_visual_qa</span>
        <span class="price">${freeBeta ? 'FREE BETA' : '$0.05 USDC / call'}</span>
      </div>
      <div class="tool-desc">Checks PNG/JPEG frames &amp; overlay bounding boxes for UI collisions, aspect ratio mismatch, blackout/washout, and edge clutter. Returns exact repositioned safe coordinates.</div>
    </div>
    <div class="tool">
      <div class="tool-head">
        <span class="tool-name">check_caption_pacing_qa</span>
        <span class="price">${freeBeta ? 'FREE BETA' : '$0.03 USDC / call'}</span>
      </div>
      <div class="tool-desc">Audits JP/EN SRT, LRC, or segments for opening hook delay, reading speed (CPS), line overflow, dead air, and overlaps.</div>
    </div>
  </section>

  <section class="card">
    <h2>Live Free Demo — Caption Pacing QA</h2>
    <label for="platform">Platform</label>
    <select id="platform">
      <option value="youtube_shorts">YouTube Shorts</option>
      <option value="tiktok">TikTok</option>
      <option value="instagram_reels">Instagram Reels</option>
    </select>
    <label for="srt">SRT Caption Sample</label>
    <textarea id="srt">1
00:00:00,200 --> 00:00:02,000
この動画、右端が隠れてない？

2
00:00:02,100 --> 00:00:04,300
3秒でUI被りを自動チェック！</textarea>
    <button id="runDemo" type="button">Run Caption QA (Free Demo)</button>
    <pre id="demoOut"></pre>
  </section>

  <script>
    document.getElementById('runDemo').addEventListener('click', async () => {
      const out = document.getElementById('demoOut');
      out.style.display = 'block';
      out.textContent = 'Running QA...';
      try {
        const res = await fetch('/api/demo/caption-qa', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            platform: document.getElementById('platform').value,
            srt: document.getElementById('srt').value
          })
        });
        const data = await res.json();
        out.textContent = JSON.stringify(data, null, 2);
      } catch (e) {
        out.textContent = 'Error: ' + e.message;
      }
    });
  </script>
</body>
</html>`;
}

async function readJsonBodySafe(request) {
  const cl = request.headers.get('content-length');
  if (cl && Number(cl) > MAX_BODY_BYTES) {
    throw new Error('Request body exceeds 8MB limit.');
  }
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) {
    throw new Error('Request body exceeds 8MB limit.');
  }
  if (!text.trim()) return {};
  return JSON.parse(text);
}

export function createWorkerHandler({ fetchFn = fetch } = {}) {
  const mcpRateLimit = createRateLimiter(30, 60000);
  const demoRateLimit = createRateLimiter(10, 60000);
  const replayGuard = createReplayGuard();

  async function executeTool(toolName, args, effectiveFetch) {
    if (toolName === 'get_platform_safe_zones') {
      const specs = listPlatformSpecs(args.platform || null);
      if (!specs) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: 'INVALID_PLATFORM', message: `Unknown platform: ${args.platform}` }) }]
        };
      }
      return {
        isError: false,
        data: {
          success: true,
          cost_usdc: '0.00',
          total_platforms: specs.length,
          platforms: specs
        }
      };
    }

    if (toolName === 'check_frame_visual_qa') {
      const result = await auditFrameVisualQa({
        platform: args.platform || 'youtube_shorts',
        imageBase64: args.imageBase64 || null,
        imageUrl: args.imageUrl || null,
        width: args.width ?? null,
        height: args.height ?? null,
        elements: args.elements || null,
        fetchFn: effectiveFetch
      });
      return {
        isError: false,
        data: {
          success: true,
          ...result
        }
      };
    }

    if (toolName === 'check_caption_pacing_qa') {
      const result = auditCaptionPacing({
        platform: args.platform || 'youtube_shorts',
        language: args.language || 'auto',
        srt: args.srt || null,
        lrc: args.lrc || null,
        segments: args.segments || null,
        totalDurationSec: args.totalDurationSec ?? null
      });
      return {
        isError: false,
        data: {
          success: true,
          ...result
        }
      };
    }

    return null; // tool not found
  }

  return async function handleRequest(request, env = {}) {
    const method = request.method.toUpperCase();
    const url = new URL(request.url);
    const pathname = url.pathname;
    const baseUrl = getBaseUrl(request);

    // CORS Preflight
    if (method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: { ...CORS_HEADERS, 'Access-Control-Max-Age': '86400' }
      });
    }

    // Landing page
    if ((pathname === '/' || pathname === '/index.html') && method === 'GET') {
      return new Response(renderLandingPage(baseUrl, env), {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          ...CORS_HEADERS
        }
      });
    }

    // Health check (never expose secrets)
    if ((pathname === '/health' || pathname === '/api/health') && method === 'GET') {
      const x402Cfg = getX402Config(env);
      return jsonResponse({
        status: 'ok',
        service: env.SERVICE_NAME || 'short-qa-oracle-mcp',
        version: env.SERVICE_VERSION || '1.0.0',
        runtime: 'cloudflare-workers',
        toolsCount: ALL_TOOLS.length,
        free_beta: isFreeBeta(env),
        x402: {
          enabled: x402Cfg.enabled,
          network: x402Cfg.network,
          facilitator: x402Cfg.facilitatorUrl
        },
        timestamp: new Date().toISOString()
      });
    }

    // llms.txt
    if (pathname === '/llms.txt' && method === 'GET') {
      return new Response(buildLlmsTxt(baseUrl, env), {
        status: 200,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'public, max-age=300',
          ...CORS_HEADERS
        }
      });
    }

    // MCP metadata
    if ((pathname === '/.well-known/mcp.json' || pathname === '/server.json') && method === 'GET') {
      return jsonResponse(buildMcpMetadata(baseUrl, env));
    }

    // Google A2A Agent Card
    if (pathname === '/.well-known/agent.json' && method === 'GET') {
      return jsonResponse(buildAgentCard(baseUrl, env));
    }

    // Free safe zones JSON lookup
    if (pathname === '/api/safe-zones' && method === 'GET') {
      const platform = url.searchParams.get('platform');
      const specs = listPlatformSpecs(platform || null);
      if (!specs) {
        return jsonResponse({ success: false, error: 'INVALID_PLATFORM', message: `Unknown platform: ${platform}` }, 400);
      }
      return jsonResponse({ success: true, total_platforms: specs.length, platforms: specs });
    }

    // Free rate-limited Caption QA live demo
    if (pathname === '/api/demo/caption-qa' && method === 'POST') {
      const ip = getClientIp(request);
      const rate = demoRateLimit(ip);
      if (!rate.allowed) {
        return jsonResponse(
          { success: false, error: 'RATE_LIMIT_EXCEEDED', message: 'Demo limit exceeded (10 req/min). Use POST /mcp.' },
          429,
          { 'Retry-After': String(rate.retryAfterSec) }
        );
      }
      let body;
      try {
        body = await readJsonBodySafe(request);
      } catch (err) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: err.message }, 400);
      }
      const srt = typeof body.srt === 'string' ? body.srt : '';
      if (srt.length > 2000) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Demo SRT is limited to 2,000 characters.' }, 400);
      }
      try {
        const result = auditCaptionPacing({
          platform: body.platform || 'youtube_shorts',
          language: body.language || 'auto',
          srt: srt || null,
          lrc: typeof body.lrc === 'string' && body.lrc.length <= 2000 ? body.lrc : null,
          segments: Array.isArray(body.segments) && body.segments.length <= 20 ? body.segments : null
        });
        return jsonResponse({ success: true, demo: true, ...result });
      } catch (err) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: err.message }, 400);
      }
    }

    // MCP HTTP guards
    if (pathname === '/mcp' && method === 'DELETE') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (pathname === '/mcp' && method === 'GET') {
      return jsonResponse(
        { error: 'METHOD_NOT_ALLOWED', message: 'Use POST /mcp for MCP JSON-RPC 2.0 requests.', endpoint: '/mcp' },
        405,
        { Allow: 'POST, OPTIONS, DELETE' }
      );
    }

    // MCP JSON-RPC 2.0 endpoint
    if (pathname === '/mcp' && method === 'POST') {
      let body;
      try {
        body = await readJsonBodySafe(request);
      } catch (err) {
        return jsonResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${err.message}` } }, 400);
      }

      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return jsonResponse({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request object.' } }, 400);
      }

      const { id, method: rpcMethod, params } = body;

      // Notifications -> 204 No Content
      if (typeof rpcMethod === 'string' && rpcMethod.startsWith('notifications/')) {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }

      // Initialize (version negotiation)
      if (rpcMethod === 'initialize') {
        const clientVer = params && typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(clientVer) ? clientVer : '2024-11-05';
        return jsonResponse({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            serverInfo: {
              name: env.SERVICE_NAME || 'short-qa-oracle-mcp',
              version: env.SERVICE_VERSION || '1.0.0'
            },
            capabilities: { tools: {} }
          }
        });
      }

      if (rpcMethod === 'ping') {
        return jsonResponse({ jsonrpc: '2.0', id, result: {} });
      }
      if (rpcMethod === 'resources/list') {
        return jsonResponse({ jsonrpc: '2.0', id, result: { resources: [] } });
      }
      if (rpcMethod === 'resources/templates/list') {
        return jsonResponse({ jsonrpc: '2.0', id, result: { resourceTemplates: [] } });
      }
      if (rpcMethod === 'prompts/list') {
        return jsonResponse({ jsonrpc: '2.0', id, result: { prompts: [] } });
      }
      if (rpcMethod === 'tools/list') {
        return jsonResponse({ jsonrpc: '2.0', id, result: { tools: ALL_TOOLS } });
      }

      if (rpcMethod === 'tools/call') {
        const toolName = params && typeof params.name === 'string' ? params.name : '';
        const args = (params && params.arguments && typeof params.arguments === 'object') ? params.arguments : {};

        if (!ALL_TOOLS.some(t => t.name === toolName)) {
          return jsonResponse({ jsonrpc: '2.0', id, error: { code: -32601, message: `Tool not found: ${toolName}` } });
        }

        const apiKey = getApiKeyFromHeaders(request.headers, args);
        const validKeys = parseConfiguredApiKeys(env);
        const hasValidApiKey = Boolean(apiKey && validKeys.has(apiKey));

        // Rate limit unauthenticated requests
        if (!hasValidApiKey) {
          const rate = mcpRateLimit(getClientIp(request));
          if (!rate.allowed) {
            return jsonResponse(
              { jsonrpc: '2.0', id, error: { code: -32029, message: 'Rate limit exceeded (30 req/min). Provide API key or pay via x402.' } },
              429,
              { 'Retry-After': String(rate.retryAfterSec) }
            );
          }
        }

        const price = TOOL_PRICES[toolName] || null;
        const freeBeta = isFreeBeta(env);
        const x402Cfg = getX402Config(env);
        const resourceUrl = `${baseUrl}/mcp`;

        // Determine payment method
        let paymentMethod = 'free';
        let x402State = null;

        if (price) {
          if (freeBeta) {
            paymentMethod = 'free_beta';
          } else if (hasValidApiKey) {
            paymentMethod = 'api_key';
          } else if (x402Cfg.enabled) {
            const send402 = (msg, code = 'PAYMENT_REQUIRED') => {
              const envelope = buildPaymentRequiredEnvelope({ toolName, resourceUrl, config: x402Cfg, errorMessage: msg });
              return jsonResponse(
                {
                  jsonrpc: '2.0',
                  id,
                  error: { code: -32002, message: envelope.error, data: { code, x402: envelope } }
                },
                402,
                { 'PAYMENT-REQUIRED': encodeBase64Json(envelope) }
              );
            };

            const sigHdr = extractPaymentSignature(request.headers);
            if (!sigHdr) return send402();

            const decoded = decodeBase64Json(sigHdr.raw);
            if (!decoded.ok) return send402(`Invalid x402 payment header: ${decoded.message}`, decoded.error);

            const sigHash = await sha256Hex(decoded.raw);
            if (replayGuard.has(sigHash)) {
              return send402('Payment signature has already been settled (replay rejected).', 'PAYMENT_REPLAY_DETECTED');
            }

            const paymentRequirements = buildPaymentRequirements({ toolName, resourceUrl, config: x402Cfg });
            const verifyRes = await verifyWithFacilitator({
              config: x402Cfg,
              paymentPayload: decoded.payload,
              paymentRequirements,
              fetchFn
            });
            if (!verifyRes.isValid) {
              return send402(`Payment verification failed: ${verifyRes.invalidReason}`, 'PAYMENT_VERIFICATION_FAILED');
            }

            paymentMethod = 'x402';
            x402State = {
              payload: decoded.payload,
              requirements: paymentRequirements,
              sigHash,
              payer: verifyRes.payer || null
            };
          } else {
            return jsonResponse({
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [{
                  type: 'text',
                  text: JSON.stringify({
                    error: 'PAYMENT_NOT_CONFIGURED',
                    message: 'Paid tool requires a valid API key, X402_PAY_TO_ADDRESS configuration, or FREE_BETA=true.'
                  }, null, 2)
                }]
              }
            });
          }
        }

        // Execute tool
        let toolOut;
        try {
          toolOut = await executeTool(toolName, args, fetchFn);
        } catch (err) {
          // Do NOT settle x402 on tool error (zero false charges!)
          return jsonResponse({
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify({ error: 'TOOL_ERROR', message: err.message }, null, 2) }]
            }
          });
        }

        if (toolOut.isError) {
          return jsonResponse({
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: toolOut.content }
          });
        }

        // Settle x402 ONLY after successful execution
        const extraHeaders = {};
        const payload = { ...toolOut.data, payment_method: paymentMethod };

        if (x402State) {
          const settleRes = await settleWithFacilitator({
            config: x402Cfg,
            paymentPayload: x402State.payload,
            paymentRequirements: x402State.requirements,
            fetchFn
          });
          if (!settleRes.success) {
            const envelope = buildPaymentRequiredEnvelope({
              toolName,
              resourceUrl,
              config: x402Cfg,
              errorMessage: `Payment settlement failed: ${settleRes.errorReason}`
            });
            return jsonResponse(
              {
                jsonrpc: '2.0',
                id,
                error: { code: -32002, message: envelope.error, data: { code: 'PAYMENT_SETTLEMENT_FAILED', x402: envelope } }
              },
              402,
              { 'PAYMENT-REQUIRED': encodeBase64Json(envelope) }
            );
          }

          replayGuard.add(x402State.sigHash);
          const receipt = {
            success: true,
            transaction: settleRes.transaction,
            network: settleRes.network,
            payer: settleRes.payer || x402State.payer || null
          };
          extraHeaders['PAYMENT-RESPONSE'] = encodeBase64Json(receipt);
          payload.x402_tx_hash = receipt.transaction;
          payload.x402_network = receipt.network;
          payload.x402_payer = receipt.payer;
        } else if (paymentMethod === 'free_beta') {
          payload.free_beta = true;
          payload.cost_usdc = '0.00';
        }

        return jsonResponse(
          {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }]
            }
          },
          200,
          extraHeaders
        );
      }

      // Unknown method
      return jsonResponse({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${rpcMethod}` } });
    }

    return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Endpoint ${method} ${pathname} not found` }, 404);
  };
}

const defaultHandler = createWorkerHandler();

export default {
  async fetch(request, env) {
    return defaultHandler(request, env);
  }
};
