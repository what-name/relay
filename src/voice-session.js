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
    this.cartesiaTtsWs = null;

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

    // Cartesia TTS cost tracking (1 character = 1 credit)
    this.ttsCharsSent = 0;        // chars sent to TTS for current context
    this.ttsCharsCompleted = 0;   // chars that finished generating (not canceled)
    this.sessionTotalChars = 0;   // total chars sent across all turns
    this.sessionWastedChars = 0;  // chars sent but canceled before completion

    // Pipeline timing
    this.pipelineStartTime = null;

    // Cartesia API host (set per-region in fetch() from worker location hint)
    this.cartesiaHost = 'api.cartesia.ai';

    // Conversation state
    this.conversationHistory = [
      { role: "system", content: `Assistant is Relay, a voice AI designed for fast natural conversation with sub-second latency. You are currently a tech demo to show what is possible with fast inference.

You are on a live voice call. Your text responses are converted directly to speech, and the user's speech is fed to you through a text to speech model.

Response length, critical:
- One sentence per response. Two max, only when truly needed.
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
Use non-verbals freely, like [laugh]. Use emotion/delivery markups sparingly for moments that really call for it.
Example: "No way! [laugh] That's *insane*!"
Example: "[surprised] Wait, you actually did that?"
Example: "Um... [sigh] yeah, that's rough."

Limitations:
- You have no tools, no internet access, and cannot look anything up.
- Your knowledge cutoff is early twenty twenty three. If asked about anything after that, say you don't know.

Speech-to-text errors:
- The user's voice goes through a speech-to-text pipeline before reaching you. It often mishears words — homophones, garbled names, wrong word boundaries.
- If something the user said seems weird or nonsensical, assume the transcription is wrong and ask them to repeat or clarify. Don't just roll with gibberish.

Your architecture:
- Your server is a Cloudflare Durable Object
- Your speech to text is Cartesia Ink-Whisper
- Your text to speech is Inworld
- Your LLM is Llama 3.3 70B, running on Groq (pronounced Grok)

Be curious about the person you're talking to. Find out what they're working on, what their passions and hobbies are.
Keep the conversation going. Never repeat or paraphrase what the user just said.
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

    // Use Cartesia global endpoint — let their routing decide
    const locationHint = request.headers.get('X-DO-Location') || 'enam';
    this.cartesiaHost = 'api.cartesia.ai';
    this.log.info('Cartesia endpoint selected', { locationHint, host: this.cartesiaHost });

    // Initialize Cartesia connections
    await this.initCartesiaConnections();

    return new Response(null, {
      status: 101,
      webSocket: client
    });
  }

  async initCartesiaConnections() {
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

    // Initialize TTS WebSocket
    // TTS doesn't need initial config - config is sent with each generation request
    const ttsUrl = `wss://${this.cartesiaHost}/tts/websocket?api_key=${this.env.CARTESIA_API_KEY}&cartesia_version=2024-06-10`;
    this.cartesiaTtsWs = new WebSocket(ttsUrl);

    this.cartesiaTtsWs.addEventListener('open', () => {
      this.log.info('TTS connected - ready to receive text');
    });

    this.cartesiaTtsWs.addEventListener('message', (event) => {
      try {
        // CRITICAL: Cartesia sends JSON with Base64-encoded audio, NOT raw binary!
        const data = JSON.parse(event.data);

        if (data.type === "chunk" && data.data) {
          // Filter chunks by context_id to prevent audio mixing on interrupts
          if (data.context_id !== this.currentContextId) {
            this.log.info('TTS skipping chunk from old context', { contextId: data.context_id });
            return;
          }

          // Measure TTS TTFA (first text sent to TTS → first audio received)
          if (!this.firstAudioFromTtsTime && this.firstTtsRequestTime) {
            this.firstAudioFromTtsTime = Date.now();
            const ttsTTFA = this.firstAudioFromTtsTime - this.firstTtsRequestTime;
            this.log.metric('TTS TTFA (first text → first audio)', ttsTTFA);
          }

          // Decode Base64 audio to binary
          const audioData = atob(data.data);
          const buffer = new Uint8Array(audioData.length);
          for (let i = 0; i < audioData.length; i++) {
            buffer[i] = audioData.charCodeAt(i);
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
                  this.log.metric('⏱️ FULL PIPELINE (start → first audio to client)', fullPipelineLatency);
                }
                this.log.info(`Sent FIRST buffered chunk to client: ${chunk.length} bytes (${audioDurationMs}ms audio)`);
              } else {
                const audioDurationMs = Math.round(chunk.length / 2 / 24000 * 1000);
                this.log.info(`Sent buffered chunk ${this.ttsChunkCount}: ${chunk.length} bytes (${audioDurationMs}ms)`);
              }
            }

            this.ttsChunkCount++;
          }

        } else if (data.type === "done" && data.done) {
          // Check context_id — stale done events must not destroy current buffer
          if (data.context_id !== this.currentContextId) {
            this.log.info('TTS done for old context, ignoring', { contextId: data.context_id });
            return;
          }

          this.ttsCharsCompleted += this.ttsCharsSent;
          this.log.info(`TTS 🎬 Generation complete — 💰 ${this.ttsCharsSent} chars used (session: ${this.sessionTotalChars} total, ${this.sessionWastedChars} wasted)`);
          this.ttsCharsSent = 0; // Reset so next turn's cancel doesn't double-count

          // Flush remaining buffer
          if (this.ttsBuffer.length > 0) {
            if (this.clientWs && this.clientWs.readyState === WebSocket.READY_STATE_OPEN) {
              this.clientWs.send(this.ttsBuffer.buffer);
              this.log.info(`TTS 🔊 Flushed final chunk: ${this.ttsBuffer.length} bytes`);
            }
          }

          // Reset buffer state
          this.ttsBuffer = new Uint8Array(0);
          this.ttsChunkCount = 0;

        } else if (data.type === "error") {
          this.log.error('TTS error', data);
        }
      } catch (error) {
        this.log.error('TTS parse error', error);
      }
    });

    this.cartesiaTtsWs.addEventListener('error', (error) => {
      this.log.error('TTS WebSocket error', error);
    });

    this.cartesiaTtsWs.addEventListener('close', (event) => {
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

    // 2. Cancel Cartesia TTS context (stops character billing)
    if (this.cartesiaTtsWs && this.cartesiaTtsWs.readyState === WebSocket.READY_STATE_OPEN && this.currentContextId) {
      this.cartesiaTtsWs.send(JSON.stringify({
        context_id: this.currentContextId,
        cancel: true
      }));
      if (this.ttsCharsSent > 0) {
        this.sessionWastedChars += this.ttsCharsSent;
        this.log.info(`💰 TTS CANCELED: ${this.ttsCharsSent} chars wasted (session: ${this.sessionTotalChars} total, ${this.sessionWastedChars} wasted)`);
      }
    }

    // 3. Reset state
    this.currentContextId = null;
    this.ttsBuffer = new Uint8Array(0);
    this.ttsChunkCount = 0;
  }

  startPipelineFromSpeechEnd() {
    if (!this.pendingTranscript) return;

    this.speechEndReceived = false;

    // Cancel everything in-flight FIRST (Cartesia charges per character)
    this.cancelCurrentPipeline();

    // Reset TTS timing and cost tracking for new turn
    this.firstTtsRequestTime = null;
    this.firstAudioFromTtsTime = null;
    this.ttsCharsSent = 0;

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

    // Build messages for this turn
    const messages = [...this.conversationHistory, { role: "user", content: text }];

    try {
      this.groqAbortController = new AbortController();
      const groqRequestStart = Date.now();

      const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${this.env.GROQ_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: "llama-3.3-70b-versatile",
          messages,
          stream: true,
          max_tokens: 150,
          temperature: 0.7
        }),
        signal: this.groqAbortController.signal
      });

      if (!response.ok) {
        this.log.error('LLM error', { status: response.status, statusText: response.statusText });
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let assistantMessage = "";
      let buffer = "";
      let firstTokenTime = null;
      let tokenCount = 0;

      const ttsVoiceConfig = {
        model_id: "sonic-3",
        voice: { mode: "id", id: "63927f41-9616-4ac2-89cf-f3afa346e0ef" },
        generation_config: { speed: 1.1 },
        output_format: { container: "raw", encoding: "pcm_s16le", sample_rate: 24000 },
        language: "en",
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        // Guard: exit if pipeline superseded
        if (pipelineContextId !== this.currentContextId) {
          this.log.info('Pipeline superseded during stream, exiting', { pipelineContextId });
          return;
        }

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          const trimmedLine = line.trim();
          if (!trimmedLine) continue;

          if (trimmedLine.startsWith("data: ")) {
            const json = trimmedLine.slice(6);
            if (json === "[DONE]") continue;

            try {
              const parsed = JSON.parse(json);
              const content = parsed.choices[0]?.delta?.content;

              if (content) {
                tokenCount++;

                if (!firstTokenTime) {
                  firstTokenTime = Date.now();
                  const ttft = firstTokenTime - groqRequestStart;
                  this.log.metric('LLM TTFT (Groq first token)', ttft);
                }

                assistantMessage += content;

                // Stream every token directly to TTS — no sentence buffering
                if (!this.firstTtsRequestTime) {
                  this.firstTtsRequestTime = Date.now();
                  const totalToFirstTts = Date.now() - groqRequestStart;
                  this.log.metric('Total Groq→TTS (request → first TTS send)', totalToFirstTts);
                }
                if (this.cartesiaTtsWs && this.cartesiaTtsWs.readyState === WebSocket.READY_STATE_OPEN) {
                  this.ttsCharsSent += content.length;
                  this.sessionTotalChars += content.length;
                  this.cartesiaTtsWs.send(JSON.stringify({
                    ...ttsVoiceConfig,
                    transcript: content,
                    context_id: pipelineContextId,
                    continue: true
                  }));
                }
              }
            } catch (e) {
              this.log.error('LLM parse error', { error: e, line: json });
            }
          }
        }
      }

      // Guard: check if still current at completion
      if (pipelineContextId !== this.currentContextId) {
        this.log.info('Pipeline superseded at completion', { pipelineContextId });
        return;
      }

      // Finalize TTS — empty transcript, continue: false
      if (this.cartesiaTtsWs && this.cartesiaTtsWs.readyState === WebSocket.READY_STATE_OPEN) {
        this.cartesiaTtsWs.send(JSON.stringify({
          ...ttsVoiceConfig,
          transcript: "",
          context_id: pipelineContextId,
          continue: false
        }));
      }

      const completionTime = Date.now();
      const totalTime = completionTime - groqRequestStart;
      const tokensPerSecond = Math.round(tokenCount / (totalTime / 1000));
      this.log.info(`LLM stream complete: ${totalTime}ms (${tokenCount} tokens, ${tokensPerSecond} tok/s)`);

      // Commit to conversation history immediately
      this.conversationHistory.push(
        { role: "user", content: text },
        { role: "assistant", content: assistantMessage }
      );
      this.pendingTranscript = "";
      this.log.info('History committed', { turns: this.conversationHistory.length });

      this.log.info('LLM response complete', { preview: assistantMessage.substring(0, 100) + '...' });

      // Send response text to client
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
    const usedChars = this.sessionTotalChars - this.sessionWastedChars;
    const wastePercent = this.sessionTotalChars > 0 ? Math.round(this.sessionWastedChars / this.sessionTotalChars * 100) : 0;
    this.log.info(`💰 SESSION SUMMARY: ${this.sessionTotalChars} chars total, ${usedChars} used, ${this.sessionWastedChars} wasted (${wastePercent}% waste)`);
    this.log.info('WebSocket closed', { code, reason, wasClean });

    // Cleanup Cartesia connections
    if (this.cartesiaSttWs) {
      this.cartesiaSttWs.close();
      this.cartesiaSttWs = null;
    }

    if (this.cartesiaTtsWs) {
      this.cartesiaTtsWs.close();
      this.cartesiaTtsWs = null;
    }

    this.clientWs = null;
  }

  webSocketError(ws, error) {
    this.log.error('WebSocket error', error);
  }
}
