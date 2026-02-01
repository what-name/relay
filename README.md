# Relay

**Sub-500ms latency voice AI agent** built on Cloudflare edge infrastructure.

Target latency: 400-470ms end-to-end (from user stops speaking → AI audio starts playing)

## Architecture

- **Hosting**: Cloudflare Durable Objects (global edge, stateful WebSocket)
- **STT**: Cartesia Ink (Whisper) ~150ms
- **LLM**: Groq llama-3.3-70b-versatile (server-side TTFT: 56-125ms)
- **TTS**: Cartesia Sonic 3 (server-side TTFA: ~40ms, real-world from EU: 150-310ms)
- **Frontend**: Vanilla JavaScript (Web Audio API)

## Prerequisites

1. **Cloudflare account** (free tier works)
2. **Wrangler CLI** installed: `npm install -g wrangler`
3. **API Keys**:
   - Groq: https://console.groq.com/keys
   - Cartesia: https://play.cartesia.ai/

## Setup

1. **Clone and configure**
   ```bash
   cd relay
   cp .dev.vars.example .dev.vars
   # Edit .dev.vars with your actual API keys
   ```

2. **Login to Cloudflare**
   ```bash
   wrangler login
   ```

3. **Run locally**
   ```bash
   wrangler dev
   ```
   Open http://localhost:8787 and click "Start Call"

4. **Deploy to production**
   ```bash
   # Set production secrets (one-time)
   wrangler secret put GROQ_API_KEY
   wrangler secret put CARTESIA_API_KEY

   # Deploy
   wrangler deploy
   ```

## How It Works

```
Browser (Mic) → CF Worker → Durable Object
                               ↓
                    ┌──────────┼──────────┐
                    ↓          ↓          ↓
              Cartesia STT  Groq LLM  Cartesia TTS
              (Whisper)     (Llama)   (Sonic 3)
                    ↓          ↓          ↓
                    └──────────┼──────────┘
                               ↓
Browser (Speaker) ← CF Worker ← Durable Object
```

**Latency breakdown** (target):
- Network: 40ms (20ms each way)
- STT: 150ms
- LLM TTFT: 200ms
- TTS TTFA: 40ms
- **Total: ~430ms** ✅

## Measured Latency (Production, DO in Western Europe)

Measured from deployed Durable Object (`weur`) via `wrangler tail`. All times are pipeline-internal (DO-measured), not user-perceived.

| Metric | Off-peak (7am UTC) | Peak (7pm UTC) | Notes |
|--------|-------------------|----------------|-------|
| LLM TTFT (Groq) | 73-143ms, median ~91ms | 130-264ms, median ~198ms | Includes ~40-70ms network RTT to Groq |
| TTS TTFA (Cartesia) | 149-192ms, median ~155ms | 270-340ms, median ~309ms | Cartesia's "40ms" is server-side only |
| Sentence buffering | 0-87ms, median ~20ms | same | Waiting for clause boundary before TTS |
| Backend buffering | 33-46ms, median ~36ms | same | Accumulating 150ms audio chunk |
| **Full pipeline** | **268-355ms, median ~308ms** | **450-670ms, median ~540ms** | Start → first audio sent to client |

Key findings (2026-02-01):
- **2x variance between off-peak and peak hours** on both Groq and Cartesia
- Cartesia's advertised 40ms TTFA is server-side only; real-world from EU is 155-309ms
- TLS connection reuse is working correctly; overhead is pure network RTT
- `api.cartesia.ai` routes to US by default; `api-eu.cartesia.ai` confirmed to exist and is faster from EU
- Groq dashboard shows 56-125ms server-side TTFT; DO adds ~40-70ms network RTT

## Geo-Routing

The Worker automatically pins Durable Objects near Groq/Cartesia datacenters based on user location:

- **North America** → `enam` (US East)
- **Europe/Georgia** → `weur` (Western Europe)
- **Australia** → `oc` (Oceania)
- **Asia** → `wnam` (US West)

Cartesia API endpoints are auto-selected per region (`api-eu.cartesia.ai` for EU, `api-us.cartesia.ai` for US). Discovered via Cartesia Discord — undocumented but confirmed working.

## Cost

Approximately **$0.01 per minute** of conversation:
- Cartesia STT: ~$0.003/min
- Groq LLM: ~$0.0008/min
- Cartesia TTS: ~$0.006/min
- Cloudflare DO: ~$0.0002/min

## Debugging

Check browser console and Wrangler logs for:
- `[Worker]` - Connection routing and location hints
- `[VoiceSession]` - Durable Object lifecycle
- `[STT]` - Transcript messages
- `[LLM]` - Groq streaming
- `[TTS]` - Audio chunks
- `[WS]` - WebSocket state

Common issues:
- **401 errors** → Check API keys in `.dev.vars`
- **No audio** → Verify Base64 decoding in TTS handler
- **No transcripts** → Confirm audio format (Int16, 16kHz)
- **High latency** → Check `request.cf.colo` for DO placement

## Testing

1. **Local**: `wrangler dev` → http://localhost:8787
2. **Latency measurement**: Add timestamps to track each component
3. **Multi-region**: Test from US, EU, Georgia (use VPN)
4. **Edge cases**: Rapid interrupts, long silences, network drops

## Project Structure

```
relay/
├── src/
│   ├── worker.js          # Entry point (geo-routing)
│   ├── voice-session.js   # Durable Object (WebSocket hub + LLM/TTS logic)
│   └── logger.js          # Structured logging
├── frontend/
│   ├── index.html         # Canvas layout + overlays
│   ├── app.js             # Voice session + state wiring
│   ├── visualizer.js      # 3D spectrogram rendering engine
│   └── styles.css         # Dark theme + UI
├── wrangler.toml          # Cloudflare config
├── .dev.vars              # Local secrets (not committed)
├── .dev.vars.example      # Template
└── README.md
```

## Documentation

- [Implementation Plan](./implementation-plan.md) - Full technical details
- [Context](./CONTEXT.md) - Migration from speakeasy prototype
- [Pipecat Docs](https://docs.pipecat.ai/client/js/introduction)
- [Cartesia API](https://docs.cartesia.ai/)
- [Groq API](https://console.groq.com/docs)
- [Cloudflare DOs](https://developers.cloudflare.com/durable-objects/)

## License

MIT
