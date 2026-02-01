# Relay

**Low-latency voice AI** built on Cloudflare edge infrastructure.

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
- `api.cartesia.ai` routes to nearest DC by default.
- Groq dashboard shows 56-125ms server-side TTFT; DO adds ~40-70ms network RTT

## Geo-Routing

The Worker automatically pins Durable Objects near Groq/Cartesia datacenters based on user location:

- **North America** → `enam` (US East)
- **Europe/Georgia** → `weur` (Western Europe)
- **Australia** → `oc` (Oceania)
- **Asia** → `wnam` (US West)

Currently using `api.cartesia.ai` (global routing). Regional endpoints exist (`api-eu.cartesia.ai`, `api-us.cartesia.ai`) but testing showed the global endpoint performs comparably from EU and avoids hardcoding assumptions about where Cartesia routes fastest.

## Cost

### Measured (2026-02-01)

A 3-minute conversation used **2,781 Cartesia credits** (verified against dashboard). Our char-counting logs reported 3,160 — the ~12% overcount is because canceled TTS contexts stop processing before all sent chars are billed.

| Metric | Value |
|--------|-------|
| Avg chars per response | ~120 |
| Chars per 3-min conversation | ~2,800 |
| Waste rate (barge-in cancels) | 11-23% |
| False trigger rate (VAD misfire) | ~3% |

### Cost per minute (our stack vs alternatives)

| Stack | $/min | Notes |
|-------|-------|-------|
| **Relay (Cartesia overage)** | ~$0.06 | $65/1M credits, current rate |
| **Relay (Cartesia Startup)** | ~$0.04 | 1.25M credits/$49/mo |
| **Relay (Cartesia Scale)** | ~$0.04 | 8M credits/$300/mo |
| **ElevenLabs Conversational AI** | $0.10 | Fully managed, bundled LLM+TTS |
| **ElevenLabs Business (annual)** | $0.08 | Same, annual discount |

### Cartesia TTS pricing tiers

| Plan | Credits/mo | Price | $/1k chars |
|------|-----------|-------|-----------|
| Pro | included | $5/mo | — |
| Startup | 1.25M | $49/mo | $0.039 |
| Scale | 8M | $300/mo | $0.038 |
| Overage | — | $65/1M | $0.065 |

At overage rates, 1M credits ≈ 360 three-minute conversations. On Startup plan, ~450 conversations/mo.

### Component breakdown

- Cartesia STT: ~$0.003/min
- Groq LLM: ~$0.0008/min
- Cartesia TTS: ~$0.04-0.06/min (dominates cost)
- Cloudflare DO: ~$0.0002/min

TTS is 80%+ of total cost. Biggest savings levers: shorter responses and clean cancellation on interrupt.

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

## TTS Provider Benchmarks (2026-02-01)

Comprehensive TTFA (time-to-first-audio) benchmarks comparing Cartesia Sonic 3, Cartesia Sonic Turbo, Inworld TTS-1.5 Mini, and Inworld TTS-1.5 Max. Tested from multiple locations via Cloudflare Workers with persistent WebSocket connections.

### Raw TTFA — full sentence, single shot (no streaming overhead)

| Pct | Cartesia Sonic 3, CF EU (prod, 120 samples) | Cartesia Sonic Turbo, CF US (EWR) | Cartesia Sonic Turbo, CF EU (FRA) | Inworld Mini, CF US (EWR) | Inworld Mini, CF EU (FRA/TBS) |
|-----|----:|----:|----:|----:|----:|
| Min | 182ms | 102ms | 134ms | 87ms | 168ms |
| P25 | 284ms | 105ms | 136ms | 95ms | 169ms |
| Med | 303ms | 113ms | 139ms | 109ms | 181ms |
| P90 | 464ms | 146ms | 170ms | 152ms | 228ms |
| Max | 780ms | 193ms | 173ms | 183ms | 274ms |

### Token-by-token streaming overhead (simulating 400 TPS LLM output)

Sending 4-char chunks every 3ms with `continue: true` (Cartesia) or buffered `send_text` + `flush_context` (Inworld).

| Phrase length | Cartesia Sonic 3 full | Cartesia stream | Overhead | Inworld Mini full | Inworld stream | Overhead |
|--------------|----:|----:|----:|----:|----:|----:|
| ~240 chars | 237ms | 356ms | +119ms | 319ms | 488ms | +169ms |
| ~270 chars | 247ms | 382ms | +135ms | 295ms | 589ms | +294ms |
| ~280 chars | 254ms | 472ms | +218ms | 303ms | 550ms | +247ms |
| ~330 chars | 240ms | 392ms | +152ms | 297ms | 575ms | +278ms |

**Both providers suffer 100-300ms overhead from token-by-token streaming.** The TTS engine buffers internally before it has enough text to start synthesis.

### Key finding: don't stream into TTS

Groq llama-3.3-70b at 400 TPS generates a typical 30-50 token response in ~75-125ms after TTFT. Total LLM latency (TTFT + generation) is 200-400ms depending on input context.

| Strategy | LLM time | TTS time | Total |
|----------|----:|----:|----:|
| Stream token-by-token (current) | ~150ms TTFT | ~400ms (with streaming overhead) | **~550ms** |
| Wait for full response, send as one shot | ~260ms total | ~130ms (full sentence, no overhead) | **~390ms** |

**Waiting for the full LLM response is ~160ms faster** because streaming overhead exceeds the time saved by overlapping. This only works because Groq is fast enough (~400 TPS) that the full response arrives quickly.

### Pricing comparison

| Provider | Cost/min | Cost ratio |
|----------|---------|-----------|
| Cartesia (Sonic 3 or Turbo) | $0.036/min | 7.2x |
| Inworld TTS-1.5 Max | $0.010/min | 2x |
| Inworld TTS-1.5 Mini | $0.005/min | 1x (baseline) |

Inworld Mini is **7x cheaper** than Cartesia at comparable quality and latency.

### Decisions

1. **Switch TTS from Cartesia to Inworld TTS-1.5 Mini** — 7x cheaper, similar latency, good voice quality. Keep Cartesia as a fallback option in code.
2. **Stop streaming token-by-token into TTS** — Wait for full Groq response, send as single shot. Saves ~160ms by avoiding TTS internal buffering overhead.
3. **Ensure CF Worker/DO is actually in EU** — The `weur` placement hint is not always honored. From Tbilisi, `request.cf.colo` showed `TBS`, meaning the DO may run locally rather than in Western Europe. This adds significant latency when hitting US-based APIs. Verify placement with `request.cf.colo` logging.
4. **Consider Llama 4 on Groq** — Llama 3.3-70b TTFT scales with input tokens (~150ms at 1.5k tokens, ~300ms at 2.5k tokens). Llama 4 may be faster. Evaluate.
5. **Both providers are fast from US** — From EWR (Newark): Cartesia Sonic Turbo 113ms, Inworld Mini 109ms. Essentially identical. EU is ~20-60ms slower for both.

### CF Worker placement issue

Cloudflare Smart Placement with `hint = "weur"` is supposed to run the Worker near Western Europe. In practice, requests from Georgia often show `colo: TBS` (Tbilisi), suggesting the Worker may execute locally rather than forwarding to `weur`. This means every API call (Groq, TTS) traverses Georgia → EU → API → EU → Georgia instead of running directly in EU.

This is likely a significant contributor to the elevated production latencies vs benchmarks. The production median TTS TTFA of 303ms (Cartesia) includes ~170ms of streaming overhead plus potential extra hops from TBS placement.

### Test infrastructure

Benchmark workers deployed during testing (can be deleted):
- `inworld-ttfa-test.chris-nagy.workers.dev` — EU worker (weur hint)
- `inworld-ttfa-test-us.chris-nagy.workers.dev` — US worker (enam hint)

Local test scripts in `/tmp/inworld-test/`. Audio samples in `samples/` (20 Inworld Mini voice samples).

## Documentation

- [Implementation Plan](./implementation-plan.md) - Full technical details
- [Context](./CONTEXT.md) - Migration from speakeasy prototype
- [Pipecat Docs](https://docs.pipecat.ai/client/js/introduction)
- [Cartesia API](https://docs.cartesia.ai/)
- [Inworld TTS API](https://docs.inworld.ai/)
- [Groq API](https://console.groq.com/docs)
- [Cloudflare DOs](https://developers.cloudflare.com/durable-objects/)

## License

MIT
