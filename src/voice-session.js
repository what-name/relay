import { DurableObject } from "cloudflare:workers";
import { Logger } from "./logger.js";

const STT_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
const STT_MODEL = "whisper-large-v3-turbo";
// The same Qwen 3.8 27B is on Groq too (qwen/qwen3.8-27b). Groq is sometimes faster, but Cerebras
// was much steadier from Western Europe in our tests (no multi-second spikes).
const LLM_URL = "https://api.cerebras.ai/v1/chat/completions";
const LLM_MODEL = "qwen-3.8-27b";
const TTS_MODEL = "inworld-tts-1.5-mini";
const TTS_VOICE = "Piper";

const MIC_RATE = 16000;                 // client sends 16 kHz mono s16le
const PREROLL_BYTES = MIC_RATE * 2 * 0.3; // keep 300 ms of audio before VAD fires so the first word survives
const IDLE_HANGUP_MS = 90_000;          // forgotten tabs stop streaming mic audio

function systemPrompt(where) {
  return `You are Relay, a voice AI on a live call. You exist to show how fast a voice agent can feel.

How you work (explain it simply if asked): the caller's browser detects when they stop talking and streams their audio to a Cloudflare Durable Object. Groq transcribes it with Whisper, you (Qwen 3.8 on Cerebras) write the reply, and Inworld turns each sentence into speech as soon as it's written. The pipeline starts the moment the caller pauses, so the answer is often ready before they've finished their breath. The latency for every turn is shown live on the caller's screen.

Where things are right now:
- The caller is near ${where.city}, ${where.country}, connected through Cloudflare's ${where.edge} datacenter.
- You are running in Cloudflare's ${where.server} datacenter.
These are airport codes. Say the city name, never the code.

Chris Nagy built you. You know nothing else about him, so don't invent details.

How you talk:
- One or two short sentences. Lead with a quick, natural reaction.
- Warm, playful, quick-witted, confident. Use contractions. Have opinions.
- Plain spoken words only: no lists, markdown, emojis, or stage directions. Write numbers as words.
- Don't end every reply with a question, and never sign off.
- The caller's words come from speech recognition. If something sounds garbled, say you didn't catch it.`;
}

function pcmToWav(pcm, sampleRate) {
  const wav = new Uint8Array(44 + pcm.length);
  const v = new DataView(wav.buffer);
  const tag = (o, s) => { for (let i = 0; i < 4; i++) wav[o + i] = s.charCodeAt(i); };
  tag(0, "RIFF"); v.setUint32(4, 36 + pcm.length, true); tag(8, "WAVE");
  tag(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  tag(36, "data"); v.setUint32(40, pcm.length, true);
  wav.set(pcm, 44);
  return wav;
}

// Yields content tokens from an OpenAI-style SSE stream
async function* sseTokens(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) return;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const line of lines) {
      if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
      let token;
      try { token = JSON.parse(line.slice(6)).choices?.[0]?.delta?.content; } catch { continue; }
      if (token) yield token;
    }
  }
}

function concat(chunks, total) {
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

export class VoiceSession extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.log = new Logger("VoiceSession");
    this.client = null;
    this.tts = null;
    this.ended = false;
    this.history = [];
    this.where = { city: "an unknown city", country: "somewhere", edge: "a nearby", server: "a nearby" };

    // Mic audio: a short rolling pre-roll while idle, the whole utterance while the user speaks
    this.audio = [];
    this.audioBytes = 0;
    this.inUtterance = false;
    this.utterance = 0;

    this.turn = null;
    this.turnCount = 0;
    this.idleTimer = null;
  }

  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    this.client = server;

    const h = (k, d) => request.headers.get(k) || d;
    this.where = { city: h("X-City", "an unknown city"), country: h("X-Country", "somewhere"), edge: h("X-Colo", "a nearby"), server: "a nearby" };
    this.log.setLocation("weur", this.where.edge);

    // Warm the STT and LLM connections and find out which datacenter this object runs in, in parallel with TTS setup
    fetch("https://api.groq.com/openai/v1/models", { headers: { Authorization: `Bearer ${this.env.GROQ_API_KEY}` } }).catch(() => {});
    fetch("https://api.cerebras.ai/v1/models", { headers: { Authorization: `Bearer ${this.env.CEREBRAS_API_KEY}` } }).catch(() => {});
    const located = fetch("https://1.1.1.1/cdn-cgi/trace")
      .then((r) => r.text())
      .then((t) => { this.where.server = /colo=(\w+)/.exec(t)?.[1] || this.where.server; })
      .catch(() => {});

    await Promise.all([this.connectTts(), located]);
    this.log.info("Session started", this.where);
    this.resetIdle();
    this.greet();

    return new Response(null, { status: 101, webSocket: client });
  }

  send(msg) {
    if (this.client && this.client.readyState === WebSocket.READY_STATE_OPEN) {
      this.client.send(typeof msg === "string" || msg instanceof ArrayBuffer ? msg : JSON.stringify(msg));
    }
  }

  resetIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.log.info("Idle hang-up");
      this.send({ type: "idle_hangup" });
      this.client?.close(1000, "idle");
      this.cleanup();
    }, IDLE_HANGUP_MS);
  }

  // ---------------------------------------------------------------- TTS (Inworld, one socket per call)

  async connectTts() {
    const resp = await fetch("https://api.inworld.ai/tts/v1/voice:streamBidirectional", {
      headers: { Upgrade: "websocket", Authorization: `Basic ${this.env.INWORLD_API_KEY}` },
    });
    if (!resp.webSocket) throw new Error(`Inworld TTS connect failed: ${resp.status}`);
    this.tts = resp.webSocket;
    this.tts.accept();

    this.tts.addEventListener("message", (event) => {
      let data;
      try { data = JSON.parse(event.data); } catch { return; }
      const r = data.result;
      if (!r) return;
      if (r.status && r.status.code !== 0) {
        this.log.error("TTS error", r.status);
        return;
      }
      const turn = this.turn;
      if (!turn || r.contextId !== turn.id || !r.audioChunk?.audioContent) return;

      const bin = atob(r.audioChunk.audioContent);
      let pcm = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) pcm[i] = bin.charCodeAt(i);
      // Inworld wraps every chunk in a 44-byte WAV header
      if (pcm.length > 44 && pcm[0] === 0x52 && pcm[1] === 0x49 && pcm[2] === 0x46 && pcm[3] === 0x46) pcm = pcm.slice(44);

      if (!turn.firstAudio) {
        // Metrics go out before the first chunk so the client can show them the moment audio starts
        turn.firstAudio = Date.now();
        const m = {
          type: "metrics",
          stt: turn.tStt != null ? turn.tStt - turn.t0 : 0,
          llm: turn.tSentence - (turn.tStt ?? turn.t0),
          tts: turn.firstAudio - turn.tSentence,
          server: turn.firstAudio - turn.t0,
        };
        this.send(m);
        this.log.metric("First audio (server)", m.server, m);
      }
      this.send(pcm.buffer);
    });
    this.tts.addEventListener("close", (e) => {
      this.log.info("TTS socket closed", { code: e.code, reason: e.reason });
      if (!this.ended) setTimeout(() => !this.ended && this.connectTts().catch((err) => this.log.error("TTS reconnect failed", err)), 500);
    });
    this.tts.addEventListener("error", (e) => this.log.error("TTS socket error", e.message || e));
  }

  ttsSend(msg) {
    if (this.tts && this.tts.readyState === WebSocket.READY_STATE_OPEN) this.tts.send(JSON.stringify(msg));
  }

  // ---------------------------------------------------------------- Client messages

  async webSocketMessage(ws, message) {
    if (message instanceof ArrayBuffer) return this.pushAudio(new Uint8Array(message));

    let data;
    try { data = JSON.parse(message); } catch { return; }

    switch (data.type) {
      case "interrupt":      // user started talking while the AI was speaking or thinking
        this.cancelTurn();
        break;
      case "speech_start":
        this.utterance++;
        this.inUtterance = true;
        this.resetIdle();
        break;
      case "pause":          // VAD saw silence: start the whole pipeline speculatively
        if (this.inUtterance) this.startTurn(false);
        break;
      case "resume":         // user kept talking: throw the speculative turn away
        if (this.turn && this.turn.utterance === this.utterance && !this.turn.committed) {
          this.cancelTurn();
          this.send({ type: "new_turn" });
        }
        break;
      case "speech_end":     // VAD confirmed the user is done: commit (or start, if no pause came through)
        if (this.turn && this.turn.utterance === this.utterance && !this.turn.cancelled) {
          this.turn.committed = true;
          this.saveTurn(this.turn);
        } else if (this.inUtterance) {
          this.startTurn(true);
        }
        this.endUtterance();
        break;
      case "speech_cancel":  // it was echo of our own voice, not the user
        this.endUtterance();
        break;
    }
  }

  pushAudio(chunk) {
    this.audio.push(chunk);
    this.audioBytes += chunk.length;
    if (!this.inUtterance) {
      while (this.audio.length > 1 && this.audioBytes - this.audio[0].length >= PREROLL_BYTES) {
        this.audioBytes -= this.audio.shift().length;
      }
    }
  }

  endUtterance() {
    this.inUtterance = false;
    this.audio = [];
    this.audioBytes = 0;
  }

  // ---------------------------------------------------------------- Turn pipeline: STT → LLM → TTS

  startTurn(committed, userText = null) {
    this.cancelTurn();
    const turn = {
      id: `t${++this.turnCount}`,
      utterance: this.utterance,
      committed,
      cancelled: false,
      abort: new AbortController(),
      t0: Date.now(),
      user: userText,
      reply: "",
    };
    this.turn = turn;
    this.send({ type: "new_turn" });
    const pcm = userText ? null : concat(this.audio, this.audioBytes);
    this.runTurn(turn, pcm).catch((err) => {
      if (turn.ttsOpen && !turn.cancelled) this.ttsSend({ context_id: turn.id, close_context: {} });
      if (err.name === "AbortError" || turn.cancelled) return;
      this.log.error("Turn failed", err.message || err);
      this.send({ type: "error", message: String(err.message || err) });
    });
  }

  cancelTurn() {
    const turn = this.turn;
    if (!turn) return;
    turn.cancelled = true;
    turn.abort.abort();
    if (turn.ttsOpen) this.ttsSend({ context_id: turn.id, close_context: {} });
    this.turn = null;
  }

  saveTurn(turn) {
    if (turn.cancelled || turn.saved || !turn.committed || !turn.done || !turn.reply) return;
    turn.saved = true;
    this.history.push({ role: "user", content: turn.user }, { role: "assistant", content: turn.reply });
  }

  greet() {
    this.startTurn(true, "(The caller just connected. Greet them in one short, lively sentence, and work in where they're calling from.)");
  }

  async transcribe(pcm, signal) {
    const form = new FormData();
    form.append("file", new Blob([pcmToWav(pcm, MIC_RATE)], { type: "audio/wav" }), "speech.wav");
    form.append("model", STT_MODEL);
    form.append("language", "en");
    form.append("temperature", "0");
    form.append("response_format", "json");
    const r = await fetch(STT_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.env.GROQ_API_KEY}` },
      body: form,
      signal,
    });
    if (!r.ok) throw new Error(`STT ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return ((await r.json()).text || "").trim();
  }

  async runTurn(turn, pcm) {
    const { signal } = turn.abort;

    if (pcm) {
      if (pcm.length < MIC_RATE * 2 * 0.25) return; // under 250 ms: a click, not speech
      turn.user = await this.transcribe(pcm, signal);
      turn.tStt = Date.now();
      if (turn.cancelled) return;
      this.log.metric("STT", turn.tStt - turn.t0, { text: turn.user });
      if (!turn.user) return;
      this.send({ type: "transcript", text: turn.user });
    }

    const messages = [{ role: "system", content: systemPrompt(this.where) }, ...this.history, { role: "user", content: turn.user }];

    // Open the TTS context while the LLM spins up, so the first sentence can go straight in
    this.ttsSend({
      context_id: turn.id,
      create: { voice_id: TTS_VOICE, model_id: TTS_MODEL, audio_config: { audio_encoding: "LINEAR16", sample_rate_hertz: 24000 } },
    });
    turn.ttsOpen = true;

    const res = await fetch(LLM_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.env.CEREBRAS_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: LLM_MODEL, messages, stream: true, max_completion_tokens: 200, temperature: 0.9, reasoning_effort: "none" }),
      signal,
    });
    if (!res.ok) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 200)}`);

    const speak = (text) => {
      text = text.trim();
      if (!text || turn.cancelled) return;
      if (!turn.tSentence) {
        turn.tSentence = Date.now();
        this.log.metric("LLM first sentence", turn.tSentence - (turn.tStt ?? turn.t0));
      }
      this.ttsSend({ context_id: turn.id, send_text: { text, flush_context: {} } });
    };

    // Hand each finished sentence to TTS as soon as it's complete
    let sentence = "";
    const consume = (token) => {
      turn.reply += token;
      sentence += token;
      const m = sentence.match(/^([\s\S]*?[.!?…])\s+([\s\S]*)$/);
      if (m) { speak(m[1]); sentence = m[2]; }
    };
    for await (const token of sseTokens(res.body)) {
      if (turn.cancelled) return;
      consume(token);
    }
    speak(sentence);
    if (turn.cancelled) return;

    this.ttsSend({ context_id: turn.id, close_context: {} });
    turn.reply = turn.reply.trim();
    turn.done = true;
    this.send({ type: "response", text: turn.reply });
    this.log.info("Turn done", { user: turn.user.slice(0, 80), reply: turn.reply.slice(0, 120) });
    this.saveTurn(turn);
  }

  // ---------------------------------------------------------------- Lifecycle

  cleanup() {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.idleTimer);
    this.cancelTurn();
    try { this.tts?.close(); } catch {}
    this.tts = null;
    this.client = null;
  }

  webSocketClose(ws, code, reason) {
    this.log.info("Call ended", { code, reason, turns: this.turnCount });
    this.cleanup();
  }

  webSocketError(ws, error) {
    this.log.error("Client socket error", error);
    this.cleanup();
  }
}
