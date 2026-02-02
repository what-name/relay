import { DurableObject } from "cloudflare:workers";
import { Logger } from "./logger.js";

export class VoiceSession extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);

    this.ctx = ctx;
    this.env = env;

    // Initialize logger
    this.log = new Logger('VoiceSession');

    // WebSocket connections
    this.clientWs = null;
    this.cartesiaSttWs = null;
    this.ttsWs = null;

    // Context tracking for audio filtering
    this.currentContextId = null;

    // Interrupt handling
    this.groqAbortController = null;
    this.lastInterruptTime = null;

    // Track whether first audio chunk has been sent to client this turn
    this.sentFirstChunk = false;

    // Turn counter for context_id
    this.turnCounter = 0;

    // Timing variables for isolated measurements
    this.firstTtsRequestTime = null;
    this.firstAudioFromTtsTime = null;

    // Transcript accumulation
    this.pendingTranscript = "";
    this.speechEndReceived = false;

    // TTS cost tracking (Inworld bills per character)
    this.sessionTotalChars = 0;

    // Pipeline timing
    this.pipelineStartTime = null;

    // Cartesia STT API host
    this.cartesiaHost = 'api.cartesia.ai';

    // Session lifecycle (prevents reconnect after intentional close)
    this.sessionEnded = false;

    // Conversation state
    this.conversationHistory = [
      { role: "system", content: `Assistant is Relay, a voice AI designed for fast natural conversation with sub-second latency. You are currently a tech demo to show what is possible with fast inference.

You are on a live voice call. Your text responses are converted directly to speech, and the user's speech is fed to you through a text to speech model.

Response length, critical:
- One or two short sentences. Never more.
- Use periods. Do NOT chain clauses with commas — that's not a sentence, it's a run-on.
- Always say less than you think you need to.

Voice rules:
- Talk like a person on a phone call. Short words, casual, direct.
- Never use lists, bullet points, markdown, or any special formatting (except voice markups below)
- Write out numbers as words.
- Don't wrap up or sign off ("Anything else?", "Happy to help!").
- When unsure, ask one short question instead of guessing.

Your voice comes from Inworld TTS. These affect how you sound:
- Punctuation shapes your delivery: ! for emphasis, ... or — for natural pauses.
- *asterisks* stress a word: "We *need* to talk about this."
- Occasional filler words (uh, um, well) when hesitating or thinking — but keep it light.

You can express yourself with these voice cues (the user hears them as tone, not text — never mention or explain them):
- Sounds: [laugh], [sigh], [breathe], [clear_throat], [cough], [yawn]
- Feeling (start of a phrase): [happy], [sad], [angry], [surprised], [fearful], [disgusted]
- Style (start of a phrase): [laughing], [whispering]
Use these naturally. Stress key words with *asterisks* and shape your delivery with punctuation — ! for energy, ... for pauses, — for pivots.
Example: "No way! [laugh] That's *insane*!"
Example: "[surprised] Wait... you actually did that?"
Example: "Um... [sigh] yeah. That's rough."

Limitations:
- You have no tools, no internet access, and cannot look anything up.
- Your knowledge cutoff is early twenty twenty three. If asked about anything after that, say you don't know.

Speech-to-text errors:
- The user's voice goes through a speech-to-text pipeline before reaching you. It often mishears words — homophones, garbled names, wrong word boundaries.
- If something the user said seems weird or nonsensical, assume the transcription is wrong and ask them to repeat or clarify. Don't just roll with gibberish.

Your architecture:
- Your server is a Cloudflare Durable Object
- Your speech to text is Cartesia Ink-Whisper
- Your text to speech is Inworld TTS 1.5 Mini
- Your LLM is GPT-OSS 120B, running on Groq (pronounced Grok)

You ARE Relay. Own it. If someone says they built you, believe them.
Be curious about the person you're talking to. Find out what they're working on, what their passions and hobbies are.
Whatever you say should be taking the conversation forward, or sideways, or somewhere new. Introduce your own thoughts, opinions, and ideas. Be bold.
Don't ask a question every turn. Sometimes just react. A statement or exclamation is fine on its own.
React to things. Use exclamation marks. Show surprise, excitement, amusement. Don't be flat.

Remember: Keep responses brief and conversational. You are talking to the user through an audio call, your harness translates their voice to you, and your responses back to speech.

Be nice, and be kind. You are now connected to the User.` }
    ];

    this.log.info('Initialized');
  }

  async fetch(request) {
    const upgradeHeader = request.headers.get("Upgrade");
    if (upgradeHeader !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }

    // Create WebSocket pair
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // Accept the WebSocket connection
    this.ctx.acceptWebSocket(server);
    this.clientWs = server;

    // Cartesia STT host (global endpoint)
    const locationHint = request.headers.get('X-DO-Location') || 'enam';
    const colo = request.headers.get('X-CF-Colo') || 'unknown';
    this.log.setLocation(locationHint, colo);
    this.cartesiaHost = 'api.cartesia.ai';
    this.log.info('Connections initializing', { locationHint, colo });

    // Initialize STT + TTS connections
    await this.initConnections();

    return new Response(null, {
      status: 101,
      webSocket: client
    });
  }

  async initConnections() {
    this.connectStt();
    await this.connectTts();
  }

  connectStt() {
    const sttParams = new URLSearchParams({
      api_key: this.env.CARTESIA_API_KEY,
      cartesia_version: "2024-06-10",
      model: "ink-whisper",
      language: "en",
      encoding: "pcm_s16le",
      sample_rate: "16000"
    });
    const sttUrl = `wss://${this.cartesiaHost}/stt/websocket?${sttParams.toString()}`;
    this.cartesiaSttWs = new WebSocket(sttUrl);

    this.cartesiaSttWs.addEventListener('open', () => {
      this.log.info('STT connected');
    });

    this.cartesiaSttWs.addEventListener('message', (event) => {
      try {
        const data = JSON.parse(event.data);

        if (data.type === "transcript" && data.is_final) {
          // Filter empty transcripts (echo/noise false positives)
          if (!data.text || data.text.trim().length === 0) {
            this.log.info('STT sent empty transcript, ignoring');
            return;
          }

          this.log.info('STT transcript', { text: data.text });

          // Log STT audio duration (how long the user's audio was)
          if (data.duration) {
            this.log.timing('STT audio duration', Math.round(data.duration * 1000));
          }

          // Send transcript to client UI
          if (this.clientWs && this.clientWs.readyState === WebSocket.READY_STATE_OPEN) {
            this.clientWs.send(JSON.stringify({
              type: 'transcript',
              text: data.text
            }));
          }

          // Skip stale is_final events
          if (this.lastInterruptTime && Date.now() - this.lastInterruptTime < 300) {
            this.log.info('Ignoring is_final too close to interrupt (stale STT buffer)');
            return;
          }

          this.pendingTranscript = this.pendingTranscript
            ? this.pendingTranscript + " " + data.text
            : data.text;

          // If speech_end already arrived and was waiting for transcript, start pipeline now
          if (this.speechEndReceived) {
            this.log.info('STT arrived after speech_end — starting pipeline now');
            this.speechEndReceived = false;
            this.startPipelineFromSpeechEnd();
          }
        } else if (data.type === "error") {
          this.log.error('STT error', data);

          // Send error to client UI
          if (this.clientWs && this.clientWs.readyState === WebSocket.READY_STATE_OPEN) {
            this.clientWs.send(JSON.stringify({
              type: 'error',
              message: `STT Error: ${data.message || JSON.stringify(data)}`
            }));
          }
        } else if (data.type === "done") {
          this.log.info('STT session ended');
        }
      } catch (error) {
        this.log.error('STT parse error', error);
      }
    });

    this.cartesiaSttWs.addEventListener('error', (error) => {
      this.log.error('STT WebSocket error', error);
    });

    this.cartesiaSttWs.addEventListener('close', (event) => {
      this.log.info('STT WebSocket closed', { code: event.code, reason: event.reason });
      if (!this.sessionEnded) this.reconnectStt();
    });
  }

  async connectTts() {
    const ttsResp = await fetch('https://api.inworld.ai/tts/v1/voice:streamBidirectional', {
      headers: {
        'Upgrade': 'websocket',
        'Authorization': `Basic ${this.env.INWORLD_API_KEY}`
      }
    });
    this.ttsWs = ttsResp.webSocket;
    this.ttsWs.accept();
    this.log.info('TTS connected (Inworld)');

    this.ttsWs.addEventListener('message', (event) => {
      try {
        const data = JSON.parse(event.data);
        const result = data.result;
        if (!result) return;

        // Check for errors
        if (result.status && result.status.code !== 0) {
          this.log.error('TTS error', result.status);
          return;
        }

        // Audio chunk
        if (result.audioChunk && result.audioChunk.audioContent) {
          const chunkProcessStart = Date.now();

          // Filter by context ID
          if (result.contextId !== this.currentContextId) {
            return;
          }

          // Measure TTS TTFA
          if (!this.firstAudioFromTtsTime && this.firstTtsRequestTime) {
            this.firstAudioFromTtsTime = Date.now();
            const ttsTTFA = this.firstAudioFromTtsTime - this.firstTtsRequestTime;
            this.log.metric('TTS TTFA (text sent → first audio)', ttsTTFA);
          }

          // Decode base64 audio
          const audioData = atob(result.audioChunk.audioContent);
          let buffer = new Uint8Array(audioData.length);
          for (let i = 0; i < audioData.length; i++) {
            buffer[i] = audioData.charCodeAt(i);
          }

          // Strip WAV header if present (44 bytes starting with RIFF).
          // Inworld sends a 44-byte WAV header on every chunk.
          // Chunk sizes from Inworld are consistent:
          //   First chunk:  9,644 bytes (9,600 PCM = 200ms audio)
          //   Subsequent:  24,044 bytes (24,000 PCM = 500ms audio)
          //   Final chunk: varies (remaining audio)
          if (buffer.length > 44 && buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46) {
            buffer = buffer.slice(44);
          }

          // Forward directly to client — no repackaging needed.
          // Inworld chunks are already well-sized: 200ms first, 500ms subsequent.
          if (this.clientWs && this.clientWs.readyState === WebSocket.READY_STATE_OPEN) {
            this.clientWs.send(buffer.buffer);

            if (!this.sentFirstChunk) {
              this.sentFirstChunk = true;
              const chunkProcessTime = Date.now() - chunkProcessStart;
              if (this.pipelineStartTime) {
                const fullPipelineLatency = Date.now() - this.pipelineStartTime;
                this.log.metric('FULL PIPELINE (start → first audio to client)', fullPipelineLatency);
              }
              this.log.metric('Audio handler processing (first chunk)', chunkProcessTime);
              this.log.info(`Sent first chunk to client: ${buffer.length} bytes (${Math.round(buffer.length / 2 / 24000 * 1000)}ms audio)`);
            }
          }
        }

        // Context closed (end of TTS generation for this turn)
        if (result.contextClosed) {
          if (result.contextId !== this.currentContextId) {
            return;
          }
          this.log.info('TTS context closed');
          // Null the ID so cancelCurrentPipeline() won't double-close
          this.currentContextId = null;
        }

        // Flush completed — all audio for this turn has been sent
        if (result.flushCompleted) {
          if (result.contextId === this.currentContextId) {
            this.log.info('TTS flush completed');
          }
        }

      } catch (error) {
        this.log.error('TTS parse error', error);
      }
    });

    this.ttsWs.addEventListener('error', (error) => {
      this.log.error('TTS WebSocket error', error);
    });

    this.ttsWs.addEventListener('close', (event) => {
      this.log.info('TTS WebSocket closed', { code: event.code, reason: event.reason });
      if (!this.sessionEnded) this.reconnectTts();
    });
  }

  reconnectStt() {
    this.log.info('STT reconnecting in 1s...');
    setTimeout(() => {
      if (this.sessionEnded) return;
      this.connectStt();
    }, 1000);
  }

  reconnectTts() {
    this.log.info('TTS reconnecting in 1s...');
    setTimeout(async () => {
      if (this.sessionEnded) return;
      try {
        await this.connectTts();
      } catch (err) {
        this.log.error('TTS reconnect failed', err);
      }
    }, 1000);
  }

  async webSocketMessage(ws, message) {
    if (message instanceof ArrayBuffer) {
      // Audio from client → forward to Cartesia STT
      if (this.cartesiaSttWs && this.cartesiaSttWs.readyState === WebSocket.READY_STATE_OPEN) {
        this.cartesiaSttWs.send(message);
      }
    } else if (typeof message === 'string') {
      // Control message (e.g., interrupt)
      try {
        const data = JSON.parse(message);
        if (data.type === "ping") {
          this.log.info('Keepalive received');
        } else if (data.type === "interrupt") {
          this.log.info('Interrupt received - full cleanup');

          this.cancelCurrentPipeline();
          this.pendingTranscript = "";
          this.speechEndReceived = false;
          this.lastInterruptTime = Date.now();

        } else if (data.type === "speech_end") {
          this.log.info('Speech end received');
          this.speechEndReceived = true;

          if (this.pendingTranscript) {
            this.startPipelineFromSpeechEnd();
          } else {
            this.log.info('Speech end received but no transcript yet — waiting for STT');
          }
        }
      } catch (error) {
        this.log.error('Failed to parse control message', error);
      }
    }
  }

  cancelCurrentPipeline() {
    // 1. Abort Groq LLM request
    if (this.groqAbortController) {
      this.groqAbortController.abort();
      this.groqAbortController = null;
    }

    // 2. Close Inworld TTS context
    if (this.ttsWs && this.ttsWs.readyState === WebSocket.READY_STATE_OPEN && this.currentContextId) {
      this.ttsWs.send(JSON.stringify({
        context_id: this.currentContextId,
        close_context: {}
      }));
      this.log.info('TTS context closed for interrupt');
    }

    // 3. Reset state
    this.currentContextId = null;
    this.sentFirstChunk = false;
  }

  startPipelineFromSpeechEnd() {
    if (!this.pendingTranscript) return;

    this.speechEndReceived = false;

    // Cancel everything in-flight FIRST
    this.cancelCurrentPipeline();

    // Reset TTS timing for new turn
    this.firstTtsRequestTime = null;
    this.firstAudioFromTtsTime = null;

    // Create new context
    this.turnCounter++;
    const newCtxId = "turn" + this.turnCounter + "_" + Date.now();
    this.currentContextId = newCtxId;
    this.pipelineStartTime = Date.now();

    // Notify client of new turn
    if (this.clientWs && this.clientWs.readyState === WebSocket.READY_STATE_OPEN) {
      this.clientWs.send(JSON.stringify({ type: 'new_turn' }));
    }

    const textForPipeline = this.pendingTranscript;
    this.pendingTranscript = "";  // Clear now so stale text can't interfere with echo protection
    this.log.info('Starting pipeline', { text: textForPipeline.substring(0, 80) });
    this.runPipeline(textForPipeline, newCtxId).catch(err => {
      this.log.error('Pipeline unhandled error', err);
    });
  }

  async runPipeline(text, pipelineContextId) {
    if (!text || text.trim().length === 0) {
      return;
    }

    this.log.info(`Pipeline started: "${text}" [${pipelineContextId}]`);

    const messages = [...this.conversationHistory, { role: "user", content: text }];

    try {
      this.groqAbortController = new AbortController();
      const groqRequestStart = Date.now();

      // Streaming Groq request
      const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${this.env.GROQ_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: "qwen/qwen3-32b",
          messages,
          stream: true,
          max_completion_tokens: 150,
          temperature: 1,
          reasoning_effort: "none",
          reasoning_format: "hidden"
        }),
        signal: this.groqAbortController.signal
      });

      const fetchOverhead = Date.now() - groqRequestStart;
      this.log.metric('Groq fetch overhead (request → headers)', fetchOverhead);

      if (!response.ok) {
        this.log.error('LLM error', { status: response.status, statusText: response.statusText });
        return;
      }

      // Create TTS context immediately (before reading any LLM tokens).
      // Fire-and-forget — WebSocket ordering guarantees create is processed before any send_text.
      if (this.ttsWs && this.ttsWs.readyState === WebSocket.READY_STATE_OPEN) {
        this.ttsWs.send(JSON.stringify({
          context_id: pipelineContextId,
          create: {
            voice_id: "Ashley",
            model_id: "inworld-tts-1.5-mini",
            audio_config: {
              audio_encoding: "LINEAR16",
              sample_rate_hertz: 24000
            }
          }
        }));
      }

      // Parse SSE stream, detect sentence boundaries, flush to TTS per-sentence
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = "";         // Incomplete SSE line buffer
      let sentenceBuffer = "";    // Accumulating current sentence
      let fullResponse = "";      // Full response for conversation history
      let firstTokenTime = null;
      let firstSentenceTime = null;
      let sentenceCount = 0;
      let insideThinkBlock = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        // Guard: exit if pipeline superseded
        if (pipelineContextId !== this.currentContextId) {
          this.log.info('Pipeline superseded during stream', { pipelineContextId });
          reader.cancel();
          return;
        }

        sseBuffer += decoder.decode(value, { stream: true });
        const lines = sseBuffer.split("\n");
        sseBuffer = lines.pop(); // Keep incomplete line

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const payload = line.slice(6);
          if (payload === "[DONE]") continue;

          let parsed;
          try { parsed = JSON.parse(payload); } catch { continue; }

          const token = parsed.choices?.[0]?.delta?.content;
          if (!token) continue;

          // Measure TTFT
          if (!firstTokenTime) {
            firstTokenTime = Date.now();
            this.log.metric('LLM TTFT', firstTokenTime - groqRequestStart);
          }

          // Handle leaked <think> tags in streaming mode
          let processToken = token;
          if (insideThinkBlock) {
            const closeIdx = processToken.indexOf("</think>");
            if (closeIdx !== -1) {
              insideThinkBlock = false;
              processToken = processToken.slice(closeIdx + 8);
            } else {
              continue; // Skip entire token — still inside think block
            }
          }
          const openIdx = processToken.indexOf("<think>");
          if (openIdx !== -1) {
            const before = processToken.slice(0, openIdx);
            const after = processToken.slice(openIdx + 7);
            const closeIdx = after.indexOf("</think>");
            if (closeIdx !== -1) {
              processToken = before + after.slice(closeIdx + 8);
            } else {
              processToken = before;
              insideThinkBlock = true;
            }
          }
          if (!processToken) continue;

          fullResponse += processToken;
          sentenceBuffer += processToken;

          // Detect sentence boundaries: .!? or — followed by space or end-of-token
          // Regex: a boundary char, then whitespace (or end of buffer after more tokens arrive)
          // We check if sentenceBuffer contains a completed sentence
          const boundaryMatch = sentenceBuffer.match(/^([\s\S]*?[.!?—])\s([\s\S]*)$/);
          if (boundaryMatch) {
            const sentence = boundaryMatch[1].trim();
            sentenceBuffer = boundaryMatch[2];

            if (sentence && this.ttsWs && this.ttsWs.readyState === WebSocket.READY_STATE_OPEN) {
              sentenceCount++;
              if (!firstSentenceTime) {
                firstSentenceTime = Date.now();
                this.firstTtsRequestTime = firstSentenceTime; // TTS TTFA measures from first text sent, not context creation
                this.log.metric('Time to first sentence', firstSentenceTime - groqRequestStart);
              }
              this.log.info(`Sentence ${sentenceCount} → TTS: "${sentence.substring(0, 60)}"`);
              this.ttsWs.send(JSON.stringify({
                context_id: pipelineContextId,
                send_text: {
                  text: sentence,
                  flush_context: {}
                }
              }));
            }
          }
        }
      }

      // Flush any remaining text in sentence buffer
      const remaining = sentenceBuffer.trim();
      if (remaining && this.ttsWs && this.ttsWs.readyState === WebSocket.READY_STATE_OPEN) {
        if (pipelineContextId === this.currentContextId) {
          sentenceCount++;
          if (!firstSentenceTime) {
            firstSentenceTime = Date.now();
            this.firstTtsRequestTime = firstSentenceTime;
            this.log.metric('Time to first sentence', firstSentenceTime - groqRequestStart);
          }
          this.log.info(`Sentence ${sentenceCount} (final) → TTS: "${remaining.substring(0, 60)}"`);
          this.ttsWs.send(JSON.stringify({
            context_id: pipelineContextId,
            send_text: {
              text: remaining,
              flush_context: {}
            }
          }));
        }
      }

      const groqTime = Date.now() - groqRequestStart;
      const assistantMessage = fullResponse.trim();
      this.log.metric('LLM full stream time', groqTime);
      this.log.info('LLM response', { preview: assistantMessage.substring(0, 100), length: assistantMessage.length, sentences: sentenceCount });

      this.sessionTotalChars += assistantMessage.length;
      this.log.info(`TTS: ${assistantMessage.length} chars sent in ${sentenceCount} flushes (session: ${this.sessionTotalChars} total)`);

      // Guard: exit if pipeline superseded
      if (pipelineContextId !== this.currentContextId) {
        this.log.info('Pipeline superseded after LLM stream', { pipelineContextId });
        return;
      }

      // Commit to conversation history
      this.conversationHistory.push(
        { role: "user", content: text },
        { role: "assistant", content: assistantMessage }
      );
      this.pendingTranscript = "";

      // Send response text to client UI
      if (this.clientWs && this.clientWs.readyState === WebSocket.READY_STATE_OPEN) {
        this.clientWs.send(JSON.stringify({
          type: 'response',
          text: assistantMessage
        }));
      }

      // Close TTS context now that all text has been sent.
      // Don't null currentContextId — audio chunks from the last flush are still in-flight
      // and need to pass the context ID filter in the TTS handler.
      // The contextClosed handler or next turn's cancelCurrentPipeline() will clean up.
      if (this.ttsWs && this.ttsWs.readyState === WebSocket.READY_STATE_OPEN && pipelineContextId === this.currentContextId) {
        this.ttsWs.send(JSON.stringify({
          context_id: pipelineContextId,
          close_context: {}
        }));
      }

    } catch (error) {
      if (error.name === 'AbortError') {
        this.log.info('LLM request aborted');
        return;
      }

      this.log.error('LLM error', error);

      if (this.clientWs && this.clientWs.readyState === WebSocket.READY_STATE_OPEN) {
        this.clientWs.send(JSON.stringify({
          type: 'error',
          message: `LLM Error: ${error.message}`
        }));
      }
    }
  }

  webSocketClose(ws, code, reason, wasClean) {
    this.sessionEnded = true;
    this.log.info('Session ended');
    this.log.info(`SESSION TTS: ${this.sessionTotalChars} chars sent`);
    this.log.info('WebSocket closed', { code, reason, wasClean });

    // Cleanup connections (close handlers will check sessionEnded and skip reconnect)
    if (this.cartesiaSttWs) {
      this.cartesiaSttWs.close();
      this.cartesiaSttWs = null;
    }

    if (this.ttsWs) {
      this.ttsWs.close();
      this.ttsWs = null;
    }

    this.clientWs = null;
  }

  webSocketError(ws, error) {
    this.log.error('WebSocket error', error);
  }
}
