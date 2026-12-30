# Short QA Oracle MCP

Automated pre-publish QA oracle for **YouTube Shorts**, **TikTok**, **Instagram Reels**, and **YouTube Thumbnails** — built as a zero-dependency **Cloudflare Workers** ES Module with **MCP Streamable HTTP**, **Google A2A Agent Card**, and **x402 v2 (Base Mainnet USDC via PayAI)** + API-key hybrid billing.

## Live Production Endpoints

- **MCP Endpoint (Streamable HTTP)**: `https://short-qa-oracle-mcp.souon-lab.workers.dev/mcp`
- **Landing & Live Caption QA Demo**: https://short-qa-oracle-mcp.souon-lab.workers.dev/
- **Google A2A Agent Card**: https://short-qa-oracle-mcp.souon-lab.workers.dev/.well-known/agent.json
- **Official MCP Registry Metadata**: https://short-qa-oracle-mcp.souon-lab.workers.dev/.well-known/mcp.json
- **AI-Readable Service Guide**: https://short-qa-oracle-mcp.souon-lab.workers.dev/llms.txt
- **Health & x402 Status**: https://short-qa-oracle-mcp.souon-lab.workers.dev/health

## Quick Connect (MCP Clients)

```json
{
  "mcpServers": {
    "short-qa-oracle": {
      "url": "https://short-qa-oracle-mcp.souon-lab.workers.dev/mcp"
    }
  }
}
```

## Tools

- **`get_platform_safe_zones`** (FREE / 0 USDC)
  - Returns 2026 UI safe rectangles (normalized + px), danger zones, recommended resolution, audio targets (`-14.0 LUFS`, `-1.0 dBTP`), and caption CPS standards.
- **`check_frame_visual_qa`** (`$0.05 USDC` via x402 or API key)
  - Pure Web-Standard PNG decoder (`DecompressionStream('deflate')` + all 5 scanline unfilters) & JPEG dimension parser.
  - Detects aspect ratio mismatches, low resolution, pitch-black/washed-out frames, low safe-area contrast, high edge clutter inside UI danger zones, and exact bounding-box `elements[]` collisions with clamped `suggestedBox` fix coordinates.
- **`check_caption_pacing_qa`** (`$0.03 USDC` via x402 or API key)
  - Parses SRT, LRC, or structured `segments[]` (auto-detects Japanese vs English).
  - Audits opening hook latency, reading speed (CPS), static caption duration, 9:16 mobile line overflow, dead-air gaps, timestamp overlaps, and end-cutout overflows.

## Endpoints

- `POST /mcp` — MCP JSON-RPC 2.0 Streamable HTTP (`initialize`, `ping`, `notifications/*`, `resources/list`, `prompts/list`, `tools/list`, `tools/call`)
- `GET /.well-known/agent.json` — Google A2A Agent Card
- `GET /.well-known/mcp.json` / `GET /server.json` — Official MCP Registry metadata
- `GET /llms.txt` — AI-readable service guide
- `GET /api/safe-zones` — Free safe-zone JSON lookup
- `POST /api/demo/caption-qa` — Free rate-limited browser demo
- `GET /health` — Health & x402 status (no secrets exposed)
- `GET /` — Mobile-friendly landing page & live Caption QA demo

## Environment Variables (`wrangler.toml` / Cloudflare Secrets)

- `FREE_BETA` — `"true"` for free public beta, `"false"` for paid mode
- `X402_NETWORK` — `"eip155:8453"` (Base Mainnet) or `"eip155:84532"` (Base Sepolia)
- `X402_FACILITATOR_URL` — `"https://facilitator.payai.network"` (Base Mainnet, free/no API key required)
- `X402_PAY_TO_ADDRESS` — Your `0x...` Base USDC public receive address (set as Secret!)
- `API_KEYS` — Optional comma-separated API keys for non-x402 access (set as Secret!)

## Local Test (Zero Dependencies)

```bash
node tests/test_qa_oracle.mjs
```

## Deploy to Cloudflare Workers (Free Tier)

```bash
npx wrangler login
npx wrangler secret put X402_PAY_TO_ADDRESS
npx wrangler deploy
```

## License

MIT — Copyright (c) 2026 創音知能 (Souon Chinou)
