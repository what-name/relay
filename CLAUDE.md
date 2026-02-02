# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What We're Building

**Relay**: Low-latency voice AI. Target is 400-470ms end-to-end from when user stops speaking to when AI audio starts playing.

This is an MVP - **every millisecond counts**. We're optimizing for speed over features.

## Why This Matters

Previous local prototype (`speakeasy`) achieved 883ms. Moving to edge computing with optimized APIs targeting 400-470ms:
- Cartesia Sonic 3: 40ms TTFA (vs 400ms for older models)
- Location pinning: Places compute near APIs (saves 150-300ms)
- Pre-warmed connections: Groq Keep-Alive enabled by default

## Tech Stack

- **Frontend**: Custom vanilla JS (Silero VAD via @ricky0123/vad-web + raw WebSocket + Web Audio API)
- **Backend**: Cloudflare Durable Objects (JavaScript, stateful WebSocket)
- **STT**: Cartesia Ink (Whisper) ~150ms
- **LLM**: Groq llama-4-maverick-17b-128e-instruct ~200-300ms TTFT
- **TTS**: Inworld TTS 1.5 Mini ~200ms TTFA


## Testing Priorities

1. **Latency measurement**: Add timestamps, measure each component in detail
2. **Multi-region**: Test from US, EU, Georgia
3. **Edge cases**: Rapid interrupts, long silences, network drops, etc.
4. **Location verification**: Check DO placement with `request.cf.colo`

## Cost Target

~$0.01 per minute of conversation (Cartesia + Groq + CF DO)

## Debugging

Tail production logs (filters out raw WebSocket frame noise, keeps only our logs):

```bash
wrangler tail --format=json 2>/dev/null | jq -r --unbuffered 'select(.logs | length > 0) | .logs[] | .message | map(if type == "string" then . elif type == "object" then (. | tojson) else (. | tostring) end) | join(" ")'
```

## Documentation References

Full implementation details in `implementation-plan.md`
Migration context in `CONTEXT.md`

- Cartesia (STT): https://docs.cartesia.ai/
- Groq: https://console.groq.com/docs
- Inworld TTS: https://docs.inworld.ai/
- Cloudflare DOs: https://developers.cloudflare.com/durable-objects/
- Silero VAD: https://github.com/ricky0123/vad
