# Relay

Open-source browser voice AI prototype by [Chris Nagy](https://nagy.im). Talk to it directly in a browser with a microphone at [relay.nagy.im](https://relay.nagy.im).

## What it does

- **Speculative turn-taking (~0.5 s typical server-to-audio):** Silero VAD v5 detects the first silent frame and starts STT, LLM, and TTS right away while holding audio in the browser until 300 ms of silence confirms the turn. If the caller keeps talking, the draft is dropped.
- **Mid-call web search (`web_search`):** Uses Perplexity's Search API (~200 ms from Western Europe) while speaking a quick filler line so the call never goes silent.
- **Mid-call page reading (`read_page`):** Reads public webpages natively from the Worker using `Accept: text/markdown` and Cloudflare Workers AI `toMarkdown()` on HTML (with external reader fallback for JS-only shells).
- **Live latency HUD & 3D spectrogram:** Displays per-turn speech-to-text, LLM, voice, and network+client timings alongside a WebGL/canvas audio spectrogram.

## Stack

- **Runtime:** Cloudflare Workers + Durable Objects (one `VoiceSession` per call, pinned to `weur`)
- **Speech-to-text:** Deepgram Nova-3 streaming (EU endpoint)
- **LLM:** Qwen 3.8 27B on Cerebras (`reasoning_effort: "low"`)
- **Text-to-speech:** Deepgram Flux (EU endpoint, sentence-streamed)
- **Tools:** Perplexity Search API (`web_search`) and native `Accept: text/markdown` + Cloudflare Workers AI `toMarkdown()` (`read_page`)

## Links

- Live demo: https://relay.nagy.im
- GitHub source (MIT): https://github.com/what-name/relay
- Author: https://nagy.im
