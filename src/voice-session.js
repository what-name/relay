import { DurableObject } from "cloudflare:workers";
import { Logger } from "./logger.js";
import { systemPrompt, GREETING } from "./persona.js";

// Speech in and out both run on Deepgram's EU endpoint, next to the Durable Object in Western Europe.
// Streaming STT means the transcript is ready ~50 ms after the caller pauses (batch Whisper took ~220 ms).
const DEEPGRAM = "https://api.eu.deepgram.com";
const STT_PARAMS = "model=nova-3&encoding=linear16&sample_rate=16000&interim_results=true&smart_format=true&endpointing=false";
const TTS_MODEL = "flux-elise-en";
const TTS_SPEED = 1.05;                 // slightly faster than default reads more like a real conversation

// Qwen 3.8 27B on Cerebras with a short reasoning pass. With reasoning fully off, Qwen 3.8 returned
// empty replies on most turns (on Cerebras and Groq alike). "low" costs ~100 ms; "medium" was no more accurate
// in testing and sometimes ignored the persona's search rules. No output cap: reasoning counts toward it, and
// an 800-token cap cut the model off mid-thought (an empty reply) on about 1 in 24 turns.
const LLM_URL = "https://api.cerebras.ai/v1/chat/completions";
const LLM_MODEL = "qwen-3.8-27b";
const LLM_REASONING = "low";

// One tool: web search. Perplexity's Search API answered in 260–470 ms with fresh, dated results.
// Three results with short snippets keep the second LLM pass fast (~1.5k characters of context).
const SEARCH_URL = "https://api.perplexity.ai/search";
const SEARCH_RESULTS = 3;
const SEARCH_TOKENS_PER_PAGE = 128;
const TOOLS = [{
  type: "function",
  function: {
    name: "web_search",
    description: "Search the web for current facts: news, weather, scores, prices, recent events, or anything you're unsure of.",
    parameters: { type: "object", properties: { query: { type: "string", description: "Short search query" } }, required: ["query"] },
  },
}];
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
const PREROLL_SEC = 0.3;                // words up to 300 ms before VAD fired still count, so the first word survives
const FRAGMENT_HOLD_MS = 1500;          // a too-short fragment ("uh, I'd") still counts if the sentence continues this soon
const FINALIZE_TIMEOUT_MS = 700;
const IDLE_HANGUP_MS = 90_000;          // forgotten tabs stop streaming mic audio
const MAX_CALL_MS = 10 * 60_000;        // a call ends after 10 minutes, to protect API credits
const MAX_LLM_CALLS = 60;               // ...or after 60 LLM calls (speculative drafts and both search passes count)

// Yields content tokens from an OpenAI-style SSE stream and collects any tool calls into `calls`
async function* sseTokens(body, calls) {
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

async function openSocket(url, key) {
  const resp = await fetch(url, { headers: { Upgrade: "websocket", Authorization: `Token ${key}` } });
  if (!resp.webSocket) throw new Error(`${resp.status} ${(await resp.text()).slice(0, 160)}`);
  resp.webSocket.accept();
  return resp.webSocket;
}

export class VoiceSession extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.log = new Logger("VoiceSession");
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

    this.turn = null;
    this.turnCount = 0;
    this.startedAt = Date.now();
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
    const tz = h("X-Timezone", "UTC");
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
      this.connectStt().catch((e) => { this.log.error("STT connect failed", e.message); this.alert("speech-to-text is down", e.message); }),
      this.connectTts(),
      located,
    ]);
    this.log.info("Session started", this.where);
    this.resetIdle();
    this.maxCallTimer = setTimeout(() => {
      this.log.info("Max call duration reached");
      this.send({ type: "limit_reached", reason: "duration" });
      this.client?.close(1000, "limit");
      this.cleanup();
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
      this.cleanup();
    }, IDLE_HANGUP_MS);
  }

  // ---------------------------------------------------------------- STT (Deepgram Nova-3, streaming)

  async connectStt() {
    const ws = await openSocket(`${DEEPGRAM}/v1/listen?${STT_PARAMS}`, this.env.DEEPGRAM_API_KEY);
    this.stt = ws;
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
      setTimeout(() => !this.ended && this.connectStt().catch((err) => { this.log.error("STT reconnect failed", err.message); this.alert("speech-to-text is down", err.message); }), 300);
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
    const url = `${DEEPGRAM}/v2/speak?model=${TTS_MODEL}&encoding=linear16&sample_rate=24000&speed=${TTS_SPEED}`;
    const ready = openSocket(url, this.env.DEEPGRAM_API_KEY).then((ws) => {
      if (this.ended) { try { ws.close(); } catch {} return null; }
      this.tts = ws;
      this.setVoiceDown(false);
      ws.addEventListener("message", (event) => this.onTtsMessage(ws, event));
      ws.addEventListener("close", (e) => {
        if (ws !== this.tts || this.ended) return;
        this.log.error("TTS socket closed", { code: e.code, reason: e.reason });
        this.tts = null;
        this.connectTts();
      });
      return ws;
    }).catch((err) => {
      this.log.error("TTS connect failed", err.message);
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
      if (d.type === "SpeechMetadata" && turn?.ttsSocket === ws) turn.speechesDone++;
      if (d.type === "Error") {
        this.log.error("TTS error", d);
        this.setVoiceDown(true, d.description || d.message || "TTS error");
      }
      return;
    }
    if (ws !== this.tts || !turn || turn.ttsSocket !== ws || turn.cancelled) return;

    if (!turn.firstAudio) {
      // Metrics go out before the first chunk so the client can show them the moment audio starts
      turn.firstAudio = Date.now();
      const m = {
        type: "metrics",
        stt: turn.tStt != null ? turn.tStt - turn.t0 : 0,
        llm: turn.tFirstText - (turn.tStt ?? turn.t0),
        tts: turn.firstAudio - turn.tFirstText,
        server: turn.firstAudio - turn.t0,
      };
      this.send(m);
      this.log.metric("First audio (server)", m.server, m);
    }
    this.send(event.data);
  }

  // Tell the browser when the voice is unavailable so it can fall back to captions instead of going silent
  setVoiceDown(down, reason = "") {
    if (down === this.voiceDown) return;
    this.voiceDown = down;
    this.send({ type: down ? "voice_down" : "voice_up", reason });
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
        this.cancelTurn();
        break;
      case "speech_start": {
        this.utterance++;
        this.echoRisk = !!data.echoRisk;
        this.inUtterance = true;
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
        if (this.inUtterance) this.startTurn(false);
        break;
      case "resume":         // user kept talking: throw the speculative turn away
        this.stats.resumes++;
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
        this.inUtterance = false;
        break;
      case "speech_cancel":  // too short to be speech, or our own voice echoing back
        this.log.info("Speech discarded", { reason: data.reason });
        this.inUtterance = false;
        if (data.reason === "misfire") {
          this.heldStartSec = this.uttStartSec;
          this.holdUntil = Date.now() + FRAGMENT_HOLD_MS;
          if (!this.echoRisk) this.answerFragment();
        }
        break;
      case "latency":        // what the caller's screen showed for the last turn
        this.log.metric("Caller heard first audio", data.ms, { turn: this.turn?.id });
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
    this.startTurn(true, { heard: text, t0 });
  }

  // prompt: an instruction instead of caller speech (the greeting). heard: caller speech already transcribed.
  startTurn(committed, { prompt = null, heard = null, t0 = Date.now() } = {}) {
    if (this.stats.llmCalls >= MAX_LLM_CALLS) {
      this.log.info("Max LLM calls reached");
      this.send({ type: "limit_reached", reason: "turns" });
      this.client?.close(1000, "limit");
      this.cleanup();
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
      ttsChars: 0,
      flushes: 0,
      speechesDone: 0,
    };
    this.turn = turn;
    this.send({ type: "new_turn", fragment: !!heard });
    this.runTurn(turn).catch((err) => {
      if (err.name === "AbortError" || turn.cancelled) return;
      this.log.error("Turn failed", err.message || err);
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
        this.log.info("Turn dropped (caller kept talking)", { id: turn.id, stage, ttsChars: turn.ttsChars });
      } else if (!turn.done) {
        this.stats.interrupted++;
        this.log.info("Turn interrupted", { id: turn.id, stage, ttsChars: turn.ttsChars });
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
    this.history.push({ role: "user", content: turn.user }, { role: "assistant", content: turn.reply });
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
      this.log.metric("STT", turn.tStt - turn.t0, { text: turn.user });
      if (!turn.user) return;
      if (turn.echoRisk && looksLikeEcho(turn.user, this.lastReply)) {
        this.log.info("Ignored echo of our own voice", { heard: turn.user });
        return;
      }
      this.send({ type: "transcript", text: turn.user });
    }

    const messages = [{ role: "system", content: systemPrompt(this.where, { canSearch: this.canSearch }) }, ...this.history, { role: "user", content: turn.user }];
    const ask = async (extra = {}) => {
      turn.llmCalled = true;
      this.stats.llmCalls++;
      const res = await fetch(LLM_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.env.CEREBRAS_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: LLM_MODEL, messages, stream: true, temperature: 0.9, reasoning_effort: LLM_REASONING,
          ...(this.canSearch && { tools: TOOLS }), ...extra,
        }),
        signal,
      });
      if (!res.ok) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return res;
    };
    const first = await ask();

    const tts = await this.ttsReady;
    if (turn.cancelled) return;
    turn.ttsSocket = tts;
    const toVoice = (msg) => { if (tts && tts.readyState === WebSocket.READY_STATE_OPEN) tts.send(JSON.stringify(msg)); };
    // Whole sentences go to the voice: token-by-token input made Flux guess the intonation mid-sentence
    let unflushed = false;
    const speak = (text) => {
      text = text.trim();
      if (!text || turn.cancelled) return;
      if (!turn.tFirstText) {
        turn.tFirstText = Date.now();
        this.log.metric("LLM first sentence", turn.tFirstText - (turn.tStt ?? turn.t0));
      } else {
        text = " " + text;
      }
      turn.ttsChars += text.length;
      this.stats.ttsChars += text.length;
      unflushed = true;
      toVoice({ type: "Speak", text });
    };
    // Flux holds text until a Flush; each Flush gets one SpeechMetadata back when its audio is done
    const flush = () => {
      if (!unflushed || turn.cancelled) return;
      unflushed = false;
      turn.flushes++;
      toVoice({ type: "Flush" });
    };

    // Streams one LLM response into the voice, a sentence at a time. Returns the tool calls it asked for.
    let pending = "";
    const stream = async (res) => {
      const calls = [];
      let raw = "";
      let started = false;
      for await (let token of sseTokens(res.body, calls)) {
        if (turn.cancelled) break;
        // Reasoning normally arrives in a separate field; drop it if it ever leaks into the text
        raw += token;
        if (raw.trimStart().startsWith("<think>")) {
          const end = raw.indexOf("</think>");
          if (end === -1) continue;
          token = raw = raw.slice(end + 8);
        }
        if (!started) {
          token = token.trimStart();
          if (!token) continue;
          started = true;
          if (turn.reply) {                       // second pass after a search: join with a single space
            turn.reply = turn.reply.trimEnd();
            token = " " + token;
          }
        }
        turn.reply += token;
        pending += token;
        // A tool call written out as text instead of a real call: never read it aloud
        const leak = pending.indexOf("<tool_call");
        if (leak > -1) {
          turn.reply = turn.reply.slice(0, turn.reply.length - (pending.length - leak));
          pending = pending.slice(0, leak);
          break;
        }
        let m;
        while ((m = pending.match(SENTENCE))) {
          speak(m[1]);
          pending = m[2];
        }
      }
      return calls;
    };

    let calls = await stream(first);
    if (!turn.cancelled && !turn.reply && !calls.length) {
      this.log.error("LLM returned an empty reply, asking again", { id: turn.id });
      calls = await stream(await ask());
    }
    if (turn.cancelled) return;

    if (calls.length) {
      // Say something right away (unless the model already did), then search while it plays
      if (!turn.reply) {
        const options = FILLERS.filter((f) => f !== this.lastFiller);   // never the same line twice in a row
        turn.reply = pending = this.lastFiller = options[Math.floor(Math.random() * options.length)];
      }
      speak(pending);
      pending = "";
      flush();
      const results = await Promise.all(calls.map((call) => this.webSearch(call, signal)));
      if (turn.cancelled) return;
      turn.searches = calls.map((c) => c.args);
      messages.push(
        { role: "assistant", content: turn.reply, tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.args } })) },
        ...calls.map((c, i) => ({ role: "tool", tool_call_id: c.id, content: results[i] })),
      );
      await stream(await ask({ tool_choice: "none" }));
      if (turn.cancelled) return;
    }
    speak(pending);
    flush();

    turn.reply = turn.reply.trim();
    if (!turn.reply) this.log.error("LLM returned an empty reply", { id: turn.id });
    turn.done = true;
    this.send({ type: "response", text: turn.reply });
    this.log.info("Turn done", { id: turn.id, speculative: !turn.committed, user: turn.user.slice(0, 80), reply: turn.reply.slice(0, 160), searches: turn.searches });
    this.saveTurn(turn);
  }

  // Perplexity Search, kept tight: top three results, short snippets
  async webSearch(call, signal) {
    let query = "";
    try { query = JSON.parse(call.args).query || ""; } catch {}
    if (call.name !== "web_search" || !query) return "Invalid search request.";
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
      this.log.metric("Web search", Date.now() - t, { query, results: results.length });
      return results
        .map((r) => `${r.title} (${r.date || "undated"}): ${String(r.snippet || "").replace(/\s+/g, " ").slice(0, 500)}`)
        .join("\n") || "No results.";
    } catch (err) {
      if (err.name === "AbortError") throw err;
      this.log.error("Web search failed", err.message);
      this.alert("web search failed", err.message);
      return "The search failed. Tell the caller you couldn't look it up right now.";
    }
  }

  // ---------------------------------------------------------------- Lifecycle

  cleanup() {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.idleTimer);
    clearTimeout(this.maxCallTimer);
    this.cancelTurn();
    for (const ws of [this.tts, this.stt]) {
      try { ws?.close(); } catch {}
    }
    this.tts = null;
    this.stt = null;
    this.client = null;
  }

  webSocketClose(ws, code, reason) {
    this.cleanup();
    this.log.info("Call summary", { seconds: Math.round((Date.now() - this.startedAt) / 1000), turns: this.turnCount, ...this.stats });
  }

  webSocketError(ws, error) {
    this.log.error("Client socket error", error);
    this.cleanup();
  }
}
