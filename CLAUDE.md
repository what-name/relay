# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What We're Building

**Relay**: A sub-500ms latency voice AI agent. Goal is 400-470ms end-to-end from when user stops speaking to when AI audio starts playing.

This is an MVP - **every millisecond counts**. We're optimizing for speed over features.

## Why This Matters

Previous local prototype (`speakeasy`) achieved 883ms. Moving to edge computing with optimized APIs targeting 400-470ms:
- Cartesia Sonic 3: 40ms TTFA (vs 400ms for older models)
- Location pinning: Places compute near APIs (saves 150-300ms)
- Pre-warmed connections: Groq Keep-Alive enabled by default

## Tech Stack

- **Frontend**: Pipecat Client SDK (browser VAD + audio)
- **Backend**: Cloudflare Durable Objects (JavaScript, stateful WebSocket)
- **STT**: Cartesia Ink (Whisper) ~150ms
- **LLM**: Groq llama-3.3-70b-versatile (FIXED requirement) ~200-300ms TTFT
- **TTS**: Cartesia Sonic 3 ~40ms TTFA


## Testing Priorities

1. **Latency measurement**: Add timestamps, measure each component in detail
2. **Multi-region**: Test from US, EU, Georgia
3. **Edge cases**: Rapid interrupts, long silences, network drops, etc.
4. **Location verification**: Check DO placement with `request.cf.colo`

## Cost Target

~$0.01 per minute of conversation (Cartesia + Groq + CF DO)

## Documentation References

Full implementation details in `implementation-plan.md`
Migration context in `CONTEXT.md`

- Pipecat: https://docs.pipecat.ai/client/js/introduction
- Cartesia: https://docs.cartesia.ai/
- Groq: https://console.groq.com/docs
- Cloudflare DOs: https://developers.cloudflare.com/durable-objects/
