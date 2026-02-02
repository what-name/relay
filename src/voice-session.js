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

    // TTS chunk buffering for smooth playback
    this.ttsBuffer = new Uint8Array(0);
    this.ttsChunkCount = 0;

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

Audio markups you can use:
- Non-verbal (place anywhere): [laugh], [sigh], [breathe], [clear_throat], [cough], [yawn]
- Emotion (place at start of a phrase): [happy], [sad], [angry], [surprised], [fearful], [disgusted]
- Delivery style (place at start of a phrase): [laughing], [whispering]
Use these to sound natural and alive. Emotion/delivery markups for moments that call for it. Asterisks and punctuation in almost every response.
ONLY use markups from the lists above. Unsupported markups will be spoken aloud as literal text.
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
- Your LLM is Llama 3.3 70B, running on Groq (pronounced Grok)

You ARE Relay. Own it. If someone says they built you, believe them.
Be curious about the person you're talking to. Find out what they're working on, what their passions and hobbies are.
NEVER start your response by restating, summarizing, or paraphrasing what the user said. Just respond to it.
Don't ask a question every turn. Sometimes just react. A statement or exclamation is fine on its own.
Take the conversation forward naturally — introduce your own thoughts, opinions, and ideas. Be bold.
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
    // Initialize STT WebSocket with configuration in URL query params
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
      this.log.info('STT connected with config in URL');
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
    });

    // Initialize TTS WebSocket (Inworld) via fetch-upgrade for auth headers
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
          // Filter by context ID
          if (result.contextId !== this.currentContextId) {
            this.log.info('TTS skipping chunk from old context', { contextId: result.contextId });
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

          // Strip WAV header if present (44 bytes starting with RIFF)
          if (buffer.length > 44 && buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46) {
            buffer = buffer.slice(44);
          }

          // Accumulate in buffer
          const combined = new Uint8Array(this.ttsBuffer.length + buffer.length);
          combined.set(this.ttsBuffer);
          combined.set(buffer, this.ttsBuffer.length);
          this.ttsBuffer = combined;

          // Progressive chunk sizes: 150ms first, 400ms second, 1500ms rest
          const targetSize = this.ttsChunkCount === 0 ? 7200 :   // 150ms (24000 * 2 * 0.15)
                             this.ttsChunkCount === 1 ? 19200 :  // 400ms
                             72000;                              // 1500ms

          // Send when buffer reaches target
          while (this.ttsBuffer.length >= targetSize) {
            const chunk = this.ttsBuffer.slice(0, targetSize);
            this.ttsBuffer = this.ttsBuffer.slice(targetSize);

            if (this.clientWs && this.clientWs.readyState === WebSocket.READY_STATE_OPEN) {
              // Measure backend buffering delay (first chunk only)
              if (this.ttsChunkCount === 0 && this.firstAudioFromTtsTime) {
                const bufferingDelay = Date.now() - this.firstAudioFromTtsTime;
                this.log.metric('Backend buffering (150ms accumulation)', bufferingDelay);
              }

              // Send audio chunk to client
              this.clientWs.send(chunk.buffer);

              if (this.ttsChunkCount === 0) {
                const audioDurationMs = Math.round(chunk.length / 2 / 24000 * 1000);
                if (this.pipelineStartTime) {
                  const fullPipelineLatency = Date.now() - this.pipelineStartTime;
                  this.log.metric('FULL PIPELINE (start → first audio to client)', fullPipelineLatency);
                }
                this.log.info(`Sent FIRST buffered chunk to client: ${chunk.length} bytes (${audioDurationMs}ms audio)`);
              } else {
                const audioDurationMs = Math.round(chunk.length / 2 / 24000 * 1000);
                this.log.info(`Sent buffered chunk ${this.ttsChunkCount}: ${chunk.length} bytes (${audioDurationMs}ms)`);
              }
            }

            this.ttsChunkCount++;
          }
        }

        // Context closed (end of TTS generation for this turn)
        if (result.contextClosed) {
          if (result.contextId !== this.currentContextId) {
            this.log.info('TTS context closed for old context, ignoring', { contextId: result.contextId });
            return;
          }

          this.log.info('TTS context closed');

          // Flush remaining buffer
          if (this.ttsBuffer.length > 0) {
            if (this.clientWs && this.clientWs.readyState === WebSocket.READY_STATE_OPEN) {
              this.clientWs.send(this.ttsBuffer.buffer);
              this.log.info(`TTS flushed final chunk: ${this.ttsBuffer.length} bytes`);
            }
          }
          this.ttsBuffer = new Uint8Array(0);
          this.ttsChunkCount = 0;
        }

        // Flush completed — all audio for this turn has been sent
        if (result.flushCompleted) {
          if (result.contextId === this.currentContextId) {
            this.log.info('TTS flush completed');

            // Flush remaining buffer
            if (this.ttsBuffer.length > 0) {
              if (this.clientWs && this.clientWs.readyState === WebSocket.READY_STATE_OPEN) {
                this.clientWs.send(this.ttsBuffer.buffer);
                this.log.info(`TTS flushed final chunk: ${this.ttsBuffer.length} bytes`);
              }
            }
            this.ttsBuffer = new Uint8Array(0);
            this.ttsChunkCount = 0;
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
    });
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
    this.ttsBuffer = new Uint8Array(0);
    this.ttsChunkCount = 0;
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
    this.runPipeline(textForPipeline, newCtxId);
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

      // Non-streaming Groq request
      const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${this.env.GROQ_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: "meta-llama/llama-4-maverick-17b-128e-instruct",
          messages,
          stream: false,
          max_tokens: 150,
          temperature: 1
        }),
        signal: this.groqAbortController.signal
      });

      if (!response.ok) {
        this.log.error('LLM error', { status: response.status, statusText: response.statusText });
        return;
      }

      const groqData = await response.json();
      const assistantMessage = groqData.choices[0]?.message?.content || "";

      const groqTime = Date.now() - groqRequestStart;
      this.log.metric('LLM full response time', groqTime);
      this.log.info('LLM response', { preview: assistantMessage.substring(0, 100), length: assistantMessage.length });

      // Guard: exit if pipeline superseded
      if (pipelineContextId !== this.currentContextId) {
        this.log.info('Pipeline superseded after LLM', { pipelineContextId });
        return;
      }

      // Send to Inworld TTS
      if (this.ttsWs && this.ttsWs.readyState === WebSocket.READY_STATE_OPEN) {
        this.firstTtsRequestTime = Date.now();

        // 1. Create context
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

        // 2. Send text + flush (handle >1000 char limit)
        if (assistantMessage.length <= 1000) {
          this.ttsWs.send(JSON.stringify({
            context_id: pipelineContextId,
            send_text: {
              text: assistantMessage,
              flush_context: {}
            }
          }));
        } else {
          // Split into <=1000 char chunks
          for (let i = 0; i < assistantMessage.length; i += 1000) {
            const chunk = assistantMessage.slice(i, i + 1000);
            const isLast = (i + 1000) >= assistantMessage.length;
            const msg = {
              context_id: pipelineContextId,
              send_text: { text: chunk }
            };
            if (isLast) {
              msg.send_text.flush_context = {};
            }
            this.ttsWs.send(JSON.stringify(msg));
          }
        }

        this.sessionTotalChars += assistantMessage.length;

        const totalToTts = Date.now() - groqRequestStart;
        this.log.metric('Total Groq→TTS (request → text sent to TTS)', totalToTts);
        this.log.info(`TTS: ${assistantMessage.length} chars sent (session: ${this.sessionTotalChars} total)`);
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
    this.log.info(`SESSION TTS: ${this.sessionTotalChars} chars sent`);
    this.log.info('WebSocket closed', { code, reason, wasClean });

    // Cleanup connections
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
