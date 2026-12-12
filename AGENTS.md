# Relay

Browser voice AI on Cloudflare Workers + Durable Objects. The goal is the shortest time from "caller stops talking" to "Relay's voice starts". Live at https://relay.nagy.im (also https://relay.chris-nagy.workers.dev). `README.md` covers the design, providers and measured latency.

## Layout

- `src/worker.js`: serves `frontend/` (with `Accept: text/markdown` → `/index.md` and `/llms.txt`) and sends `/ws` to a new `VoiceSession` Durable Object, pinned with `get(id, { locationHint: "weur" })`.
- `src/voice-session.js`: one call. Deepgram Nova-3 streaming STT, Cerebras Qwen 3.8 27B, Deepgram Flux TTS, the `web_search` (Perplexity) and `read_page` (direct `Accept: text/markdown` → Cloudflare Workers AI `toMarkdown()` → `r.jina.ai`/`markdown.new` fallback) tools, turn state, metrics, Telegram alerts.
- `src/call-log.js`: non-blocking D1 call logger (`LOGS_DB` binding, optional) that batches every turn, sentence, tool call/result, reasoning pass, timing, and error via `ctx.waitUntil`.
- `scripts/logs.mjs`: CLI reader for persisted D1 call logs (`node scripts/logs.mjs`, `node scripts/logs.mjs latest`, `--all`, `--local`).
- `src/persona.js`: system prompt and greeting.
- `frontend/app.js`: mic capture, Silero VAD v5, buffered playback, latency display. Its header comment documents the turn-taking messages.

## Rules that aren't obvious from the code

- **Turn-taking.** The browser sends `pause` on the first silent VAD frame and the server starts a turn right away. `resume` drops it; `speech_end` (300 ms of silence) commits it to history. Audio that arrives early waits in the browser until `speech_end`. A `misfire` (too short for the VAD) still gets answered if Deepgram heard 2+ words; that `new_turn` carries `fragment: true`.
- **LLM.** `reasoning_effort: "low"`: `none` returns empty replies and `medium` tested no better. No `max_completion_tokens`, because reasoning counts toward it and a cap caused silent turns. An empty reply is retried once. Primary is Cerebras (`qwen-3.8-27b`, 6 s timeout); automatically fails over to Groq (`qwen/qwen3.8-27b`, 8 s timeout) when `GROQ_API_KEY` is set. Older tool results (beyond the last 4) are compacted to 600 chars in LLM context while full history stays in D1.
- **TTS.** Flux (`flux-elise-en`, `speed=1.05`, `expressivity=1`) speaks on `Flush` and sends one `SpeechMetadata` per flush. `onTtsMessage` trims dead leading silence (`peak <= 250`, 15 ms pre-roll, 2 ms fade-in) before firing `firstAudio` / `metrics`, and rotates to a fresh pre-warmed socket once a turn completes (or on interruption) because Flux `/v2/speak` accumulates multi-second leading silence across turns on a reused socket. Never pass an `AbortSignal` to a WebSocket-upgrade `fetch()` in `workerd` (it stays bound to the socket lifetime and kills it with `1006`; use `Promise.race`). Send whole sentences: token-by-token input hurt the intonation.
- **Limits.** Call length and LLM-call caps are constants at the top of `voice-session.js`. The LLM counter includes thrown-away drafts and both search passes.
- **Tools.** When Qwen calls `web_search` or `read_page`, a filler line from `FILLERS` is spoken and flushed at once, the tool runs, and the next LLM pass answers (up to 2 rounds; `tool_choice: "none"` on round 2, with one retry + spoken fallback on empty post-tool replies). Keep search results tight (3 results, 128 tokens per page) and `read_page` capped at 3,500 chars with SSRF filtering.

## Secrets

`DEEPGRAM_API_KEY` and `CEREBRAS_API_KEY` are required. Optional: `GROQ_API_KEY` (automatic LLM failover if Cerebras degrades), `PERPLEXITY_API_KEY` (turns on `web_search`), `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` (failure alerts). Locally they live in `.dev.vars` (see `.dev.vars.example`); in production, set them with `wrangler secret put`.

## Logs

Full persistent per-call and visitor logs (platform, referrer, client mic/hardware info, untruncated transcripts, sentences, tool calls + results, reasoning, timings, page visits, and client/WS errors) live in the `relay-logs` D1 database:

```bash
node scripts/logs.mjs          # recent calls (with platform, location, referrer)
node scripts/logs.mjs latest   # full transcript + events for the latest call (--all for raw VAD ticks)
node scripts/logs.mjs visits   # recent page visits, markdown fetches, and client/WS errors
node scripts/logs.mjs errors   # client-side mic/VAD/WS failures and 429/403 rejections
```

Live tail:

```bash
npx wrangler tail --format=json --search VoiceSession 2>/dev/null | jq -r --unbuffered '.logs[]? | .message | map(tostring) | join(" ")'
```

Keep `--search`: the mic sends ~50 frames a second, and without a filter `wrangler tail` samples events and drops log lines. A deploy disconnects the tail, so restart it afterwards. Each turn logs `⏱ STT`, `⏱ LLM first sentence`, `⏱ Web search` / `⏱ Read page` (when used), `⏱ First audio (server)` and `⏱ Caller heard first audio`; each call ends with a `Call summary` line.
