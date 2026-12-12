# Relay

A voice AI you talk to in your browser. It answers about half a second after you stop talking, and it can search the web in the middle of a call.

**Try it: [relay.nagy.im](https://relay.nagy.im)** (needs a microphone)

- **About 0.5 s** from the end of your sentence to its voice. Every reply shows its own timing on screen, split into speech-to-text, LLM, voice and network.
- **It starts answering before you finish.** The pipeline starts on the first moment of silence. If you keep talking, it throws that draft away.
- **Web search in about 200 ms + full-page reading**, with a quick "let me check" so the call doesn't go quiet (`web_search` via Perplexity, `read_page` via native `Accept: text/markdown` + Cloudflare Workers AI `toMarkdown()`).

![Relay](frontend/preview.jpg)

Built on Cloudflare Workers and Durable Objects, with Deepgram for speech in and out, Qwen 3.8 27B on Cerebras for the replies, and Perplexity for search.

## How it works

```
Browser                         Cloudflare Durable Object (one per call)
───────                         ────────────────────────────────────────
mic ── 16 kHz audio ──────────▶ Deepgram Nova-3 transcribes while you talk
voice detector ── pause ──────▶ final transcript (~50 ms)
                                 └▶ Qwen 3.8 27B on Cerebras writes the reply
                                     ├▶ web_search → Perplexity (~200 ms) while "let me check" plays
                                     └▶ Deepgram Flux voice, one sentence at a time
speaker ◀── 24 kHz audio ────── held in the browser until you're done talking
```

1. **You talk.** The browser streams your microphone to a Durable Object, which passes it on to Deepgram. Deepgram transcribes while you speak.
2. **You pause.** A voice detector in the browser (Silero VAD) notices the first silent frame and tells the server. Deepgram finishes the transcript in about 50 ms, and the LLM starts right away.
3. **It answers.** Each finished sentence goes straight to the voice, so Relay starts speaking before the LLM has written the whole reply.
4. **You're done.** After 300 ms of silence, the browser plays the audio it has been holding. If you start talking again instead, the server drops that answer and starts over at your next pause.

A typical voice agent waits for a stretch of silence before it starts thinking. Relay uses that silence to get the answer ready.

**Web search and page reading.** The LLM has two tools: `web_search` (Perplexity, three dated snippets + URLs) and `read_page` (direct `Accept: text/markdown` fetch → Cloudflare Workers AI `toMarkdown()` on HTML, with `r.jina.ai` / `markdown.new` fallback for JS-only pages). When a tool runs, Relay says a short line like "Let me look that up" while it fetches, then turns the result into a one- or two-sentence spoken answer.

**Interruptions and echo.** Talk over Relay and it stops. If the microphone picks up Relay's own voice, the browser mutes playback for a moment to check. Echo stops right away; a real person keeps talking.

**Quiet speech.** The voice detector ignores sounds shorter than 200 ms, so a soft or choppy question can get thrown away. When that happens, Relay checks what Deepgram heard and answers if it caught at least two words.

**Location.** Cloudflare tells the Worker your city and time zone, so Relay knows where you are and what time it is for you.

## Latency

Measured on 2026-12-07 against the live site. A script in Tbilisi streamed recorded speech over the same WebSocket protocol the browser uses.

| Step | Typical |
|---|---|
| Speech-to-text: pause → final transcript | 40–90 ms |
| LLM: transcript → first sentence | 220–440 ms |
| Voice: first sentence → first audio | 75–130 ms |
| **Server: pause → first audio sent** | **360–580 ms** |
| **Caller in Tbilisi: pause → first audio heard** | **440–670 ms** |

About 90 ms of the caller's time is the network between Tbilisi and the server in Western Europe. When Relay searches the web, the "let me check" line starts at 520–580 ms on the server, and the search (about 200 ms) runs while it plays.

## Why these providers

I tested the options from Durable Objects pinned to different regions, with warm connections.

Speech, measured from Western Europe:

| | Time to result |
|---|---|
| Deepgram Nova-3 streaming, final transcript after the pause (EU endpoint) | 43–49 ms |
| Deepgram Nova-3 streaming (global endpoint) | 181–194 ms |
| Groq Whisper large-v3-turbo, whole recording sent after the pause | 216–227 ms |
| Deepgram Flux voice, first audio (EU endpoint) | 109–138 ms |
| Deepgram Aura-2 voice, first audio (EU endpoint) | 113–227 ms |
| Inworld TTS-2 Flash voice, first audio (live calls) | 117–131 ms |

LLM and other voices, by server region:

| Server region | Groq LLM | Cerebras LLM | Inworld 1.5 Mini | Inworld 2 Flash | Cartesia Sonic 3 |
|---|---|---|---|---|---|
| Western Europe (AMS) | 65–410 ms | 170–350 ms | 145–175 ms | 130–330 ms | 85–95 ms |
| US East (ORD) | 180–750 ms | 85–170 ms | 95–105 ms | 85–135 ms | 110–235 ms |

- **Cerebras primary, Groq automatic failover.** Both serve Qwen 3.8 27B with the same API shape. Cerebras is steady (Groq had occasional multi-second spikes), so Relay routes to Cerebras first with a 6 s timeout and automatically fails over to Groq on 429/5xx/timeout so calls never stall when a provider degrades.
- **A short reasoning pass.** With reasoning off, Qwen 3.8 returned an empty reply on half or more of the turns in a multi-turn test, on both Cerebras and Groq. The `low` setting answered every turn and adds about 100 ms. `medium` was no more accurate on questions with a checkable answer, and it sometimes broke the prompt's rules about when to search.
- **No output limit.** Reasoning counts toward the output limit. An 800-token cap cut the model off before it said anything on about 1 turn in 24, so Relay sets no cap.
- **Streaming speech-to-text.** The words are already transcribed when you pause, so it beats sending the whole recording to Whisper afterwards. Deepgram's EU endpoint saved another ~140 ms over its global one.
- **Deepgram for the voice.** Cartesia was faster, but its free tier allows only two requests at once, which is too few for a public demo. Inworld was as fast as Deepgram, but Deepgram handles both speech directions with one key.
- **Whole sentences, not single tokens.** Sending the voice one token at a time was a few ms faster, but the intonation got worse because the voice had to guess how each sentence would end.
- **Perplexity for search.** It answered in 260–470 ms from Tbilisi and about 200 ms from the server, with dated results. Brave's free plan took 0.7–1.3 s and allows one request per second.
- **One region.** Cloudflare's Middle East location hint placed Durable Objects in Milan and Frankfurt, so callers from the Gulf are served from Europe anyway.

## Limitations

- English only.
- The server runs in Western Europe. Callers farther away add network time to the numbers above.
- Browser only. There is no phone number to call.

## Run it yourself

You need Node.js 22 or newer and API keys from [Deepgram](https://console.deepgram.com) and [Cerebras](https://cloud.cerebras.ai). A [Perplexity](https://www.perplexity.ai/account/api) key is optional; without it, Relay has no web search and says so if asked.

```bash
git clone https://github.com/what-name/relay && cd relay
cp .dev.vars.example .dev.vars   # paste your keys
npx wrangler dev                 # open http://localhost:8787
```

To deploy to your own Cloudflare account:

```bash
npx wrangler secret put DEEPGRAM_API_KEY
npx wrangler secret put CEREBRAS_API_KEY
npx wrangler secret put GROQ_API_KEY         # optional: LLM failover
npx wrangler secret put PERPLEXITY_API_KEY   # optional: web_search tool
npx wrangler deploy
```

If the voice provider fails, the page says so and shows the conversation as text. Optional `GROQ_API_KEY` enables automatic LLM failover if Cerebras degrades; `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` send failure alerts to Telegram. For persistent call/visitor logs, create a D1 database (`npx wrangler d1 create relay-logs` + `npx wrangler d1 execute relay-logs --remote --file=./schema.sql`), or remove `[[d1_databases]]` from `wrangler.toml`.

## Files

```
src/worker.js          Serves HTML + Accept: text/markdown, visitor logging, and /ws -> Durable Object
src/voice-session.js   The call: STT, Cerebras->Groq LLM, web_search/read_page, Flux TTS, timing
src/call-log.js        Non-blocking D1 call and site-event logger (optional LOGS_DB binding)
src/persona.js         Relay's personality and what it knows about the call
src/logger.js          Structured console log lines for `wrangler tail`
frontend/app.js        Mic capture, Silero VAD v5 (jsDelivr->unpkg failover), playback, timing HUD
frontend/visualizer.js 3D audio spectrogram visualizer
frontend/index.md      LLM-readable site overview (+ frontend/llms.txt)
schema.sql             D1 tables (calls, events, site_events)
scripts/logs.mjs       CLI to list/inspect persisted D1 calls, visits, and client errors
```

## License

[MIT](LICENSE). Built by [Chris Nagy](https://nagy.im).
