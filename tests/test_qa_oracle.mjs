/**
 * tests/test_qa_oracle.mjs
 * Comprehensive real-world QA test suite for Short QA Oracle MCP
 * Zero external dependencies (Node built-in assert + zlib for real PNG synthesis).
 */

import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { createWorkerHandler } from '../src/worker.js';
import { encodeBase64Json } from '../src/x402.js';
import { isSafePublicUrl } from '../src/visual_qa.js';

console.log('=================================================================');
console.log('  Short QA Oracle MCP (Phase 1) 包括的QAテスト');
console.log('=================================================================\n');

let passed = 0;
let total = 0;

async function runTest(name, fn) {
  total++;
  try {
    await fn();
    console.log(`[PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`[FAIL] ${name}`);
    console.error(`       Error: ${err.message}`);
    if (err.stack) console.error(err.stack);
    process.exitCode = 1;
  }
}

// CRC32 helper for synthesizing real valid PNG files
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function buildPngBase64(width, height, pixelFn, filterType = 0) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc(height * (1 + stride));
  const prevRow = Buffer.alloc(stride);

  for (let y = 0; y < height; y++) {
    const rowOff = y * (1 + stride);
    raw[rowOff] = filterType;
    const currRow = Buffer.alloc(stride);
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixelFn(x, y);
      currRow[x * 4] = r;
      currRow[x * 4 + 1] = g;
      currRow[x * 4 + 2] = b;
      currRow[x * 4 + 3] = a;
    }
    for (let i = 0; i < stride; i++) {
      if (filterType === 1) {
        const left = i >= 4 ? currRow[i - 4] : 0;
        raw[rowOff + 1 + i] = (currRow[i] - left) & 0xFF;
      } else if (filterType === 2) {
        raw[rowOff + 1 + i] = (currRow[i] - prevRow[i]) & 0xFF;
      } else {
        raw[rowOff + 1 + i] = currRow[i];
      }
    }
    currRow.copy(prevRow);
  }

  const idat = zlib.deflateSync(raw);
  const full = Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
  return full.toString('base64');
}

function buildMinimalJpegBase64(width, height) {
  // Minimal valid JPEG SOI + SOF0 + EOI for dimension parser verification
  const buf = Buffer.from([
    0xFF, 0xD8,
    0xFF, 0xC0, 0x00, 0x0B, 0x08,
    (height >> 8) & 0xFF, height & 0xFF,
    (width >> 8) & 0xFF, width & 0xFF,
    0x01, 0x01, 0x11, 0x00,
    0xFF, 0xD9
  ]);
  return buf.toString('base64');
}

function makeFakeFacilitator({ verifyValid = true, settleSuccess = true, txHash = '0xqa_settled_tx_01', payer = '0x2222222222222222222222222222222222222222' } = {}) {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    const parsedBody = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method: init.method, body: parsedBody });
    if (url.endsWith('/verify')) {
      return new Response(JSON.stringify(verifyValid ? { isValid: true, payer } : { isValid: false, invalidReason: 'bad_sig' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    if (url.endsWith('/settle')) {
      return new Response(JSON.stringify(settleSuccess
        ? { success: true, transaction: txHash, network: parsedBody.paymentRequirements.network, payer }
        : { success: false, errorReason: 'onchain_revert' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response('not found', { status: 404 });
  };
  return { fetchFn, calls };
}

const VALID_WALLET = '0x8E1d0cb493D99042fC7ED17807B98732C595C907';
const BASE_URL = 'https://short-qa-oracle.example.workers.dev';

function makeEnv(overrides = {}) {
  return {
    SERVICE_NAME: 'short-qa-oracle-mcp',
    SERVICE_VERSION: '1.0.0',
    FREE_BETA: 'false',
    X402_NETWORK: 'eip155:8453',
    X402_FACILITATOR_URL: 'https://facilitator.payai.network',
    X402_PAY_TO_ADDRESS: VALID_WALLET,
    API_KEYS: 'sk_test_alpha_123,sk_test_beta_456',
    ...overrides
  };
}

function makeSignedSig(nonce) {
  return encodeBase64Json({
    x402Version: 2,
    scheme: 'exact',
    network: 'eip155:8453',
    payload: { signature: `0xsig_${nonce}`, authorization: { nonce } }
  });
}

function postMcpReq(body, extraHeaders = {}) {
  return new Request(`${BASE_URL}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.50', ...extraHeaders },
    body: JSON.stringify(body)
  });
}

// ---------------------------------------------------------------
// 1. Metadata, Discovery & Mobile Landing Page
// ---------------------------------------------------------------
await runTest('01. GET /health, /llms.txt, /.well-known/mcp.json, /.well-known/agent.json が秘密非露出で200 OKを返すこと', async () => {
  const handler = createWorkerHandler();
  const env = makeEnv({ X402_FACILITATOR_API_KEY: 'top_secret_xyz' });

  const hRes = await handler(new Request(`${BASE_URL}/health`), env);
  assert.equal(hRes.status, 200);
  const hRaw = await hRes.text();
  const hJson = JSON.parse(hRaw);
  assert.equal(hJson.status, 'ok');
  assert.equal(hJson.runtime, 'cloudflare-workers');
  assert.equal(hJson.toolsCount, 3);
  assert.equal(hJson.x402.enabled, true);
  assert.equal(hJson.x402.network, 'eip155:8453');
  assert.equal(hJson.x402.facilitator, 'https://facilitator.payai.network');
  assert.ok(!hRaw.includes('top_secret_xyz'));
  assert.ok(!hRaw.includes('sk_test_alpha_123'));

  const llmsRes = await handler(new Request(`${BASE_URL}/llms.txt`), env);
  assert.equal(llmsRes.status, 200);
  assert.ok(llmsRes.headers.get('content-type').includes('text/plain'));
  const llms = await llmsRes.text();
  assert.ok(llms.includes(`${BASE_URL}/mcp`));
  assert.ok(llms.includes('check_frame_visual_qa'));
  assert.ok(llms.includes('check_caption_pacing_qa'));

  const mcpRes = await handler(new Request(`${BASE_URL}/.well-known/mcp.json`), env);
  assert.equal(mcpRes.status, 200);
  const mcpJson = await mcpRes.json();
  assert.equal(mcpJson.remotes[0].url, `${BASE_URL}/mcp`);

  const a2aRes = await handler(new Request(`${BASE_URL}/.well-known/agent.json`), env);
  assert.equal(a2aRes.status, 200);
  const a2aJson = await a2aRes.json();
  assert.equal(a2aJson.name, 'Short QA Oracle');
  assert.equal(a2aJson.skills.length, 3);
  assert.equal(a2aJson.extensions.x402.enabled, true);
});

await runTest('02. GET / ランディングページがスマホ対応 (viewport / 44pxボタン) で配信されること', async () => {
  const handler = createWorkerHandler();
  const res = await handler(new Request(`${BASE_URL}/`), makeEnv());
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes('name="viewport"'));
  assert.ok(html.includes('min-height: 44px'));
  assert.ok(html.includes('/api/demo/caption-qa'));
});

// ---------------------------------------------------------------
// 2. MCP Protocol Lifecycle & CORS
// ---------------------------------------------------------------
await runTest('03. MCP標準ライフサイクル (initialize/ping/notifications/resources/prompts/405/204/CORS) がエラー0で通ること', async () => {
  const handler = createWorkerHandler();
  const env = makeEnv();

  const opt = await handler(new Request(`${BASE_URL}/mcp`, { method: 'OPTIONS' }), env);
  assert.equal(opt.status, 204);
  assert.ok(opt.headers.get('access-control-allow-headers').includes('PAYMENT-SIGNATURE'));
  assert.ok(opt.headers.get('access-control-expose-headers').includes('PAYMENT-REQUIRED'));

  const getMcp = await handler(new Request(`${BASE_URL}/mcp`, { method: 'GET' }), env);
  assert.equal(getMcp.status, 405);

  const delMcp = await handler(new Request(`${BASE_URL}/mcp`, { method: 'DELETE' }), env);
  assert.equal(delMcp.status, 204);

  const init = await (await handler(postMcpReq({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }), env)).json();
  assert.equal(init.result.protocolVersion, '2025-03-26');

  const ping = await (await handler(postMcpReq({ jsonrpc: '2.0', id: 2, method: 'ping' }), env)).json();
  assert.deepEqual(ping.result, {});

  const notif = await handler(postMcpReq({ jsonrpc: '2.0', method: 'notifications/initialized' }), env);
  assert.equal(notif.status, 204);

  const rList = await (await handler(postMcpReq({ jsonrpc: '2.0', id: 3, method: 'resources/list' }), env)).json();
  assert.deepEqual(rList.result, { resources: [] });

  const pList = await (await handler(postMcpReq({ jsonrpc: '2.0', id: 4, method: 'prompts/list' }), env)).json();
  assert.deepEqual(pList.result, { prompts: [] });

  const tList = await (await handler(postMcpReq({ jsonrpc: '2.0', id: 5, method: 'tools/list' }), env)).json();
  assert.equal(tList.result.tools.length, 3);

  const unk = await (await handler(postMcpReq({ jsonrpc: '2.0', id: 6, method: 'foo/bar' }), env)).json();
  assert.equal(unk.error.code, -32601);
});

// ---------------------------------------------------------------
// 3. Free Tool: get_platform_safe_zones
// ---------------------------------------------------------------
await runTest('04. get_platform_safe_zones がキー無し・0円で全4プラットフォームとピクセル座標を返すこと', async () => {
  const handler = createWorkerHandler();
  const res = await handler(postMcpReq({
    jsonrpc: '2.0', id: 10, method: 'tools/call',
    params: { name: 'get_platform_safe_zones', arguments: {} }
  }), makeEnv());
  assert.equal(res.status, 200);
  const rpc = await res.json();
  const data = JSON.parse(rpc.result.content[0].text);
  assert.equal(data.success, true);
  assert.equal(data.cost_usdc, '0.00');
  assert.equal(data.total_platforms, 4);
  const ids = data.platforms.map(p => p.id);
  assert.ok(ids.includes('youtube_shorts'));
  assert.ok(ids.includes('tiktok'));
  assert.ok(ids.includes('instagram_reels'));
  assert.ok(ids.includes('youtube_thumbnail'));
  const yt = data.platforms.find(p => p.id === 'youtube_shorts');
  assert.equal(yt.safeRectPx.width, Math.round(0.79 * 1080));
  assert.equal(yt.audioStandards.targetLufs, -14.0);
});

// ---------------------------------------------------------------
// 4. Visual QA Engine (Real PNG Decoding, Clutter, Blackout, Collisions, SSRF)
// ---------------------------------------------------------------
await runTest('05. check_frame_visual_qa: 綺麗なPNG (セーフゾーン内に高コントラスト文字帯、UI禁止領域は単色) が PASS すること', async () => {
  const handler = createWorkerHandler();
  // 180x320 (exact 9:16), clean dark bg outside safe zone, bright contrasting stripe inside safeRect
  // Use width=720? To avoid low-res warn, test at 720x1280 or accept low-res warn?
  // Let's synthesize a crisp 720x1280 PNG with filterType=1 (Sub filter verification too!)
  const w = 720, h = 1280;
  const b64 = buildPngBase64(w, h, (x, y) => {
    const inSafe = x >= 80 && x <= 540 && y >= 220 && y <= 880;
    if (inSafe && (Math.floor(x / 18) % 2 === 0) && (Math.floor(y / 32) % 2 === 0)) {
      return [240, 248, 255, 255];
    }
    return [24, 30, 48, 255];
  }, 1);

  const res = await handler(postMcpReq({
    jsonrpc: '2.0', id: 20, method: 'tools/call',
    params: {
      name: 'check_frame_visual_qa',
      arguments: { platform: 'youtube_shorts', imageBase64: `data:image/png;base64,${b64}` }
    }
  }, { 'x-api-key': 'sk_test_alpha_123' }), makeEnv());
  assert.equal(res.status, 200);
  const data = JSON.parse((await res.json()).result.content[0].text);
  assert.equal(data.success, true);
  assert.equal(data.pixelsDecoded, true);
  assert.equal(data.imageFormat, 'png');
  assert.deepEqual(data.dimensions, { width: 720, height: 1280 });
  assert.equal(data.status, 'pass');
  assert.ok(data.score >= 90, `Expected high score, got ${data.score}`);
  assert.equal(data.issues.length, 0);
});

await runTest('06. check_frame_visual_qa: 右端UI禁止領域に細かい模様/文字を置いたPNGで DANGER_ZONE_VISUAL_CLUTTER を検知すること', async () => {
  const handler = createWorkerHandler();
  const w = 720, h = 1280;
  // High-contrast checkerboard inside right_action_bar (x >= 0.84*w, y >= 0.42*h)
  const b64 = buildPngBase64(w, h, (x, y) => {
    const inRightDanger = x >= w * 0.85 && y >= h * 0.45 && y <= h * 0.78;
    if (inRightDanger) {
      return ((Math.floor(x / 4) + Math.floor(y / 4)) % 2 === 0) ? [255, 255, 255, 255] : [0, 0, 0, 255];
    }
    const inSafe = x >= 80 && x <= 500 && y >= 260 && y <= 600;
    if (inSafe && (Math.floor(y / 30) % 2 === 0)) return [200, 220, 255, 255];
    return [25, 32, 50, 255];
  }, 2); // Also exercises PNG Up filter!

  const res = await handler(postMcpReq({
    jsonrpc: '2.0', id: 21, method: 'tools/call',
    params: {
      name: 'check_frame_visual_qa',
      arguments: { platform: 'youtube_shorts', imageBase64: b64 }
    }
  }, { 'x-api-key': 'sk_test_alpha_123' }), makeEnv());
  const data = JSON.parse((await res.json()).result.content[0].text);
  assert.equal(data.status, 'fail');
  assert.ok(data.issues.some(i => i.code === 'DANGER_ZONE_VISUAL_CLUTTER' && i.zoneId === 'right_action_bar'));
  assert.ok(data.fixes.some(f => f.action === 'clear_danger_zone' && f.zoneId === 'right_action_bar'));
});

await runTest('07. check_frame_visual_qa: 真っ黒フレームと縦横比ミスマッチ(横長画像を縦型Shortsへ)を確実にFAIL判定すること', async () => {
  const handler = createWorkerHandler();
  // Landscape 1280x720 solid black PNG sent to youtube_shorts (9:16)
  const b64 = buildPngBase64(320, 180, () => [0, 0, 0, 255], 0);
  const res = await handler(postMcpReq({
    jsonrpc: '2.0', id: 22, method: 'tools/call',
    params: {
      name: 'check_frame_visual_qa',
      arguments: { platform: 'youtube_shorts', imageBase64: b64 }
    }
  }, { 'x-api-key': 'sk_test_alpha_123' }), makeEnv());
  const data = JSON.parse((await res.json()).result.content[0].text);
  assert.equal(data.status, 'fail');
  assert.ok(data.issues.some(i => i.code === 'ASPECT_RATIO_MISMATCH'));
  assert.ok(data.issues.some(i => i.code === 'PITCH_BLACK_FRAME'));
});

await runTest('08. check_frame_visual_qa: JPEGヘッダ寸法解析(1280x720 サムネ)が正しく動くこと', async () => {
  const handler = createWorkerHandler();
  const jpg = buildMinimalJpegBase64(1280, 720);
  const res = await handler(postMcpReq({
    jsonrpc: '2.0', id: 23, method: 'tools/call',
    params: {
      name: 'check_frame_visual_qa',
      arguments: { platform: 'youtube_thumbnail', imageBase64: jpg }
    }
  }, { 'x-api-key': 'sk_test_alpha_123' }), makeEnv());
  const data = JSON.parse((await res.json()).result.content[0].text);
  assert.equal(data.imageFormat, 'jpeg');
  assert.deepEqual(data.dimensions, { width: 1280, height: 720 });
  assert.equal(data.status, 'pass');
});

await runTest('09. check_frame_visual_qa: elements[] UI衝突検出と safeRect 内への自動リポジション提案(px)が正確なこと', async () => {
  const handler = createWorkerHandler();
  const res = await handler(postMcpReq({
    jsonrpc: '2.0', id: 24, method: 'tools/call',
    params: {
      name: 'check_frame_visual_qa',
      arguments: {
        platform: 'youtube_shorts',
        elements: [
          { id: 'title_ok', label: 'Good Title', x: 100, y: 300, width: 600, height: 120, unit: 'px' },
          { id: 'cta_bad', label: 'Right Edge CTA', x: 880, y: 1200, width: 180, height: 150, unit: 'px' }
        ]
      }
    }
  }, { 'x-api-key': 'sk_test_alpha_123' }), makeEnv());
  const data = JSON.parse((await res.json()).result.content[0].text);
  assert.equal(data.status, 'fail');
  const okEl = data.elementResults.find(e => e.id === 'title_ok');
  const badEl = data.elementResults.find(e => e.id === 'cta_bad');
  assert.equal(okEl.status, 'pass');
  assert.equal(badEl.status, 'fail');
  assert.ok(badEl.collisions.some(c => c.zoneId === 'right_action_bar'));
  // Suggested box must sit strictly inside safeRect (x+width <= 0.84)
  assert.ok(badEl.suggestedBox.x + badEl.suggestedBox.width <= 0.8401);
  assert.ok(badEl.suggestedBoxPx.x + badEl.suggestedBoxPx.width <= 908);
});

await runTest('10. SSRF防御: private/loopback/metadata URL を物理拒否し、公開URLのみ許可すること', async () => {
  assert.equal(isSafePublicUrl('http://127.0.0.1/a.png').safe, false);
  assert.equal(isSafePublicUrl('http://localhost:3000/a.png').safe, false);
  assert.equal(isSafePublicUrl('http://169.254.169.254/latest/meta-data').safe, false);
  assert.equal(isSafePublicUrl('http://10.0.0.5/x.png').safe, false);
  assert.equal(isSafePublicUrl('http://192.168.1.1/x.png').safe, false);
  assert.equal(isSafePublicUrl('http://172.16.0.1/x.png').safe, false);
  assert.equal(isSafePublicUrl('file:///etc/passwd').safe, false);
  assert.equal(isSafePublicUrl('https://cdn.example.com/frame.png').safe, true);

  const handler = createWorkerHandler();
  const res = await handler(postMcpReq({
    jsonrpc: '2.0', id: 25, method: 'tools/call',
    params: {
      name: 'check_frame_visual_qa',
      arguments: { platform: 'youtube_shorts', imageUrl: 'http://169.254.169.254/latest/meta-data' }
    }
  }, { 'x-api-key': 'sk_test_alpha_123' }), makeEnv());
  const rpc = await res.json();
  assert.equal(rpc.result.isError, true);
  assert.ok(rpc.result.content[0].text.includes('Unsafe imageUrl rejected'));
});

// ---------------------------------------------------------------
// 5. Caption & Script Pacing QA (JP SRT / Broken SRT / EN LRC)
// ---------------------------------------------------------------
await runTest('11. check_caption_pacing_qa: テンポ良好な日本語SRTが PASS (score>=88) すること', async () => {
  const handler = createWorkerHandler();
  const srt = [
    '1',
    '00:00:00,200 --> 00:00:02,000',
    'この動画、右端が隠れてない？',
    '',
    '2',
    '00:00:02,100 --> 00:00:04,200',
    'UI被りを自動で検収できるよ'
  ].join('\n');

  const res = await handler(postMcpReq({
    jsonrpc: '2.0', id: 30, method: 'tools/call',
    params: { name: 'check_caption_pacing_qa', arguments: { platform: 'youtube_shorts', srt, totalDurationSec: 5.0 } }
  }, { 'x-api-key': 'sk_test_alpha_123' }), makeEnv());
  const data = JSON.parse((await res.json()).result.content[0].text);
  assert.equal(data.detectedLanguage, 'ja');
  assert.equal(data.inputFormat, 'srt');
  assert.equal(data.status, 'pass');
  assert.ok(data.score >= 88);
});

await runTest('12. check_caption_pacing_qa: 冒頭遅延・超高速・長すぎ行・重なり・無言ギャップ・尺超過をすべて検知すること', async () => {
  const handler = createWorkerHandler();
  const badSrt = [
    '1',
    '00:00:03,200 --> 00:00:03,800',
    'これは圧倒的に早すぎて絶対に読めないほど長すぎるテロップ文字列テストです',
    '',
    '2',
    '00:00:03,500 --> 00:00:05,000',
    '前の行と重なってる',
    '',
    '3',
    '00:00:09,000 --> 00:00:12,000',
    '尺を超えている行'
  ].join('\n');

  const res = await handler(postMcpReq({
    jsonrpc: '2.0', id: 31, method: 'tools/call',
    params: { name: 'check_caption_pacing_qa', arguments: { platform: 'tiktok', srt: badSrt, totalDurationSec: 10.0 } }
  }, { 'x-api-key': 'sk_test_alpha_123' }), makeEnv());
  const data = JSON.parse((await res.json()).result.content[0].text);
  assert.equal(data.status, 'fail');
  const codes = new Set(data.issues.map(i => i.code));
  assert.ok(codes.has('LATE_OPENING_HOOK'));
  assert.ok(codes.has('CPS_TOO_FAST'));
  assert.ok(codes.has('LINE_OVERFLOW'));
  assert.ok(codes.has('TIMESTAMP_OVERLAP'));
  assert.ok(codes.has('DEAD_AIR_GAP'));
  assert.ok(codes.has('CAPTION_EXCEEDS_VIDEO_END'));
});

await runTest('13. check_caption_pacing_qa: 英語LRCと無料デモAPI (POST /api/demo/caption-qa) が正常動作すること', async () => {
  const handler = createWorkerHandler();
  const lrc = '[00:00.20]Stop scrolling now\n[00:02.00]Check your safe zones fast\n[00:04.20]Fix captions automatically';
  const res = await handler(postMcpReq({
    jsonrpc: '2.0', id: 32, method: 'tools/call',
    params: { name: 'check_caption_pacing_qa', arguments: { platform: 'instagram_reels', lrc } }
  }, { 'x-api-key': 'sk_test_alpha_123' }), makeEnv());
  const data = JSON.parse((await res.json()).result.content[0].text);
  assert.equal(data.detectedLanguage, 'en');
  assert.equal(data.inputFormat, 'lrc');
  assert.equal(data.status, 'pass');

  const demoRes = await handler(new Request(`${BASE_URL}/api/demo/caption-qa`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.99' },
    body: JSON.stringify({ platform: 'youtube_shorts', srt: '1\n00:00:00,200 --> 00:00:02,000\nテスト字幕だよ' })
  }), makeEnv());
  assert.equal(demoRes.status, 200);
  const demoData = await demoRes.json();
  assert.equal(demoData.demo, true);
  assert.equal(demoData.status, 'pass');
});

// ---------------------------------------------------------------
// 6. x402 v2 Hybrid Payment Lifecycle
// ---------------------------------------------------------------
await runTest('14. x402 v2: 署名無し有料呼出で HTTP 402 + PAYMENT-REQUIRED (Base Mainnet / PayAI / 正しいUSDC金額) が返ること', async () => {
  const fac = makeFakeFacilitator();
  const handler = createWorkerHandler({ fetchFn: fac.fetchFn });

  const res = await handler(postMcpReq({
    jsonrpc: '2.0', id: 40, method: 'tools/call',
    params: { name: 'check_caption_pacing_qa', arguments: { srt: '1\n00:00:00,200 --> 00:00:02,000\nテスト' } }
  }), makeEnv());
  assert.equal(res.status, 402);
  assert.equal(fac.calls.length, 0);

  const prB64 = res.headers.get('payment-required');
  assert.ok(prB64);
  const envelope = JSON.parse(Buffer.from(prB64, 'base64').toString('utf8'));
  assert.equal(envelope.x402Version, 2);
  assert.equal(envelope.accepts[0].network, 'eip155:8453');
  assert.equal(envelope.accepts[0].amount, '30000'); // $0.03 USDC
  assert.equal(envelope.accepts[0].payTo, VALID_WALLET);
});

await runTest('15. x402 v2: PAYMENT-SIGNATURE で /verify -> 実行 -> /settle -> PAYMENT-RESPONSE が返り、2回目リプレイが402遮断されること', async () => {
  const fac = makeFakeFacilitator({ txHash: '0xreal_base_tx_999' });
  const handler = createWorkerHandler({ fetchFn: fac.fetchFn });
  const sig = makeSignedSig('oracle_nonce_1');

  const res1 = await handler(postMcpReq({
    jsonrpc: '2.0', id: 41, method: 'tools/call',
    params: { name: 'check_caption_pacing_qa', arguments: { srt: '1\n00:00:00,200 --> 00:00:02,000\nテスト字幕' } }
  }, { 'PAYMENT-SIGNATURE': sig }), makeEnv());
  assert.equal(res1.status, 200);
  assert.equal(fac.calls.length, 2);
  assert.equal(fac.calls[0].url, 'https://facilitator.payai.network/verify');
  assert.equal(fac.calls[1].url, 'https://facilitator.payai.network/settle');

  const receipt = JSON.parse(Buffer.from(res1.headers.get('payment-response'), 'base64').toString('utf8'));
  assert.equal(receipt.success, true);
  assert.equal(receipt.transaction, '0xreal_base_tx_999');

  const data = JSON.parse((await res1.json()).result.content[0].text);
  assert.equal(data.payment_method, 'x402');
  assert.equal(data.x402_tx_hash, '0xreal_base_tx_999');

  // Replay attempt
  const res2 = await handler(postMcpReq({
    jsonrpc: '2.0', id: 42, method: 'tools/call',
    params: { name: 'check_caption_pacing_qa', arguments: { srt: '1\n00:00:00,200 --> 00:00:02,000\nテスト字幕' } }
  }, { 'PAYMENT-SIGNATURE': sig }), makeEnv());
  assert.equal(res2.status, 402);
  const errBody = await res2.json();
  assert.equal(errBody.error.data.code, 'PAYMENT_REPLAY_DETECTED');
  assert.equal(fac.calls.length, 2); // Blocked before hitting facilitator!
});

await runTest('16. x402 v2: ツール入力エラー時は /settle を呼ばず誤課金しないこと', async () => {
  const fac = makeFakeFacilitator();
  const handler = createWorkerHandler({ fetchFn: fac.fetchFn });

  const res = await handler(postMcpReq({
    jsonrpc: '2.0', id: 43, method: 'tools/call',
    params: { name: 'check_caption_pacing_qa', arguments: {} }
  }, { 'PAYMENT-SIGNATURE': makeSignedSig('oracle_err_no_settle') }), makeEnv());
  assert.equal(res.status, 200);
  const rpc = await res.json();
  assert.equal(rpc.result.isError, true);
  assert.equal(fac.calls.length, 1);
  assert.ok(fac.calls[0].url.endsWith('/verify'));
});

await runTest('17. FREE_BETA=true のときは x402 も API キーも不要で全ツールが 0 USDC で動くこと', async () => {
  const fac = makeFakeFacilitator();
  const handler = createWorkerHandler({ fetchFn: fac.fetchFn });

  const res = await handler(postMcpReq({
    jsonrpc: '2.0', id: 44, method: 'tools/call',
    params: { name: 'check_caption_pacing_qa', arguments: { srt: '1\n00:00:00,200 --> 00:00:02,000\n無料ベータ確認' } }
  }), makeEnv({ FREE_BETA: 'true', API_KEYS: '' }));
  assert.equal(res.status, 200);
  const data = JSON.parse((await res.json()).result.content[0].text);
  assert.equal(data.free_beta, true);
  assert.equal(data.cost_usdc, '0.00');
  assert.equal(fac.calls.length, 0);
});

await runTest('18. x402 /settle 失敗時は有料結果を返さず HTTP 402 で安全遮断すること', async () => {
  const fac = makeFakeFacilitator({ settleSuccess: false });
  const handler = createWorkerHandler({ fetchFn: fac.fetchFn });

  const res = await handler(postMcpReq({
    jsonrpc: '2.0', id: 45, method: 'tools/call',
    params: { name: 'check_caption_pacing_qa', arguments: { srt: '1\n00:00:00,200 --> 00:00:02,000\nテスト' } }
  }, { 'PAYMENT-SIGNATURE': makeSignedSig('oracle_settle_fail') }), makeEnv());
  assert.equal(res.status, 402);
  assert.equal(fac.calls.length, 2);
  assert.equal(res.headers.get('payment-response'), null);
  const body = await res.json();
  assert.equal(body.error.data.code, 'PAYMENT_SETTLEMENT_FAILED');
});

console.log('\n=================================================================');
console.log(`  結果: ${passed} / ${total} PASS`);
console.log('=================================================================');
if (passed !== total) process.exitCode = 1;
