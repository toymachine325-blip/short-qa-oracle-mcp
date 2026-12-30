/**
 * src/x402.js
 * Web-Standard x402 v2 Hybrid Payment Engine for Cloudflare Workers & Node.js
 * - Default Base Mainnet (eip155:8453) facilitator: https://facilitator.payai.network (no API key needed)
 * - Supports Base Sepolia Testnet (eip155:84532): https://x402.org/facilitator
 * - Verify before tool execution -> Settle ONLY after successful tool output
 * - Replay protection + API key hybrid fallback + FREE_BETA switch
 */

const MAX_PAYMENT_HEADER_BYTES = 32 * 1024;
const MAX_REPLAY_ENTRIES = 5000;

export const USDC_ASSETS = {
  'eip155:8453': {
    network: 'eip155:8453',
    label: 'Base Mainnet',
    asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    defaultFacilitator: 'https://facilitator.payai.network',
    extra: { name: 'USD Coin', version: '2' }
  },
  'eip155:84532': {
    network: 'eip155:84532',
    label: 'Base Sepolia Testnet',
    asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    defaultFacilitator: 'https://x402.org/facilitator',
    extra: { name: 'USDC', version: '2' }
  }
};

export const TOOL_PRICES = {
  check_frame_visual_qa: {
    amountAtomic: '50000', // $0.05 USDC (≒ 8 JPY)
    displayUsdc: '0.05',
    priceYen: 10,
    description: 'Short Video / Thumbnail Visual Safe-Zone & Readability QA ($0.05 USDC)'
  },
  check_caption_pacing_qa: {
    amountAtomic: '30000', // $0.03 USDC (≒ 5 JPY)
    displayUsdc: '0.03',
    priceYen: 5,
    description: 'Short Video Caption & Script Pacing QA ($0.03 USDC)'
  }
};

export function isValidEvmAddress(addr) {
  return typeof addr === 'string' && /^0x[0-9a-fA-F]{40}$/.test(addr.trim());
}

export function normalizeNetwork(rawNet) {
  const s = String(rawNet || '').trim().toLowerCase();
  if (!s || s === 'base' || s === 'eip155:8453') return 'eip155:8453';
  if (s === 'base-sepolia' || s === 'eip155:84532') return 'eip155:84532';
  return s;
}

export function getX402Config(env = {}) {
  const payTo = typeof env.X402_PAY_TO_ADDRESS === 'string' ? env.X402_PAY_TO_ADDRESS.trim() : '';
  const network = normalizeNetwork(env.X402_NETWORK);
  const assetInfo = USDC_ASSETS[network] || null;
  const facilitatorUrl = String(
    env.X402_FACILITATOR_URL || (assetInfo ? assetInfo.defaultFacilitator : 'https://facilitator.payai.network')
  ).trim().replace(/\/+$/, '');
  const facilitatorApiKey = typeof env.X402_FACILITATOR_API_KEY === 'string'
    ? env.X402_FACILITATOR_API_KEY.trim()
    : '';

  const enabled = Boolean(isValidEvmAddress(payTo) && assetInfo && facilitatorUrl);
  return {
    enabled,
    payTo: enabled ? payTo : '',
    network: assetInfo ? assetInfo.network : network,
    asset: assetInfo ? assetInfo.asset : '',
    assetExtra: assetInfo ? assetInfo.extra : {},
    facilitatorUrl,
    facilitatorApiKey,
    maxTimeoutSeconds: 300
  };
}

export function encodeBase64Json(obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export function decodeBase64Json(b64Str) {
  if (typeof b64Str !== 'string' || !b64Str.trim()) {
    return { ok: false, error: 'EMPTY_PAYMENT_HEADER', message: 'Payment header is empty' };
  }
  const trimmed = b64Str.trim();
  if (trimmed.length > MAX_PAYMENT_HEADER_BYTES) {
    return { ok: false, error: 'PAYMENT_HEADER_TOO_LARGE', message: 'Payment header exceeds 32KB limit' };
  }
  if (!/^[A-Za-z0-9+/=_-]+$/.test(trimmed)) {
    return { ok: false, error: 'INVALID_BASE64', message: 'Payment header is not valid base64' };
  }
  try {
    const normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(normalized);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const text = new TextDecoder().decode(bytes);
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'INVALID_PAYMENT_PAYLOAD', message: 'Payment payload must be a JSON object' };
    }
    return { ok: true, payload: parsed, raw: trimmed };
  } catch (_) {
    return { ok: false, error: 'INVALID_PAYMENT_JSON', message: 'Failed to decode x402 payment header' };
  }
}

export async function sha256Hex(str) {
  const data = new TextEncoder().encode(str);
  const hashBuf = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(hashBuf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export function extractPaymentSignature(headers) {
  const v2 = headers.get('payment-signature');
  if (v2 && v2.trim()) return { version: 2, raw: v2.trim() };
  const v1 = headers.get('x-payment');
  if (v1 && v1.trim()) return { version: 1, raw: v1.trim() };
  return null;
}

export function buildPaymentRequirements({ toolName, resourceUrl, config }) {
  const price = TOOL_PRICES[toolName];
  if (!price || !config.enabled) return null;
  return {
    scheme: 'exact',
    network: config.network,
    amount: price.amountAtomic,
    asset: config.asset,
    payTo: config.payTo,
    maxTimeoutSeconds: config.maxTimeoutSeconds,
    extra: {
      ...config.assetExtra,
      tool: toolName,
      description: price.description
    },
    resource: resourceUrl
  };
}

export function buildPaymentRequiredEnvelope({ toolName, resourceUrl, config, errorMessage }) {
  const reqItem = buildPaymentRequirements({ toolName, resourceUrl, config });
  if (!reqItem) return null;
  const price = TOOL_PRICES[toolName];
  return {
    x402Version: 2,
    error: errorMessage || `Payment required to call ${toolName} (${price.displayUsdc} USDC via x402 on Base)`,
    resource: {
      url: resourceUrl,
      description: price.description,
      mimeType: 'application/json'
    },
    accepts: [reqItem]
  };
}

export function createReplayGuard() {
  const seen = new Set();
  return {
    has(hash) { return seen.has(hash); },
    add(hash) {
      if (seen.size >= MAX_REPLAY_ENTRIES) {
        const first = seen.values().next().value;
        if (first) seen.delete(first);
      }
      seen.add(hash);
    }
  };
}

export async function verifyWithFacilitator({ config, paymentPayload, paymentRequirements, fetchFn = fetch }) {
  const headers = { 'Content-Type': 'application/json' };
  if (config.facilitatorApiKey) headers['Authorization'] = `Bearer ${config.facilitatorApiKey}`;
  try {
    const res = await fetchFn(`${config.facilitatorUrl}/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        x402Version: paymentPayload.x402Version || 2,
        paymentPayload,
        paymentRequirements
      })
    });
    if (!res || !res.ok) {
      return { isValid: false, invalidReason: `facilitator_verify_http_${res ? res.status : 'error'}` };
    }
    const data = await res.json();
    if (data && data.isValid === true) {
      return { isValid: true, payer: data.payer || null };
    }
    return { isValid: false, invalidReason: (data && (data.invalidReason || data.error)) || 'invalid_signature' };
  } catch (err) {
    return { isValid: false, invalidReason: `facilitator_verify_error: ${err.message}` };
  }
}

export async function settleWithFacilitator({ config, paymentPayload, paymentRequirements, fetchFn = fetch }) {
  const headers = { 'Content-Type': 'application/json' };
  if (config.facilitatorApiKey) headers['Authorization'] = `Bearer ${config.facilitatorApiKey}`;
  try {
    const res = await fetchFn(`${config.facilitatorUrl}/settle`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        x402Version: paymentPayload.x402Version || 2,
        paymentPayload,
        paymentRequirements
      })
    });
    if (!res || !res.ok) {
      return { success: false, errorReason: `facilitator_settle_http_${res ? res.status : 'error'}` };
    }
    const data = await res.json();
    if (data && data.success === true) {
      return {
        success: true,
        transaction: data.transaction || data.txHash || null,
        network: data.network || paymentRequirements.network,
        payer: data.payer || null
      };
    }
    return { success: false, errorReason: (data && (data.errorReason || data.error)) || 'settlement_failed' };
  } catch (err) {
    return { success: false, errorReason: `facilitator_settle_error: ${err.message}` };
  }
}
