# Relay

Real-time voice AI on Cloudflare Workers + Durable Objects. Goal: the shortest possible time from "user stops talking" to "AI audio starts playing". Live at https://relay.chris-nagy.workers.dev. `README.md` has the architecture, stack, and measured latency.

## Layout

- `src/worker.js` — serves `frontend/` and routes `/ws` to a new `VoiceSession` Durable Object (location hint `weur`, passed via `get(id, { locationHint })`).
- `src/voice-session.js` — per-call pipeline. Deepgram Nova-3 streaming STT (EU endpoint; `Finalize` on pause, words filtered by utterance start time) → Cerebras Qwen 3.8 27B (streamed, `reasoning_effort: low`; `none` returns empty replies) → Deepgram Flux TTS (`/v2/speak`, one socket per call, whole sentences sent as the LLM finishes them, socket replaced after an interruption). Sends `voice_down`/`voice_up` to the browser when TTS fails. Logs dropped/interrupted turns and a `Call summary` line per call.
- `src/persona.js` — system prompt (personality + caller location/time facts) and the greeting instruction.
- `frontend/app.js` — mic capture (16 kHz PCM), Silero VAD v5, gated playback, latency display. The turn-taking protocol is documented in the header comment.

## Turn-taking

The browser sends `speech_start`, `pause` (first silent VAD frame), `resume`, `speech_end` (after 300 ms of silence), `interrupt`, and `speech_cancel` (echo). The server starts a turn speculatively on `pause`, drops it on `resume`, and saves it to history only after `speech_end`. Audio that arrives before `speech_end` is buffered in the browser and played the moment the gate opens.

## Secrets

`DEEPGRAM_API_KEY`, `CEREBRAS_API_KEY` — `.dev.vars` locally, `wrangler secret put` in production. Optional `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` enable failure alerts (`alert()` in `voice-session.js`, once per failure kind per call).

## Debugging

```bash
npx wrangler tail --format=json --search VoiceSession 2>/dev/null | jq -r --unbuffered '.logs[]? | .message | map(tostring) | join(" ")'
```

`--search` matters: the mic sends ~50 audio frames a second, and without a filter `wrangler tail` samples events and drops the log lines. Every turn logs `⏱ STT`, `⏱ LLM first token`, `⏱ First audio (server)`, and `⏱ Caller heard first audio`.
