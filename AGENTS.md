# Relay

Browser voice AI on Cloudflare Workers + Durable Objects. The goal is the shortest time from "caller stops talking" to "Relay's voice starts". Live at https://relay.chris-nagy.workers.dev. `README.md` covers the design, providers and measured latency.

## Layout

- `src/worker.js`: serves `frontend/` and sends `/ws` to a new `VoiceSession` Durable Object, pinned with `get(id, { locationHint: "weur" })`.
- `src/voice-session.js`: one call. Deepgram Nova-3 streaming STT, Cerebras Qwen 3.8 27B, Deepgram Flux TTS, the `web_search` tool (Perplexity), turn state, metrics, Telegram alerts.
- `src/persona.js`: system prompt and greeting.
- `frontend/app.js`: mic capture, Silero VAD v5, buffered playback, latency display. Its header comment documents the turn-taking messages.

## Rules that aren't obvious from the code

- **Turn-taking.** The browser sends `pause` on the first silent VAD frame and the server starts a turn right away. `resume` drops it; `speech_end` (300 ms of silence) commits it to history. Audio that arrives early waits in the browser until `speech_end`. A `misfire` (too short for the VAD) still gets answered if Deepgram heard 2+ words; that `new_turn` carries `fragment: true`.
- **LLM.** `reasoning_effort: "low"`: `none` returns empty replies and `medium` tested no better. No `max_completion_tokens`, because reasoning counts toward it and a cap caused silent turns. An empty reply is retried once.
- **TTS.** Flux speaks only after a `Flush` and sends one `SpeechMetadata` per flush. A turn's voice is finished when every flush has its `SpeechMetadata`; until then an interruption replaces the socket so old audio can't leak into the next turn. Send whole sentences: token-by-token input hurt the intonation.
- **Limits.** The Worker checks the `Origin` and rate-limits `/ws` to 5 calls a minute per IP (`CALL_LIMITER` in `wrangler.toml`). A call ends after 90 s without speech (`IDLE_HANGUP_MS`), 10 minutes (`MAX_CALL_MS`) or 60 LLM calls (`MAX_LLM_CALLS`, counting speculative drafts and both search passes); the server sends `limit_reached` and closes the socket.
- **Search.** When Qwen calls `web_search`, a filler line from `FILLERS` is spoken and flushed at once, the search runs, and a second LLM pass (`tool_choice: "none"`) answers. Keep results tight (3 results, 128 tokens per page).

## Secrets

`DEEPGRAM_API_KEY` and `CEREBRAS_API_KEY` are required. `PERPLEXITY_API_KEY` turns on search. `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` turn on failure alerts. Locally they live in `.dev.vars` (see `.dev.vars.example`); in production, set them with `wrangler secret put`.

## Logs

```bash
npx wrangler tail --format=json --search VoiceSession 2>/dev/null | jq -r --unbuffered '.logs[]? | .message | map(tostring) | join(" ")'
```

Keep `--search`: the mic sends ~50 frames a second, and without a filter `wrangler tail` samples events and drops log lines. A deploy disconnects the tail, so restart it afterwards. Each turn logs `⏱ STT`, `⏱ LLM first sentence`, `⏱ Web search` (when used), `⏱ First audio (server)` and `⏱ Caller heard first audio`; each call ends with a `Call summary` line.
