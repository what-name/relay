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

    // Speculative pipeline tracking
    this.pendingTranscript = "";
    this.pipelineRunning = false;
    this.pipelineText = "";

    // History commit tracking (two-event system)
    this.speechEndReceived = false;
    this.lastCompletedResponse = null;
    this.turnComplete = false;  // Prevents late STT is_final from triggering spurious pipelines

    // Cartesia API host (set per-region in fetch() from worker location hint)
    this.cartesiaHost = 'api.cartesia.ai';

    // Conversation state
    this.conversationHistory = [
      { role: "system", content: "You are a helpful, concise AI assistant. Keep responses brief and conversational. You are talking to the user through an audio call, your harness translates their voice to you, and your responses back to speech." }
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

    // Pick Cartesia region based on DO location
    const locationHint = request.headers.get('X-DO-Location') || 'enam';
    const cartesiaRegionMap = {
      'weur': 'api-eu.cartesia.ai',
      'enam': 'api-us.cartesia.ai',
      'wnam': 'api-us.cartesia.ai',
      'oc':   'api-us.cartesia.ai',
    };
    this.cartesiaHost = cartesiaRegionMap[locationHint] || 'api-us.cartesia.ai';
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
          if (this.turnComplete) {
            this.log.info('Ignoring late is_final after turn committed');
            return;
          }
          if (this.lastInterruptTime && Date.now() - this.lastInterruptTime < 300) {
            this.log.info('Ignoring is_final too close to interrupt (stale STT buffer)');
            return;
          }

          this.pendingTranscript = this.pendingTranscript
            ? this.pendingTranscript + " " + data.text
            : data.text;
          this.startSpeculativePipeline(this.pendingTranscript);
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

          this.log.info('TTS 🎬 Generation complete');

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

          // 1. Abort Groq
          if (this.groqAbortController) {
            this.groqAbortController.abort();
            this.groqAbortController = null;
          }

          // 2. Cancel TTS context
          if (this.cartesiaTtsWs && this.cartesiaTtsWs.readyState === WebSocket.READY_STATE_OPEN && this.currentContextId) {
            this.cartesiaTtsWs.send(JSON.stringify({
              context_id: this.currentContextId,
              cancel: true
            }));
          }

          // 3-10. Full state reset
          this.currentContextId = null;
          this.ttsBuffer = new Uint8Array(0);
          this.ttsChunkCount = 0;
          this.pendingTranscript = "";
          this.pipelineRunning = false;
          this.pipelineText = "";
          this.speechEndReceived = false;
          this.lastCompletedResponse = null;
          this.turnComplete = false;
          this.lastInterruptTime = Date.now();

        } else if (data.type === "speech_end") {
          this.log.info('Speech end received');

          // Flush STT
          if (this.cartesiaSttWs && this.cartesiaSttWs.readyState === WebSocket.READY_STATE_OPEN) {
            this.cartesiaSttWs.send("finalize");
          }

          this.speechEndReceived = true;

          // Commit history if pipeline already completed with matching text
          if (this.lastCompletedResponse) {
            if (this.lastCompletedResponse.text === this.pendingTranscript) {
              this.conversationHistory.push(
                { role: "user", content: this.lastCompletedResponse.text },
                { role: "assistant", content: this.lastCompletedResponse.assistantMessage }
              );
              this.log.info('History committed (speech_end after pipeline complete)');
              this.lastCompletedResponse = null;
              this.turnComplete = true;
              this.pendingTranscript = "";
              this.speechEndReceived = false;
              return; // Turn is done, skip restart checks
            } else {
              this.log.info('Pipeline completed with stale text, discarding', {
                pipelineText: this.lastCompletedResponse.text,
                pendingTranscript: this.pendingTranscript
              });
            }
            this.lastCompletedResponse = null;
          }

          // Check if pipeline needs restart with correct text
          if (this.pipelineRunning && this.pipelineText !== this.pendingTranscript) {
            this.log.info('Pipeline text stale, restarting with full text');
            this.startSpeculativePipeline(this.pendingTranscript);
          } else if (!this.pipelineRunning && this.pendingTranscript) {
            this.log.info('No pipeline running, starting with pending text');
            this.startSpeculativePipeline(this.pendingTranscript);
          }
        }
      } catch (error) {
        this.log.error('Failed to parse control message', error);
      }
    }
  }

  startSpeculativePipeline(text) {
    // Always cancel previous pipeline — never let stale TTS burn credits
    // Abort previous pipeline
    if (this.groqAbortController) {
      this.groqAbortController.abort();
      this.groqAbortController = null;
    }

    // Cancel previous TTS context
    if (this.cartesiaTtsWs && this.cartesiaTtsWs.readyState === WebSocket.READY_STATE_OPEN && this.currentContextId) {
      this.log.info('TTS cancel sent', { cancelledContext: this.currentContextId, newText: text.substring(0, 50) });
      this.cartesiaTtsWs.send(JSON.stringify({
        context_id: this.currentContextId,
        cancel: true
      }));
    }

    // Invalidate current context immediately
    this.currentContextId = null;

    // Reset TTS buffer
    this.ttsBuffer = new Uint8Array(0);
    this.ttsChunkCount = 0;

    // Reset timing
    this.firstTtsRequestTime = null;
    this.firstAudioFromTtsTime = null;

    // Create new context
    this.turnCounter++;
    const newCtxId = "turn" + this.turnCounter + "_" + Date.now();
    this.currentContextId = newCtxId;

    // Notify client to clear stale speculative buffer
    if (this.clientWs && this.clientWs.readyState === WebSocket.READY_STATE_OPEN) {
      this.clientWs.send(JSON.stringify({ type: 'new_turn' }));
    }

    this.pipelineText = text;
    this.pipelineRunning = true;
    this.pipelineStartTime = Date.now(); // Track full pipeline latency
    this.runPipeline(text, newCtxId);
  }

  async runPipeline(text, pipelineContextId) {
    if (!text || text.trim().length === 0) {
      this.pipelineRunning = false;
      return;
    }

    this.log.info(`Pipeline started: "${text}" [${pipelineContextId}]`);

    // Build messages WITHOUT mutating conversationHistory (speculative)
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
        this.pipelineRunning = false;
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let assistantMessage = "";
      let buffer = "";
      let firstTokenTime = null;
      let tokenCount = 0;

      // Manual TTS buffering: accumulate first sentence, then stream tokens
      let firstSentenceSent = false;
      let ttsTextBuffer = "";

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

        // Guard: exit if pipeline superseded — don't touch pipelineRunning, new pipeline owns it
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

                if (!firstSentenceSent) {
                  // Buffer tokens until first sentence boundary — gives Cartesia full context
                  ttsTextBuffer += content;

                  const hasClauseEnd = /[.!?,;:](\s|$)/.test(ttsTextBuffer);
                  if (hasClauseEnd || ttsTextBuffer.length > 200) {
                    if (!this.firstTtsRequestTime) {
                      this.firstTtsRequestTime = Date.now();
                    }
                    if (this.cartesiaTtsWs && this.cartesiaTtsWs.readyState === WebSocket.READY_STATE_OPEN) {
                      this.cartesiaTtsWs.send(JSON.stringify({
                        ...ttsVoiceConfig,
                        transcript: ttsTextBuffer,
                        context_id: pipelineContextId,
                        continue: true,
                        max_buffer_delay_ms: 0
                      }));
                    }
                    const sentenceBufferingTime = Date.now() - firstTokenTime;
                    const totalToFirstTts = Date.now() - groqRequestStart;
                    this.log.metric('Sentence buffering (first token → first TTS send)', sentenceBufferingTime);
                    this.log.metric('Total Groq→TTS (request → first TTS send)', totalToFirstTts);
                    this.log.info('TTS first sentence sent', { chars: ttsTextBuffer.length, text: ttsTextBuffer.substring(0, 80) });
                    firstSentenceSent = true;
                    ttsTextBuffer = "";
                  }
                } else {
                  // After first sentence: stream tokens directly, no Cartesia buffering
                  if (!this.firstTtsRequestTime) {
                    this.firstTtsRequestTime = Date.now();
                  }
                  if (this.cartesiaTtsWs && this.cartesiaTtsWs.readyState === WebSocket.READY_STATE_OPEN) {
                    this.cartesiaTtsWs.send(JSON.stringify({
                      ...ttsVoiceConfig,
                      transcript: content,
                      context_id: pipelineContextId,
                      continue: true,
                      max_buffer_delay_ms: 0
                    }));
                  }
                }
              }
            } catch (e) {
              this.log.error('LLM parse error', { error: e, line: json });
            }
          }
        }
      }

      // Guard: check if still current at completion — don't touch pipelineRunning, new pipeline owns it
      if (pipelineContextId !== this.currentContextId) {
        this.log.info('Pipeline superseded at completion', { pipelineContextId });
        return;
      }

      // Flush any remaining buffered text (short response that never hit sentence boundary)
      if (ttsTextBuffer.length > 0) {
        if (!this.firstTtsRequestTime) {
          this.firstTtsRequestTime = Date.now();
        }
        if (this.cartesiaTtsWs && this.cartesiaTtsWs.readyState === WebSocket.READY_STATE_OPEN) {
          this.cartesiaTtsWs.send(JSON.stringify({
            ...ttsVoiceConfig,
            transcript: ttsTextBuffer,
            context_id: pipelineContextId,
            continue: true,
            max_buffer_delay_ms: 0
          }));
          this.log.info('TTS flushed remaining buffer', { chars: ttsTextBuffer.length });
        }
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

      // Store completed response for history commit
      this.lastCompletedResponse = { text, assistantMessage };
      this.pipelineRunning = false;

      // Only commit/display if this pipeline's text matches the final accumulated text
      const isCurrentText = (text === this.pendingTranscript);

      if (isCurrentText && this.speechEndReceived) {
        this.conversationHistory.push(
          { role: "user", content: text },
          { role: "assistant", content: assistantMessage }
        );
        this.log.info('History committed (pipeline complete after speech_end)');
        this.lastCompletedResponse = null;
        this.turnComplete = true;
        this.pendingTranscript = "";
        this.speechEndReceived = false;
      } else if (!isCurrentText) {
        this.log.info('Pipeline completed with stale text, suppressing response', {
          pipelineText: text,
          pendingTranscript: this.pendingTranscript
        });
        // If speech_end already received, we need to restart with the correct text
        // Otherwise the system deadlocks — no pipeline running, no one to trigger a new one
        if (this.speechEndReceived && this.pendingTranscript) {
          this.log.info('Restarting pipeline with correct text after stale completion');
          this.startSpeculativePipeline(this.pendingTranscript);
        }
      }

      this.log.info('LLM response complete', { preview: assistantMessage.substring(0, 100) + '...' });

      // Only send response text for the correct (non-stale) pipeline
      if (isCurrentText && this.clientWs && this.clientWs.readyState === WebSocket.READY_STATE_OPEN) {
        this.clientWs.send(JSON.stringify({
          type: 'response',
          text: assistantMessage
        }));
      }

    } catch (error) {
      if (error.name === 'AbortError') {
        this.log.info('LLM request aborted');
        // Only reset if this pipeline is still current — aborted pipeline must not clobber new one
        if (pipelineContextId === this.currentContextId) {
          this.pipelineRunning = false;
        }
        return;
      }

      this.log.error('LLM error', error);
      if (pipelineContextId === this.currentContextId) {
        this.pipelineRunning = false;
      }

      if (this.clientWs && this.clientWs.readyState === WebSocket.READY_STATE_OPEN) {
        this.clientWs.send(JSON.stringify({
          type: 'error',
          message: `LLM Error: ${error.message}`
        }));
      }
    }
  }

  webSocketClose(ws, code, reason, wasClean) {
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
