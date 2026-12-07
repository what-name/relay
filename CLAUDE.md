# Relay

Real-time voice AI on Cloudflare Workers + Durable Objects. Goal: the shortest possible time from "user stops talking" to "AI audio starts playing". Live at https://relay.chris-nagy.workers.dev. `README.md` has the architecture, stack, and measured latency.

## Layout

- `src/worker.js` — serves `frontend/` and routes `/ws` to a new `VoiceSession` Durable Object (location hint `weur`, passed via `get(id, { locationHint })`).
- `src/voice-session.js` — per-call pipeline. Groq Whisper STT → Cerebras Qwen 3.8 27B (streamed, `reasoning_effort: low`; `none` returns empty replies) → Inworld TTS (one WebSocket per call, one context per turn). Provider constants sit at the top of the file. Logs a per-turn line for dropped/interrupted turns and a `Call summary` line per call.
- `src/persona.js` — system prompt (personality + caller location/time facts) and the greeting instruction.
- `frontend/app.js` — mic capture (16 kHz PCM), Silero VAD v5, gated playback, latency display. The turn-taking protocol is documented in the header comment.

## Turn-taking

The browser sends `speech_start`, `pause` (first silent VAD frame), `resume`, `speech_end` (after 300 ms of silence), `interrupt`, and `speech_cancel` (echo). The server starts a turn speculatively on `pause`, drops it on `resume`, and saves it to history only after `speech_end`. Audio that arrives before `speech_end` is buffered in the browser and played the moment the gate opens.

## Secrets

`GROQ_API_KEY`, `CEREBRAS_API_KEY`, `INWORLD_API_KEY` — `.dev.vars` locally, `wrangler secret put` in production.

## Debugging

```bash
npx wrangler tail --format=json 2>/dev/null | jq -r --unbuffered 'select(.logs | length > 0) | .logs[] | .message | map(tostring) | join(" ")'
```

Every turn logs `⏱ STT`, `⏱ LLM first sentence`, and `⏱ First audio (server)`.
