import { DurableObject } from "cloudflare:workers";
import { Logger } from "./logger.js";
import { CallLog, parsePlatform } from "./call-log.js";
import { systemPrompt, GREETING } from "./persona.js";

// Speech in and out both run on Deepgram's EU endpoint, next to the Durable Object in Western Europe.
// Streaming STT means the transcript is ready ~50 ms after the caller pauses (batch Whisper took ~220 ms).
const DEEPGRAM = "https://api.eu.deepgram.com";
const STT_PARAMS = "model=nova-3&encoding=linear16&sample_rate=16000&interim_results=true&smart_format=true&endpointing=false";
const TTS_MODEL = "flux-elise-en";
const TTS_SPEED = 1.05;                 // slightly faster than default reads more like a real conversation
const TTS_EXPRESSIVITY = 1;             // slightly livelier pitch contour than Elise's flat default (0)

// Primary LLM: Qwen 3.8 27B on Cerebras (low reasoning, steady latency).
// Automatic failover: Groq's Qwen 3.8 27B (same weights/API shape) if Cerebras 429s, 5xxs, or stalls > 6 s.
const LLM_REASONING = "low";
const LLM_PROVIDERS = [
  { name: "cerebras", url: "https://api.cerebras.ai/v1/chat/completions", model: "qwen-3.8-27b", keyEnv: "CEREBRAS_API_KEY", timeoutMs: 6000 },
  { name: "groq", url: "https://api.groq.com/openai/v1/chat/completions", model: "qwen/qwen3.8-27b", keyEnv: "GROQ_API_KEY", timeoutMs: 8000 },
];
const SOCKET_CONNECT_TIMEOUT_MS = 6000;
const MAX_SOCKET_RECONNECTS = 5;
const OLD_TOOL_SUMMARY_CHARS = 600;

// Tools: Perplexity Search API (~200 ms, dated snippets) + native Cloudflare page reader
// (Tier 1: direct Accept: text/markdown, Tier 2: Workers AI toMarkdown() on HTML, Tier 3: r.jina.ai / markdown.new fallback).
const SEARCH_URL = "https://api.perplexity.ai/search";
const SEARCH_RESULTS = 3;
const SEARCH_TOKENS_PER_PAGE = 128;
const DIRECT_FETCH_TIMEOUT_MS = 5000;
const PAGE_READERS = [
  { name: "r.jina.ai", build: (u) => `https://r.jina.ai/${u}`, timeoutMs: 7000 },
  { name: "markdown.new", build: (u) => `https://markdown.new/${u}`, timeoutMs: 7000 },
];
const PAGE_MAX_CHARS = 3500;
const HISTORY_TOOL_MAX_CHARS = 3500; // match PAGE_MAX_CHARS so follow-up turns keep every fact the model just read
const PAGE_HTML_MAX_BYTES = 512 * 1024;
const MAX_TOOL_ROUNDS = 2;

const SEARCH_TOOL = {
  type: "function",
  function: {
    name: "web_search",
    description: "Search the web for current facts: news, weather, scores, prices, places, recent events, or anything you're unsure of.",
    parameters: { type: "object", properties: { query: { type: "string", description: "Short search query" } }, required: ["query"] },
  },
};
const READ_PAGE_TOOL = {
  type: "function",
  function: {
    name: "read_page",
    description: "Read the markdown content of a public webpage URL. Use when the caller mentions a specific website or URL, or asks for details a web_search snippet did not include.",
    parameters: { type: "object", properties: { url: { type: "string", description: "Public http(s) URL to read (e.g. https://nagy.im or a URL from web_search)" } }, required: ["url"] },
  },
};
// Spoken the moment the model decides to search, so the caller isn't left in silence. Hardcoded on purpose:
// the model only returns a tool call here, and asking it for a line first would cost a round trip.
const FILLERS = [
  "Let me look that up.",
  "One sec, I'll check.",
  "Hang on, let me check that.",
  "Hmm, let me check.",
  "Ooh, let me find out.",
  "Checking on that now.",
  "Give me a second to look.",
  "Let me see what's out there.",
  "Let me pull that up.",
  "Quick look, one sec.",
  "I'll find out, hang on.",
  "Let me search that real quick.",
];
const SENTENCE = /^([\s\S]*?(?<!\.)[.!?]["'”’)\]]?)\s+([\s\S]*)$/;   // ". ! ?" + space ends a sentence; "..." doesn't

const MIC_BYTES_PER_SEC = 16000 * 2;    // client sends 16 kHz mono s16le
const TTS_SAMPLE_RATE = 24000;          // Deepgram Flux linear16 PCM
const TTS_SILENCE_THRESHOLD = 250;      // -42 dBFS; Flux dead leading silence peaks at ~16–80, speech at ~15k–28k
const TTS_PREROLL_SAMPLES = 360;        // 15 ms before first audible sample so soft consonants aren't clipped
const TTS_FADE_SAMPLES = 48;            // 2 ms fade-in on trimmed chunks to prevent any click
const PREROLL_SEC = 0.5;                // words up to 500 ms before VAD fired still count, preventing clipped opening words outdoors
const FRAGMENT_HOLD_MS = 1500;          // a too-short fragment ("uh, I'd") still counts if the sentence continues this soon
const FINALIZE_TIMEOUT_MS = 700;
const IDLE_HANGUP_MS = 90_000;          // forgotten tabs stop streaming mic audio
const MAX_CALL_MS = 10 * 60_000;        // a call ends after 10 minutes, to protect API credits
const MAX_LLM_CALLS = 60;               // ...or after 60 LLM calls (speculative drafts and both search passes count)

// Reject non-http(s), loopback, private/link-local IPs, and reader self-loops before fetching a page
function normalizePublicUrl(raw) {
  if (typeof raw !== "string") return null;
  let str = raw.trim();
  if (!str) return null;
  if (!/^https?:\/\//i.test(str)) str = `https://${str}`;
  let u;
  try { u = new URL(str); } catch { return null; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || !host.includes(".") || host.startsWith("[")) return null;
  if (host === "markdown.new" || host === "r.jina.ai") return null;
  if (/\.(local|internal|localhost|home\.arpa)$/.test(host)) return null;
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) {
      return null;
    }
  }
  return u.toString();
}

function isUnusablePage(text) {
  const s = text.trim();
  if (s.length < 80) return true;
  if (/^(error|403 forbidden|404 not found|access denied)\b/i.test(s) && s.length < 400) return true;
  if (/just a moment\.\.\.|enable javascript and cookies to continue|verify you are human/i.test(s) && s.length < 800) return true;
  return false;
}

// Yields content tokens from an OpenAI-style SSE stream and collects tool calls and optional reasoning
async function* sseTokens(body, calls, meta = null) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
        let delta;
        try { delta = JSON.parse(line.slice(6)).choices?.[0]?.delta; } catch { continue; }
        for (const tc of delta?.tool_calls || []) {
          const call = (calls[tc.index ?? 0] ||= { id: "", name: "", args: "" });
          if (tc.id) call.id = tc.id;
          call.name += tc.function?.name || "";
          call.args += tc.function?.arguments || "";
        }
        const thought = delta?.reasoning || delta?.reasoning_content;
        if (thought && meta) meta.reasoning += thought;
        if (delta?.content) yield delta.content;
      }
    }
  } finally {
    reader.cancel().catch(() => {});   // the caller stopped reading early: close the stream
  }
}

// Did the mic just pick up our own voice? True when most words of a short transcript appear in what we last said.
function looksLikeEcho(heard, lastReply) {
  const words = (t) => t.toLowerCase().replace(/[^a-z0-9' ]+/g, " ").split(/\s+/).filter(Boolean);
  const said = new Set(words(lastReply || ""));
  const w = words(heard);
  if (w.length < 3 || w.length > 12 || !said.size) return false; // single words like "okay" are too ambiguous
  return w.filter((x) => said.has(x)).length / w.length >= 0.75;
}

// Strip dead leading digital silence from a turn's opening 24 kHz s16le PCM chunks so speech starts immediately
// and latency metrics reflect first audible voice rather than silent preamble.
function trimLeadingSilence(buffer, turn) {
  const usableBytes = buffer.byteLength & ~1;
  if (usableBytes === 0) return null;
  const samples = new Int16Array(buffer, 0, usableBytes / 2);
  let firstAudible = -1;
  for (let i = 0; i < samples.length; i++) {
    if (samples[i] > TTS_SILENCE_THRESHOLD || samples[i] < -TTS_SILENCE_THRESHOLD) {
      firstAudible = i;
      break;
    }
  }
  if (firstAudible === -1) {
    turn.trimmedSilenceMs += (samples.length / TTS_SAMPLE_RATE) * 1000;
    const keep = Math.min(samples.length, TTS_PREROLL_SAMPLES);
    turn.silentTail = samples.slice(samples.length - keep);
    return null;
  }

  let out;
  if (firstAudible >= TTS_PREROLL_SAMPLES) {
    const start = firstAudible - TTS_PREROLL_SAMPLES;
    turn.trimmedSilenceMs += (start / TTS_SAMPLE_RATE) * 1000;
    out = samples.slice(start);
  } else {
    const tail = turn.silentTail;
    const need = TTS_PREROLL_SAMPLES - firstAudible;
    const take = tail ? Math.min(tail.length, need) : 0;
    if (take > 0) {
      turn.trimmedSilenceMs = Math.max(0, turn.trimmedSilenceMs - (take / TTS_SAMPLE_RATE) * 1000);
      out = new Int16Array(take + samples.length);
      out.set(tail.subarray(tail.length - take), 0);
      out.set(samples, take);
    } else {
      out = samples.slice();
    }
  }
  turn.silentTail = null;
  const fade = Math.min(TTS_FADE_SAMPLES, out.length);
  for (let i = 0; i < fade; i++) out[i] = Math.round((out[i] * i) / fade);
  return out.buffer;
}

// Never pass AbortSignal to a WebSocket upgrade fetch() in workerd — the signal stays bound
// to the upgraded socket's lifetime and kills it with 1006 when the timer fires.
async function openSocket(url, key, timeoutMs = SOCKET_CONNECT_TIMEOUT_MS) {
  let timedOut = false;
  let timer;
  const connect = fetch(url, { headers: { Upgrade: "websocket", Authorization: `Token ${key}` } }).then(async (resp) => {
    if (timedOut) {
      try { resp.webSocket?.accept(); resp.webSocket?.close(); } catch {}
      throw new Error(`WebSocket connect timeout (${timeoutMs}ms)`);
    }
    if (!resp.webSocket) throw new Error(`${resp.status} ${(await resp.text()).slice(0, 160)}`);
    resp.webSocket.accept();
    return resp.webSocket;
  });
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`WebSocket connect timeout (${timeoutMs}ms)`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([connect, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export class VoiceSession extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.callId = ctx.id.toString();
    this.log = new Logger(`VoiceSession:${this.callId.slice(0, 8)}`);
    this.client = null;
    this.ended = false;
    this.history = [];
    this.where = { city: "an unknown city", country: "somewhere", edge: "a nearby", server: "a nearby", localTime: "unknown" };

    // STT: one streaming socket per call. Final words carry timestamps in seconds since the stream began.
    this.stt = null;
    this.sttSentBytes = 0;
    this.words = [];
    this.finalizeWaiters = [];
    this.inUtterance = false;
    this.utterance = 0;
    this.uttStartSec = 0;

    // TTS: one socket per call, replaced after an interruption so stray audio can't leak into the next turn
    this.tts = null;
    this.ttsReady = null;
    this.voiceDown = false;
    this.sttReconnects = 0;
    this.ttsReconnects = 0;

    this.turn = null;
    this.turnCount = 0;
    this.startedAt = Date.now();
    this.callLog = new CallLog(ctx, env.LOGS_DB, this.callId, this.startedAt, this.log);
    // Per-call accounting, logged when the call ends. "dropped" = speculative turns thrown away because the caller kept talking.
    this.stats = { pauses: 0, resumes: 0, used: 0, dropped: 0, interrupted: 0, finalizes: 0, llmCalls: 0, ttsChars: 0, droppedLlmCalls: 0, droppedTtsChars: 0 };
    this.idleTimer = null;
    this.maxCallTimer = null;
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
    const region = h("X-Region", "");
    const tz = h("X-Timezone", "UTC");
    const asnOrg = h("X-Asn-Org", "");
    const referer = h("X-Referer", "");
    // The date matters for search queries: without it the model searched for "2025" results
    try {
      this.where.localTime = new Date().toLocaleString("en-US", { timeZone: tz, weekday: "long", month: "long", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
    } catch {
      this.where.localTime = new Date().toUTCString();
    }
    this.canSearch = !!this.env.PERPLEXITY_API_KEY;
    this.log.setLocation("weur", this.where.edge);

    // Warm the LLM connection and find out which datacenter this object runs in, while the speech sockets open
    fetch("https://api.cerebras.ai/v1/models", { headers: { Authorization: `Bearer ${this.env.CEREBRAS_API_KEY}` } }).catch(() => {});
    const located = fetch("https://1.1.1.1/cdn-cgi/trace")
      .then((r) => r.text())
      .then((t) => { this.where.server = /colo=(\w+)/.exec(t)?.[1] || this.where.server; })
      .catch(() => {});

    await Promise.all([
      this.connectStt().catch((e) => {
        this.log.error("STT connect failed", e.message);
        this.callLog.record("error", { text: `STT connect failed: ${e.message}` });
        this.alert("speech-to-text is down", e.message);
      }),
      this.connectTts(),
      located,
    ]);
    const userAgent = request.headers.get("User-Agent") || "";
    const platform = parsePlatform(userAgent);
    this.log.info("Session started", { callId: this.callId, platform, ...this.where, region, asnOrg, canSearch: this.canSearch });
    this.callLog.start({ platform, ...this.where, region, timezone: tz, asnOrg, referer, userAgent });
    this.resetIdle();
    this.maxCallTimer = setTimeout(() => {
      this.log.info("Max call duration reached");
      this.send({ type: "limit_reached", reason: "duration" });
      this.client?.close(1000, "limit");
      this.cleanup("max_duration");
    }, MAX_CALL_MS);
    this.greet();

    return new Response(null, { status: 101, webSocket: client });
  }

  // Plain objects go out as JSON; audio (ArrayBuffer / typed array) goes out as a binary frame
  send(msg) {
    if (!this.client || this.client.readyState !== WebSocket.READY_STATE_OPEN) return;
    const isJson = msg !== null && typeof msg === "object" && Object.getPrototypeOf(msg) === Object.prototype;
    this.client.send(isJson ? JSON.stringify(msg) : msg);
  }

  // Telegram ping for failures that break the demo; once per kind per call. Optional: needs both secrets.
  alert(kind, detail) {
    (this.alerted ||= new Set());
    if (this.alerted.has(kind)) return;
    this.alerted.add(kind);
    const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: chat } = this.env;
    this.callLog.record("alert", { turnId: this.turn?.id, text: `${kind}: ${detail}` });
    this.callLog.flushSoon();
    if (!token || !chat) return;
    const text = `Relay: ${kind}\n${String(detail).slice(0, 300)}\n${new Date().toISOString()} · caller ${this.where.city}, server ${this.where.server}`;
    fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text }),
    }).catch((e) => this.log.error("Alert failed", e.message));
  }

  resetIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.log.info("Idle hang-up");
      this.send({ type: "idle_hangup" });
      this.client?.close(1000, "idle");
      this.cleanup("idle_hangup");
    }, IDLE_HANGUP_MS);
  }

  // ---------------------------------------------------------------- STT (Deepgram Nova-3, streaming)

  async connectStt() {
    const t0 = Date.now();
    const ws = await openSocket(`${DEEPGRAM}/v1/listen?${STT_PARAMS}`, this.env.DEEPGRAM_API_KEY);
    this.stt = ws;
    this.sttReconnects = 0;
    this.callLog.record("stt_connect", { data: { ms: Date.now() - t0 } });
    this.sttSentBytes = 0;   // word timestamps restart with every new stream
    this.words = [];
    this.uttStartSec = 0;

    ws.addEventListener("message", (event) => {
      let d;
      try { d = JSON.parse(event.data); } catch { return; }
      if (d.type !== "Results") return;
      if (d.is_final) this.words.push(...(d.channel?.alternatives?.[0]?.words || []));
      if (d.from_finalize) this.finalizeWaiters.shift()?.();
    });
    ws.addEventListener("close", (e) => {
      if (ws !== this.stt || this.ended) return;
      this.log.error("STT socket closed", { code: e.code, reason: e.reason });
      this.callLog.record("error", { text: `STT socket closed (${e.code}) ${e.reason || ""}`.trim() });
      this.callLog.flushSoon();
      if (this.sttReconnects >= MAX_SOCKET_RECONNECTS) {
        this.alert("speech-to-text reconnect limit reached", `code ${e.code}`);
        return;
      }
      const delay = 300 * Math.pow(2, this.sttReconnects++);
      setTimeout(() => !this.ended && this.connectStt().catch((err) => { this.log.error("STT reconnect failed", err.message); this.alert("speech-to-text is down", err.message); }), delay);
    });
  }

  pushAudio(chunk) {
    if (this.stt && this.stt.readyState === WebSocket.READY_STATE_OPEN) {
      this.stt.send(chunk);
      this.sttSentBytes += chunk.byteLength;
    }
  }

  streamSec() {
    return this.sttSentBytes / MIC_BYTES_PER_SEC;
  }

  // Ask Deepgram to finalize everything heard so far, then return the words of the current utterance
  async utteranceText() {
    if (this.stt && this.stt.readyState === WebSocket.READY_STATE_OPEN) {
      this.stats.finalizes++;
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          const i = this.finalizeWaiters.indexOf(done);
          if (i > -1) this.finalizeWaiters.splice(i, 1);
          resolve();
        }, FINALIZE_TIMEOUT_MS);
        const done = () => { clearTimeout(timer); resolve(); };
        this.finalizeWaiters.push(done);
        this.stt.send(JSON.stringify({ type: "Finalize" }));
      });
    }
    return this.words
      .filter((w) => w.start >= this.uttStartSec)
      .map((w) => w.punctuated_word || w.word)
      .join(" ")
      .trim();
  }

  // ---------------------------------------------------------------- TTS (Deepgram Flux TTS, streaming)

  connectTts() {
    const t0 = Date.now();
    const url = `${DEEPGRAM}/v2/speak?model=${TTS_MODEL}&encoding=linear16&sample_rate=24000&speed=${TTS_SPEED}&expressivity=${TTS_EXPRESSIVITY}`;
    const ready = openSocket(url, this.env.DEEPGRAM_API_KEY).then((ws) => {
      if (this.ended) { try { ws.close(); } catch {} return null; }
      const connectMs = Date.now() - t0;
      this.tts = ws;
      this.ttsReconnects = 0;
      this.log.metric("TTS connect", connectMs);
      this.callLog.record("tts_connect", { data: { ms: connectMs } });
      this.setVoiceDown(false);
      ws.addEventListener("message", (event) => this.onTtsMessage(ws, event));
      ws.addEventListener("close", (e) => {
        if (ws !== this.tts || this.ended) return;
        this.log.error("TTS socket closed", { code: e.code, reason: e.reason });
        this.callLog.record("error", { text: `TTS socket closed (${e.code}) ${e.reason || ""}`.trim() });
        this.callLog.flushSoon();
        this.tts = null;
        if (this.ttsReconnects >= MAX_SOCKET_RECONNECTS) {
          this.setVoiceDown(true, `TTS closed (${e.code})`);
          return;
        }
        const delay = 200 * Math.pow(2, this.ttsReconnects++);
        setTimeout(() => !this.ended && !this.tts && this.connectTts(), delay);
      });
      return ws;
    }).catch((err) => {
      this.log.error("TTS connect failed", err.message);
      this.callLog.record("error", { text: `TTS connect failed: ${err.message}` });
      this.callLog.flushSoon();
      this.setVoiceDown(true, err.message);
      return null;
    });
    this.ttsReady = ready;
    return ready;
  }

  async onTtsMessage(ws, event) {
    if (event.data instanceof Blob) event = { data: await event.data.arrayBuffer() };
    const turn = this.turn;
    if (typeof event.data === "string") {
      let d;
      try { d = JSON.parse(event.data); } catch { return; }
      // One SpeechMetadata per Flush, sent when that speech's audio is complete
      if (d.type === "SpeechMetadata" && turn?.ttsSocket === ws) {
        turn.speechesDone++;
        this.maybeRotateTts(turn);
      }
      if (d.type === "Error") {
        this.log.error("TTS error", d);
        this.callLog.record("error", { turnId: turn?.id, text: `TTS error: ${d.description || d.message || JSON.stringify(d)}` });
        this.callLog.flushSoon();
        this.setVoiceDown(true, d.description || d.message || "TTS error");
      }
      return;
    }
    if (ws !== this.tts || !turn || turn.ttsSocket !== ws || turn.cancelled) return;

    let audio = event.data;
    if (!turn.voiceStarted) {
      audio = trimLeadingSilence(audio, turn);
      if (!audio) return; // dead leading silence: drop before starting metrics or playback
      turn.voiceStarted = true;
    }

    if (!turn.firstAudio) {
      // Metrics go out right before the first audible chunk so the HUD matches what the caller hears
      turn.firstAudio = Date.now();
      const m = {
        type: "metrics",
        stt: turn.tStt != null ? turn.tStt - turn.t0 : 0,
        llm: turn.tFirstText - (turn.tStt ?? turn.t0),
        tts: turn.firstAudio - turn.tFirstText,
        server: turn.firstAudio - turn.t0,
      };
      const trimmedMs = Math.round(turn.trimmedSilenceMs);
      this.send(m);
      this.log.metric("First audio (server)", m.server, trimmedMs ? { ...m, trimmedMs } : m);
      this.callLog.record("first_audio_server", { turnId: turn.id, data: trimmedMs ? { ...m, trimmedMs } : m });
    }
    this.send(audio);
  }

  // Deepgram Flux accumulates multi-second leading silence when a socket is reused across multiple turns.
  // Once a turn's final Flush finishes, close that socket and pre-warm a fresh one while the caller talks.
  maybeRotateTts(turn) {
    if (!turn || turn.cancelled || !turn.done || turn.flushes === 0) return;
    if (turn.speechesDone < turn.flushes) return;
    if (!turn.ttsSocket || turn.ttsSocket !== this.tts || this.ended) return;
    const old = this.tts;
    this.tts = null;
    try { old.close(); } catch {}
    this.connectTts();
  }

  // Tell the browser when the voice is unavailable so it can fall back to captions instead of going silent
  setVoiceDown(down, reason = "") {
    if (down === this.voiceDown) return;
    this.voiceDown = down;
    this.send({ type: down ? "voice_down" : "voice_up", reason });
    this.callLog.record(down ? "voice_down" : "voice_up", { turnId: this.turn?.id, text: reason || null });
    this.callLog.flushSoon();
    if (down) {
      this.log.error("Voice offline", { reason });
      this.alert("voice is offline", reason);
    }
  }

  // ---------------------------------------------------------------- Client messages

  async webSocketMessage(ws, message) {
    if (message instanceof ArrayBuffer) return this.pushAudio(message);

    let data;
    try { data = JSON.parse(message); } catch { return; }

    switch (data.type) {
      case "interrupt":      // user started talking while the AI was speaking or thinking
        this.callLog.record("client_interrupt", { turnId: this.turn?.id });
        this.cancelTurn();
        break;
      case "speech_start": {
        this.utterance++;
        this.echoRisk = !!data.echoRisk;
        this.inUtterance = true;
        this.callLog.record("speech_start", { data: { utterance: this.utterance, echoRisk: this.echoRisk } });
        // A misfired fragment just before this still belongs to the sentence
        const resumesFragment = this.holdUntil > Date.now() && this.heldStartSec != null;
        this.uttStartSec = resumesFragment ? this.heldStartSec : Math.max(0, this.streamSec() - PREROLL_SEC);
        this.heldStartSec = null;
        this.words = this.words.filter((w) => w.end > this.uttStartSec - 5);
        this.resetIdle();
        break;
      }
      case "pause":          // VAD saw silence: start the whole pipeline speculatively
        this.stats.pauses++;
        this.callLog.record("pause", { data: { utterance: this.utterance } });
        if (this.inUtterance) this.startTurn(false);
        break;
      case "resume":         // user kept talking: throw the speculative turn away
        this.stats.resumes++;
        this.callLog.record("resume", { turnId: this.turn?.id, data: { utterance: this.utterance } });
        if (this.turn && this.turn.utterance === this.utterance && !this.turn.committed) {
          this.cancelTurn();
          this.send({ type: "new_turn", cancelled: true });
        }
        break;
      case "speech_end":     // VAD confirmed the user is done: commit (or start, if no pause came through)
        this.callLog.record("speech_end", { turnId: this.turn?.id, data: { utterance: this.utterance } });
        if (this.turn && this.turn.utterance === this.utterance && !this.turn.cancelled) {
          this.turn.committed = true;
          this.saveTurn(this.turn);
        } else if (this.inUtterance) {
          this.startTurn(true);
        }
        this.inUtterance = false;
        break;
      case "speech_cancel":  // too short to be speech, or our own voice echoing back
        this.log.info("Speech discarded", { reason: data.reason });
        this.callLog.record("speech_cancel", { data: { reason: data.reason, utterance: this.utterance } });
        this.inUtterance = false;
        if (data.reason === "misfire") {
          this.heldStartSec = this.uttStartSec;
          this.holdUntil = Date.now() + FRAGMENT_HOLD_MS;
          if (!this.echoRisk) this.answerFragment();
        }
        break;
      case "latency":        // what the caller's screen showed for the last turn
        this.log.metric("Caller heard first audio", data.ms, { turn: this.turn?.id });
        this.callLog.record("caller_latency", { turnId: this.turn?.id, data: { ms: data.ms } });
        this.callLog.flushSoon();
        break;
      case "client_info": {
        const { type: _t, ...info } = data;
        this.callLog.setClientInfo(info);
        break;
      }
      case "cc_toggle":
        this.callLog.record("cc_toggle", { data: { on: !!data.on } });
        break;
    }
  }

  // ---------------------------------------------------------------- Turn pipeline: STT → LLM → TTS

  // A soft or choppy sentence can reach the VAD as bursts too short to count as speech.
  // If Deepgram heard actual words in them, answer anyway instead of going silent.
  async answerFragment() {
    const utterance = this.utterance;
    const t0 = Date.now();
    const text = await this.utteranceText();
    if (utterance !== this.utterance || this.inUtterance) return;   // they kept talking; the next turn includes these words
    if (text.split(/\s+/).filter(Boolean).length < 2) return;      // a lone "yeah" or a cough
    this.log.info("Answering speech the VAD discarded", { text });
    this.callLog.record("fragment_answered", { text });
    this.startTurn(true, { heard: text, t0 });
  }

  // prompt: an instruction instead of caller speech (the greeting). heard: caller speech already transcribed.
  startTurn(committed, { prompt = null, heard = null, t0 = Date.now() } = {}) {
    if (this.stats.llmCalls >= MAX_LLM_CALLS) {
      this.log.info("Max LLM calls reached");
      this.send({ type: "limit_reached", reason: "turns" });
      this.client?.close(1000, "limit");
      this.cleanup("max_llm_calls");
      return;
    }
    this.cancelTurn();
    const turn = {
      id: `t${++this.turnCount}`,
      utterance: this.utterance,
      echoRisk: !prompt && !heard && this.echoRisk,
      committed,
      cancelled: false,
      abort: new AbortController(),
      t0,
      user: prompt,
      heard,
      reply: "",
      finalText: "",
      toolTrace: [],
      reasoning: "",
      ttsChars: 0,
      flushes: 0,
      speechesDone: 0,
      voiceStarted: false,
      silentTail: null,
      trimmedSilenceMs: 0,
    };
    this.turn = turn;
    this.send({ type: "new_turn", fragment: !!heard });
    this.runTurn(turn).catch((err) => {
      if (err.name === "AbortError" || turn.cancelled) return;
      this.log.error("Turn failed", err.message || err);
      this.callLog.record("error", { turnId: turn.id, text: `Turn failed: ${err.message || err}` });
      this.callLog.flushSoon();
      this.alert("a reply failed", err.message || err);
      this.send({ type: "error", message: String(err.message || err) });
    });
  }

  cancelTurn() {
    const turn = this.turn;
    if (!turn) return;
    if (!turn.saved) {
      const stage = turn.tFirstText ? "speaking" : turn.llmCalled ? "llm" : "stt";
      if (!turn.committed) {
        this.stats.dropped++;
        this.stats.droppedLlmCalls += turn.llmCalled ? 1 : 0;
        this.stats.droppedTtsChars += turn.ttsChars;
        this.log.info("Turn dropped (caller kept talking)", { id: turn.id, stage, ttsChars: turn.ttsChars, user: turn.user, reply: turn.reply });
        this.callLog.record("turn_dropped", {
          turnId: turn.id,
          text: turn.reply || null,
          data: { stage, ttsChars: turn.ttsChars, user: turn.user, reply: turn.reply, tools: turn.tools },
        });
        this.callLog.flushSoon();
      } else if (!turn.done) {
        this.stats.interrupted++;
        this.log.info("Turn interrupted", { id: turn.id, stage, ttsChars: turn.ttsChars, user: turn.user, reply: turn.reply });
        this.callLog.record("turn_interrupted", {
          turnId: turn.id,
          text: turn.reply || null,
          data: { stage, ttsChars: turn.ttsChars, user: turn.user, reply: turn.reply, tools: turn.tools },
        });
        this.callLog.flushSoon();
      }
    }
    turn.cancelled = true;
    turn.abort.abort();
    // Voice still being generated (or text waiting for a Flush): stop it and start the next turn on a fresh socket
    const voiceBusy = turn.ttsChars > 0 && !(turn.done && turn.speechesDone >= turn.flushes);
    if (voiceBusy && turn.ttsSocket === this.tts) {
      const old = this.tts;
      this.tts = null;
      try { old.send(JSON.stringify({ type: "Interrupt" })); old.close(); } catch {}
      this.connectTts();
    }
    this.turn = null;
  }

  saveTurn(turn) {
    if (turn.cancelled || turn.saved || !turn.committed || !turn.done || !turn.reply) return;
    turn.saved = true;
    this.stats.used++;
    this.lastReply = turn.reply;
    if (turn.toolTrace?.length) {
      this.history.push(
        { role: "user", content: turn.user },
        ...turn.toolTrace,
        { role: "assistant", content: turn.finalText || turn.reply },
      );
    } else {
      this.history.push({ role: "user", content: turn.user }, { role: "assistant", content: turn.reply });
    }
    this.callLog.record("turn_saved", {
      turnId: turn.id,
      text: turn.reply,
      data: { user: turn.user, reply: turn.reply, toolMessages: turn.toolTrace?.length || 0 },
    });
    this.callLog.checkpoint({
      durationSec: Math.round((Date.now() - this.startedAt) / 1000),
      turns: this.turnCount,
      stats: this.stats,
    });
    this.callLog.flushSoon();
  }

  greet() {
    this.startTurn(true, { prompt: GREETING });
  }

  async runTurn(turn) {
    const { signal } = turn.abort;

    if (turn.user == null) {
      turn.user = turn.heard ?? await this.utteranceText();
      turn.tStt = Date.now();
      if (turn.cancelled) return;
      const sttMs = turn.tStt - turn.t0;
      this.log.metric("STT", sttMs, { text: turn.user });
      this.callLog.record("stt", { turnId: turn.id, text: turn.user, data: { ms: sttMs, fromFragment: !!turn.heard } });
      if (!turn.user) return;
      if (turn.echoRisk && looksLikeEcho(turn.user, this.lastReply)) {
        this.log.info("Ignored echo of our own voice", { heard: turn.user });
        this.callLog.record("echo_ignored", { turnId: turn.id, text: turn.user, data: { lastReply: this.lastReply } });
        this.callLog.flushSoon();
        return;
      }
      this.send({ type: "transcript", text: turn.user });
    } else {
      this.callLog.record("prompt", { turnId: turn.id, text: turn.user });
    }

    const tools = this.canSearch ? [SEARCH_TOOL, READ_PAGE_TOOL] : [READ_PAGE_TOOL];
    // Keep the last 4 tool results untruncated (zero self-gaslighting on follow-ups), compact older ones for speed
    const toolIdxs = [];
    this.history.forEach((m, idx) => { if (m.role === "tool") toolIdxs.push(idx); });
    const compactBefore = toolIdxs.length > 4 ? toolIdxs[toolIdxs.length - 4] : -1;
    const llmHistory = this.history.map((m, idx) =>
      m.role === "tool" && idx < compactBefore && typeof m.content === "string" && m.content.length > OLD_TOOL_SUMMARY_CHARS
        ? { ...m, content: `${m.content.slice(0, OLD_TOOL_SUMMARY_CHARS)}…` }
        : m,
    );
    const messages = [{ role: "system", content: systemPrompt(this.where, { canSearch: this.canSearch }) }, ...llmHistory, { role: "user", content: turn.user }];
    const ask = async (extra = {}) => {
      turn.llmCalled = true;
      this.stats.llmCalls++;
      const available = LLM_PROVIDERS.filter((p) => this.env[p.keyEnv]);
      let lastErr = null;
      for (let i = 0; i < available.length; i++) {
        const p = available[i];
        try {
          const reqSignal = AbortSignal.any([signal, AbortSignal.timeout(p.timeoutMs)]);
          const res = await fetch(p.url, {
            method: "POST",
            headers: { Authorization: `Bearer ${this.env[p.keyEnv]}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              model: p.model, messages, stream: true, temperature: 0.9, reasoning_effort: LLM_REASONING,
              tools, ...extra,
            }),
            signal: reqSignal,
          });
          if (!res.ok) throw new Error(`${p.name} ${res.status}: ${(await res.text()).slice(0, 200)}`);
          if (i > 0) {
            this.log.info("LLM failover succeeded", { provider: p.name, reason: lastErr?.message });
            this.callLog.record("llm_failover", { turnId: turn.id, text: `${available[0].name} -> ${p.name}`, data: { reason: lastErr?.message } });
            this.callLog.flushSoon();
          }
          return res;
        } catch (err) {
          if (signal.aborted) throw err;
          lastErr = err;
          this.log.error("LLM provider failed", { provider: p.name, error: err.message });
          if (i < available.length - 1) {
            this.alert(`LLM failover (${p.name} -> ${available[i + 1].name})`, err.message);
          }
        }
      }
      throw lastErr || new Error("No LLM provider configured");
    };
    const first = await ask();

    const tts = await this.ttsReady;
    if (turn.cancelled) return;
    turn.ttsSocket = tts;
    const toVoice = (msg) => { if (tts && tts.readyState === WebSocket.READY_STATE_OPEN) tts.send(JSON.stringify(msg)); };
    // Whole sentences go to the voice: token-by-token input made Flux guess the intonation mid-sentence
    let unflushed = false;
    const speak = (text) => {
      text = text.replace(/\s+/g, " ").trim();
      if (!text || turn.cancelled) return;
      const clean = text;
      if (!turn.tFirstText) {
        turn.tFirstText = Date.now();
        const llmMs = turn.tFirstText - (turn.tStt ?? turn.t0);
        this.log.metric("LLM first sentence", llmMs);
        this.callLog.record("llm_first_sentence", { turnId: turn.id, data: { ms: llmMs } });
      } else {
        text = " " + text;
      }
      turn.ttsChars += text.length;
      this.stats.ttsChars += text.length;
      unflushed = true;
      this.callLog.record("tts_sentence", { turnId: turn.id, text: clean });
      toVoice({ type: "Speak", text });
    };
    // Flux holds text until a Flush; each Flush gets one SpeechMetadata back when its audio is done
    const flush = () => {
      if (!unflushed || turn.cancelled) return;
      unflushed = false;
      turn.flushes++;
      toVoice({ type: "Flush" });
    };

    // Streams one LLM response into the voice, a sentence at a time. Returns its tool calls, text, and reasoning.
    let pending = "";
    const stream = async (res) => {
      const calls = [];
      const meta = { reasoning: "" };
      let raw = "";
      let text = "";
      let started = false;
      for await (let token of sseTokens(res.body, calls, meta)) {
        if (turn.cancelled) break;
        // Reasoning normally arrives in a separate field; drop it if it ever leaks into the text
        raw += token;
        if (raw.trimStart().startsWith("<think>")) {
          const end = raw.indexOf("</think>");
          if (end === -1) continue;
          meta.reasoning += raw.slice(raw.indexOf("<think>") + 7, end);
          token = raw = raw.slice(end + 8);
        }
        if (!started) {
          token = token.trimStart();
          if (!token) continue;
          started = true;
          if (turn.reply) {                       // second pass after a tool call: join with a single space
            turn.reply = turn.reply.trimEnd();
            token = " " + token;
          }
        }
        turn.reply += token;
        text += token;
        pending += token;
        // A tool call written out as text instead of a real call: never read it aloud
        const leak = pending.indexOf("<tool_call");
        if (leak > -1) {
          const trim = pending.length - leak;
          turn.reply = turn.reply.slice(0, turn.reply.length - trim);
          text = text.slice(0, Math.max(0, text.length - trim));
          pending = pending.slice(0, leak);
          break;
        }
        let m;
        while ((m = pending.match(SENTENCE))) {
          speak(m[1]);
          pending = m[2];
        }
      }
      if (meta.reasoning.trim()) {
        turn.reasoning = turn.reasoning ? `${turn.reasoning}\n---\n${meta.reasoning.trim()}` : meta.reasoning.trim();
      }
      return { calls, text: text.trim(), reasoning: meta.reasoning.trim() };
    };

    let pass = await stream(first);
    if (!turn.cancelled && !turn.reply && !pass.calls.length) {
      this.log.error("LLM returned an empty reply, asking again", { id: turn.id });
      this.callLog.record("llm_empty_retry", { turnId: turn.id });
      pass = await stream(await ask());
    }
    if (turn.cancelled) return;

    for (let round = 0; round < MAX_TOOL_ROUNDS && pass.calls.length; round++) {
      // Say something right away (unless the model already did), then run the tool while it plays
      let assistantText = pass.text;
      if (!turn.reply) {
        const options = FILLERS.filter((f) => f !== this.lastFiller);   // never the same line twice in a row
        turn.reply = pending = assistantText = this.lastFiller = options[Math.floor(Math.random() * options.length)];
        this.callLog.record("tool_filler", { turnId: turn.id, text: assistantText });
      }
      speak(pending);
      pending = "";
      flush();
      for (const c of pass.calls) {
        this.callLog.record("tool_call", { turnId: turn.id, text: c.name, data: { round, id: c.id, name: c.name, args: c.args } });
      }
      const results = await Promise.all(pass.calls.map((call) => this.runTool(call, signal, turn.id)));
      if (turn.cancelled) return;
      turn.tools = [...(turn.tools || []), ...pass.calls.map((c) => `${c.name}:${c.args}`)];
      const toolCalls = pass.calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.args } }));
      const toolMsgs = pass.calls.map((c, i) => ({ role: "tool", tool_call_id: c.id, content: results[i] }));
      messages.push({ role: "assistant", content: assistantText, tool_calls: toolCalls }, ...toolMsgs);
      turn.toolTrace.push(
        { role: "assistant", content: assistantText, tool_calls: toolCalls },
        ...pass.calls.map((c, i) => ({ role: "tool", tool_call_id: c.id, content: String(results[i] || "").slice(0, HISTORY_TOOL_MAX_CHARS) })),
      );
      const isLastRound = round === MAX_TOOL_ROUNDS - 1;
      pass = await stream(await ask(isLastRound ? { tool_choice: "none" } : {}));
      if (!turn.cancelled && !pass.text && !pass.calls.length) {
        this.log.error("LLM returned an empty post-tool reply, asking again", { id: turn.id, round });
        this.callLog.record("llm_empty_retry", { turnId: turn.id, data: { round, postTool: true } });
        pass = await stream(await ask({ tool_choice: "none" }));
      }
      if (turn.cancelled) return;
      if (!pass.text && !pass.calls.length) {
        const fallback = "Looks like that didn't come back cleanly — want me to try another way?";
        turn.reply = `${turn.reply.trimEnd()} ${fallback}`;
        pass.text = fallback;
        speak(fallback);
      }
    }
    speak(pending);
    flush();

    turn.finalText = pass.text;
    turn.reply = turn.reply.trim();
    if (!turn.reply) {
      this.log.error("LLM returned an empty reply", { id: turn.id });
      this.callLog.record("error", { turnId: turn.id, text: "LLM returned an empty reply" });
    }
    turn.done = true;
    this.maybeRotateTts(turn);
    this.send({ type: "response", text: turn.reply });
    this.log.info("Turn done", { id: turn.id, speculative: !turn.committed, user: turn.user, reply: turn.reply, tools: turn.tools });
    this.callLog.record("turn_done", {
      turnId: turn.id,
      text: turn.reply,
      data: {
        speculative: !turn.committed,
        user: turn.user,
        reply: turn.reply,
        reasoning: turn.reasoning || undefined,
        tools: turn.tools,
        ttsChars: turn.ttsChars,
      },
    });
    this.callLog.flushSoon();
    this.saveTurn(turn);
  }

  runTool(call, signal, turnId) {
    if (call.name === "web_search") return this.webSearch(call, signal, turnId);
    if (call.name === "read_page") return this.readPage(call, signal, turnId);
    return Promise.resolve("Unknown tool.");
  }

  // Perplexity Search, kept tight: top three results, short snippets + URLs for optional read_page follow-up
  async webSearch(call, signal, turnId) {
    if (!this.canSearch) return "Web search is unavailable right now.";
    let query = "";
    try { query = JSON.parse(call.args).query || ""; } catch {}
    if (!query) return "Invalid search request.";
    const t = Date.now();
    try {
      const res = await fetch(SEARCH_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.env.PERPLEXITY_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ query, max_results: SEARCH_RESULTS, max_tokens_per_page: SEARCH_TOKENS_PER_PAGE }),
        signal,
      });
      if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 160)}`);
      const { results = [] } = await res.json();
      const ms = Date.now() - t;
      const formatted = results
        .map((r) => `${r.title} (${r.date || "undated"})${r.url ? ` [${r.url}]` : ""}: ${String(r.snippet || "").replace(/\s+/g, " ").slice(0, 500)}`)
        .join("\n") || "No results.";
      this.log.metric("Web search", ms, { query, results: results.length });
      this.callLog.record("tool_result", {
        turnId,
        text: formatted,
        data: { name: "web_search", query, ms, resultsCount: results.length },
      });
      this.callLog.flushSoon();
      return formatted;
    } catch (err) {
      if (err.name === "AbortError") throw err;
      this.log.error("Web search failed", err.message);
      this.callLog.record("tool_error", { turnId, text: err.message, data: { name: "web_search", query } });
      this.callLog.flushSoon();
      this.alert("web search failed", err.message);
      return "The search failed. Tell the caller you couldn't look it up right now.";
    }
  }

  // Full-page reader:
  //   Tier 1: direct fetch with Accept: text/markdown (native markdown sites, 0 proxy overhead, no shared-IP 429s)
  //   Tier 2: Cloudflare Workers AI env.AI.toMarkdown() on fetched HTML (free, native on our Worker)
  //   Tier 3: r.jina.ai -> markdown.new fallback for JS-only shells or blocked HTML
  async readPage(call, signal, turnId) {
    let rawUrl = "";
    try { rawUrl = JSON.parse(call.args).url || ""; } catch {}
    const targetUrl = normalizePublicUrl(rawUrl);
    if (!targetUrl) {
      this.callLog.record("tool_error", { turnId, text: "Invalid or non-public URL", data: { name: "read_page", rawUrl } });
      return "Invalid or non-public URL.";
    }
    const t = Date.now();
    const errors = [];
    const finish = (reader, text) => {
      const cleaned = text.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, PAGE_MAX_CHARS);
      const ms = Date.now() - t;
      this.log.metric("Read page", ms, { url: targetUrl, reader, chars: cleaned.length });
      this.callLog.record("tool_result", {
        turnId,
        text: cleaned,
        data: { name: "read_page", url: targetUrl, reader, ms, chars: cleaned.length, fallbackErrors: errors.length ? errors : undefined },
      });
      this.callLog.flushSoon();
      return cleaned;
    };

    // Tier 1 & 2: direct fetch (+ Workers AI toMarkdown for HTML)
    try {
      const reqSignal = AbortSignal.any([signal, AbortSignal.timeout(DIRECT_FETCH_TIMEOUT_MS)]);
      const res = await fetch(targetUrl, {
        headers: {
          Accept: "text/markdown, text/html;q=0.9, text/plain;q=0.8, */*;q=0.1",
          "User-Agent": "Mozilla/5.0 (compatible; Relay/1.0; +https://relay.nagy.im)",
        },
        redirect: "follow",
        signal: reqSignal,
      });
      if (res.url && !normalizePublicUrl(res.url)) {
        errors.push("direct:blocked-redirect");
      } else if (!res.ok) {
        errors.push(`direct:${res.status}`);
      } else {
        const ct = (res.headers.get("content-type") || "").toLowerCase();
        const body = (await res.text()).slice(0, PAGE_HTML_MAX_BYTES);
        if (ct.includes("text/markdown") || ct.includes("text/plain")) {
          if (!isUnusablePage(body)) return finish("direct-markdown", body);
          errors.push("direct-markdown:unusable");
        } else if (this.env.AI && (ct.includes("text/html") || ct.includes("application/xhtml") || !ct)) {
          try {
            const converted = await this.env.AI.toMarkdown([
              { name: "page.html", blob: new Blob([body], { type: "text/html" }) },
            ]);
            const md = converted?.[0]?.data || "";
            if (!isUnusablePage(md)) return finish("cf-ai-toMarkdown", md);
            errors.push("cf-ai-toMarkdown:unusable");
          } catch (err) {
            if (signal.aborted) throw err;
            errors.push(`cf-ai-toMarkdown:${err.message}`);
          }
        } else {
          errors.push(`direct:unsupported-ct(${ct.split(";")[0]})`);
        }
      }
    } catch (err) {
      if (signal.aborted) throw err;
      errors.push(`direct:${err.name === "TimeoutError" ? "timeout" : err.message}`);
    }

    // Tier 3: external reader fallbacks (for JS-rendered SPAs or direct bot blocks)
    for (const reader of PAGE_READERS) {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      try {
        const reqSignal = AbortSignal.any([signal, AbortSignal.timeout(reader.timeoutMs)]);
        const res = await fetch(reader.build(targetUrl), {
          headers: { Accept: "text/markdown, text/plain;q=0.9, */*;q=0.1" },
          signal: reqSignal,
        });
        if (!res.ok) {
          errors.push(`${reader.name}:${res.status}`);
          continue;
        }
        const text = await res.text();
        if (isUnusablePage(text)) {
          errors.push(`${reader.name}:unusable`);
          continue;
        }
        return finish(reader.name, text);
      } catch (err) {
        if (signal.aborted) throw err;
        errors.push(`${reader.name}:${err.name === "TimeoutError" ? "timeout" : err.message}`);
      }
    }
    this.log.error("Read page failed", { url: targetUrl, errors });
    this.callLog.record("tool_error", { turnId, text: errors.join(", "), data: { name: "read_page", url: targetUrl, errors } });
    this.callLog.flushSoon();
    return `Couldn't read that page (${errors.join(", ")}). Tell the caller plainly and offer a web search instead.`;
  }

  // ---------------------------------------------------------------- Lifecycle

  cleanup(endReason = "client_close") {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.idleTimer);
    clearTimeout(this.maxCallTimer);
    this.cancelTurn();
    const durationSec = Math.round((Date.now() - this.startedAt) / 1000);
    this.log.info("Call summary", { callId: this.callId, endReason, seconds: durationSec, turns: this.turnCount, ...this.stats });
    this.callLog.finish({ endReason, durationSec, turns: this.turnCount, stats: this.stats, history: this.history });
    for (const ws of [this.tts, this.stt]) {
      try { ws?.close(); } catch {}
    }
    this.tts = null;
    this.stt = null;
    this.client = null;
  }

  webSocketClose(ws, code, reason) {
    this.callLog.record("ws_close", { data: { code, reason } });
    this.cleanup("client_close");
  }

  webSocketError(ws, error) {
    this.log.error("Client socket error", error);
    this.callLog.record("error", { text: `Client socket error: ${error?.message || String(error)}` });
    this.cleanup("ws_error");
  }
}
