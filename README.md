# Relay

**Live demo: [relay.chris-nagy.workers.dev](https://relay.chris-nagy.workers.dev)** (microphone required)

A real-time voice AI that runs on Cloudflare Workers and Durable Objects. Press start and it greets you by city. Talk to it and every answer shows how long it took, from the moment you stopped talking to the moment it started speaking, split into speech-to-text, LLM, voice and network. Ask about the news, the weather or last night's game and it looks it up on the web mid-call.

![Relay](frontend/preview.jpg)

## How it works

```
Browser                         Cloudflare Durable Object (one per call)
───────                         ────────────────────────────────────────
mic ── 16 kHz PCM ────────────▶ STT  Deepgram Nova-3, streaming while you talk
Silero VAD ── pause ──────────▶ Finalize → transcript (~50 ms)
                                 └▶ LLM  Qwen 3.8 27B on Cerebras (streamed)
                                     ├▶ web_search tool → Perplexity (~200 ms), while a short "let me check" plays
                                     └▶ TTS  Deepgram Flux TTS, fed one sentence at a time
speaker ◀── 24 kHz PCM ──────── audio chunks (held behind a gate until you're done)
```

**Speculative turns.** Most voice agents wait for a stretch of silence (here 300 ms) before they start thinking. Relay starts the whole pipeline on the first silent frame. Audio that comes back early waits in a buffer in the browser and plays the instant the silence is confirmed. If you keep talking, the turn is thrown away and a new one starts at your next pause.

**Streaming end to end.** Speech is transcribed while you talk, so the transcript is ready about 50 ms after you pause. Each sentence goes to the TTS socket the moment the LLM finishes it, so the voice starts while the rest of the reply is still being written. (Feeding it single tokens was a few ms faster but made the intonation worse: the voice had to guess how a sentence would end.)

**Web search.** The LLM has one tool, `web_search`. When the model calls it, Relay says a short line like "Let me look that up" right away and runs the search while that plays. Perplexity's Search API returns the top three results with short snippets (about 1,500 characters in total), and a second LLM pass turns them into an answer of a sentence or two. In testing, the answer was ready before the "let me check" line finished playing.

**Soft speech.** The browser's voice detector ignores sounds shorter than 200 ms, so a quiet or choppy question can get thrown away piece by piece. When that happens, Relay checks what Deepgram heard. If it's at least two words, it answers anyway.

**Echo protection.** When the AI's own voice leaks into the mic, the browser mutes playback for a moment. Echo stops right away; a real interruption keeps going and cancels the answer.

**Edge-aware.** The Worker passes Cloudflare's `request.cf` location and timezone to the Durable Object, so the agent knows your city, your local time, and which datacenter it's running in.

## Stack

| Part | Choice |
|---|---|
| Hosting | Cloudflare Worker + Durable Object (WebSocket hibernation API), pinned to Western Europe |
| Turn detection | Silero VAD v5 in the browser (`@ricky0123/vad-web`), 32 ms frames |
| Speech-to-text | Deepgram `nova-3`, streaming over WebSocket (EU endpoint) |
| LLM | Cerebras `qwen-3.8-27b`, short reasoning pass (`reasoning_effort: low`) |
| Text-to-speech | Deepgram Flux TTS (`flux-elise-en`) over WebSocket (EU endpoint), 1.05× speed |
| Web search | Perplexity Search API (3 results, short snippets), called through Qwen tool calling |
| Frontend | Vanilla JS, Web Audio API, canvas spectrogram |

## Latency

Measured on 2026-12-07 against the live deployment, with a scripted caller in Tbilisi streaming recorded speech over the same protocol the browser uses:

| Step | Typical |
|---|---|
| Speech-to-text: pause → final transcript (Deepgram) | 40–90 ms |
| LLM to first token (Cerebras, short reasoning) | 220–420 ms |
| TTS to first audio (Deepgram Flux TTS) | 80–95 ms |
| **Server: pause → first audio sent** | **360–550 ms** |
| **Caller in Tbilisi: pause → first audio received** | **440–640 ms** |

About 90 ms of the caller's number is the network between Tbilisi and the server in Western Europe. In live calls, some turns read higher because the browser was still confirming that the caller had stopped talking while the answer waited in the buffer.

The live demo shows the same breakdown for your own turns.

### Why these providers

I benchmarked the candidates from Durable Objects pinned to different regions (warm connections, Qwen 3.8 27B, a 75-character sentence for TTS).

Speech, from Western Europe:

| | Time to result |
|---|---|
| Deepgram Nova-3 streaming, Finalize → final transcript (EU endpoint) | 43–49 ms |
| Deepgram Nova-3 streaming (global endpoint) | 181–194 ms |
| Groq Whisper large-v3-turbo, whole utterance after the pause | 216–227 ms |
| Deepgram Flux TTS, first audio (EU endpoint) | 109–138 ms |
| Deepgram Aura-2, first audio (EU endpoint) | 113–227 ms |
| Inworld TTS-2 Flash, first audio (live calls) | 117–131 ms |

LLM and earlier TTS candidates by region:

| From a Durable Object in (benchmark, warm connections) | Groq LLM | Cerebras LLM | Inworld 1.5 Mini | Inworld 2 Flash | Cartesia Sonic 3 |
|---|---|---|---|---|---|
| Western Europe (AMS) | 65–410 ms | 170–350 ms | 145–175 ms | 130–330 ms | 85–95 ms |
| US East (ORD) | 180–750 ms | 85–170 ms | 95–105 ms | 85–135 ms | 110–235 ms |

- Groq is often the fastest LLM, but it had multi-second spikes during testing. Cerebras serves the same model and was much steadier, which matters more for a demo.
- With reasoning fully off, Qwen 3.8 returned an empty reply on half or more of the turns in a multi-turn test, on both Cerebras and Groq. A short reasoning pass (`low`) answered every turn and adds about 100 ms on Cerebras. `medium` was no more accurate on questions with a checkable answer, and it sometimes ignored the persona's rules about when to search. Reasoning tokens count toward the output limit, so Relay sets none: an 800-token cap cut the model off mid-thought and left it silent on about 1 turn in 24.
- Streaming STT beats batch Whisper because the words are already transcribed when you pause; Deepgram's EU endpoint cut another ~140 ms over its global one. Whisper on Workers AI took 1–3 s.
- Cartesia had the fastest voice, but its free tier rate-limits at two concurrent requests, so it isn't usable for a public demo. Inworld was as fast as Deepgram, but Deepgram covers both speech directions with one key.
- For search, Perplexity's Search API answered in 260–470 ms from Tbilisi and about 210 ms from the server, with dated results. Brave's free plan took 0.7–1.3 s and is limited to one request per second.
- Cloudflare's `me` (Middle East) location hint placed Durable Objects in Milan and Frankfurt, so callers from the Gulf are served from Europe too.

## Run it yourself

```bash
cp .dev.vars.example .dev.vars   # add DEEPGRAM_API_KEY, CEREBRAS_API_KEY (PERPLEXITY_API_KEY optional)
npx wrangler dev                 # http://localhost:8787
```

Deploy:

```bash
npx wrangler secret put DEEPGRAM_API_KEY
npx wrangler secret put CEREBRAS_API_KEY
npx wrangler secret put PERPLEXITY_API_KEY   # optional: web search
npx wrangler deploy
```

Each call gets its own Durable Object, and calls hang up after 90 seconds without speech. If the voice provider fails, the page says so and shows the conversation as text. Without `PERPLEXITY_API_KEY` the search tool is left out and Relay says it can't browse. Optional: set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` to get a Telegram message when speech, search or replies fail.

## Files

```
src/worker.js          Entry point: static frontend + one Durable Object per call
src/voice-session.js   The pipeline: streaming STT, LLM with web search, streaming TTS, turn state, metrics
src/persona.js         Relay's personality and the call facts it can use
src/logger.js          Log lines for `wrangler tail`
frontend/app.js        Mic capture, VAD turn-taking, gated playback, latency display
frontend/visualizer.js Canvas spectrogram
```

## License

[MIT](LICENSE)
