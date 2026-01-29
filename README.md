# Relay

**Sub-500ms latency voice AI agent** built on Cloudflare edge infrastructure.

Target latency: 400-470ms end-to-end (from user stops speaking → AI audio starts playing)

## Architecture

- **Hosting**: Cloudflare Durable Objects (global edge, stateful WebSocket)
- **STT**: Cartesia Ink (Whisper) ~150ms
- **LLM**: Groq llama-3.3-70b-versatile ~200-300ms TTFT
- **TTS**: Cartesia Sonic 3 ~40ms TTFA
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

## Geo-Routing

The Worker automatically pins Durable Objects near Groq/Cartesia datacenters based on user location:

- **North America** → `enam` (US East)
- **Europe/Georgia** → `weur` (Western Europe)
- **Australia** → `oc` (Oceania)
- **Asia** → `wnam` (US West)

This reduces DO ↔ API latency from 200-300ms to <10ms.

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
│   ├── worker.js          # Entry point (geo-routing + embedded frontend)
│   └── voice-session.js   # Durable Object (WebSocket hub + LLM/TTS logic)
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
