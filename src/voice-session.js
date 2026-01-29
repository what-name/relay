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

    // TTS chunk buffering for smooth playback
    this.ttsBuffer = new Uint8Array(0);
    this.ttsChunkCount = 0;

    // Timing measurements - old system (for logging)
    this.turnStartTime = null;
    this.ttfaTime = null;

    // Pipeline timing tracking (new comprehensive system)
    this.pipelineTimings = null;
    this.sttDuration = null;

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

    this.log.info('Client WebSocket accepted');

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
    const sttUrl = `wss://api.cartesia.ai/stt/websocket?${sttParams.toString()}`;
    this.cartesiaSttWs = new WebSocket(sttUrl);

    this.cartesiaSttWs.addEventListener('open', () => {
      this.log.info('STT connected with config in URL');
    });

    this.cartesiaSttWs.addEventListener('message', (event) => {
      try {
        const data = JSON.parse(event.data);

        if (data.type === "transcript" && data.is_final) {
          this.log.info('STT transcript', { text: data.text });

          // Store STT duration from Cartesia metadata
          if (data.duration) {
            this.sttDuration = Math.round(data.duration * 1000);
            this.log.timing('🎤 STT duration', this.sttDuration);
          }

          // Send transcript to client UI
          if (this.clientWs && this.clientWs.readyState === WebSocket.READY_STATE_OPEN) {
            this.clientWs.send(JSON.stringify({
              type: 'transcript',
              text: data.text
            }));
          }

          this.handleTranscript(data.text);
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
    const ttsUrl = `wss://api.cartesia.ai/tts/websocket?api_key=${this.env.CARTESIA_API_KEY}&cartesia_version=2024-06-10`;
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

          // Track Time To First Audio (backend received first TTS chunk)
          if (!this.ttfaTime && this.turnStartTime) {
            this.ttfaTime = Date.now() - this.turnStartTime;
            this.pipelineTimings.ttsFirstAudioAt = Date.now();
            this.log.timing('🔊 TTFA (TTS First Audio from Cartesia)', this.ttfaTime);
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
              const sendTime = Date.now();

              // Send pipeline metadata BEFORE first audio chunk
              if (this.ttsChunkCount === 0 && this.pipelineTimings) {
                this.pipelineTimings.firstAudioSentAt = sendTime;

                // Calculate durations
                const durations = {
                  stt: this.pipelineTimings.sttDuration,
                  llmTTFT: this.pipelineTimings.llmFirstTokenAt - this.pipelineTimings.transcriptReceivedAt,
                  llmTotal: this.pipelineTimings.llmCompleteAt - this.pipelineTimings.transcriptReceivedAt,
                  ttsTTFA: this.pipelineTimings.ttsFirstAudioAt - this.pipelineTimings.llmFirstTokenAt,
                  backendBuffering: sendTime - this.pipelineTimings.ttsFirstAudioAt,
                  backendTotal: sendTime - this.pipelineTimings.transcriptReceivedAt
                };

                // Send metadata message with timing data
                this.clientWs.send(JSON.stringify({
                  type: 'pipeline_metadata',
                  durations: durations,
                  timestamps: {
                    transcriptReceivedAt: this.pipelineTimings.transcriptReceivedAt,
                    firstAudioSentAt: sendTime
                  }
                }));

                this.log.info('Sent pipeline metadata to client', durations);
              }

              // Now send the audio chunk
              this.clientWs.send(chunk.buffer);

              if (this.ttsChunkCount === 0 && this.turnStartTime) {
                const timeToFirstChunkSent = sendTime - this.turnStartTime;
                const audioDurationMs = Math.round(chunk.length / 2 / 24000 * 1000);
                this.log.info(`🔊 Sent FIRST buffered chunk to client: ${chunk.length} bytes (${audioDurationMs}ms audio) - ${timeToFirstChunkSent}ms from transcript`);
              } else {
                const audioDurationMs = Math.round(chunk.length / 2 / 24000 * 1000);
                this.log.info(`🔊 Sent buffered chunk ${this.ttsChunkCount}: ${chunk.length} bytes (${audioDurationMs}ms)`);
              }
            }

            this.ttsChunkCount++;
          }

        } else if (data.type === "done" && data.done) {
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
        if (data.type === "interrupt") {
          this.log.info('Interrupt received - canceling');

          // Cancel Groq fetch
          if (this.groqAbortController) {
            this.groqAbortController.abort();
            this.groqAbortController = null;
          }

          // Cancel Cartesia TTS
          if (this.cartesiaTtsWs && this.currentContextId) {
            this.cartesiaTtsWs.send(JSON.stringify({
              context_id: this.currentContextId,
              cancel: true
            }));
          }
        }
      } catch (error) {
        this.log.error('Failed to parse control message', error);
      }
    }
  }

  async handleTranscript(text) {
    if (!text || text.trim().length === 0) {
      return;
    }

    const startTime = Date.now();
    this.turnStartTime = startTime;
    this.ttfaTime = null;
    this.log.info(`⏱️ Backend received transcript: "${text}"`);
    this.log.info(`⏱️ Starting pipeline at ${new Date().toISOString()}`);

    // Initialize pipeline timing tracking for this turn
    this.pipelineTimings = {
      transcriptReceivedAt: startTime,
      sttDuration: this.sttDuration || null,
      llmStartAt: null,
      llmFirstTokenAt: null,
      llmCompleteAt: null,
      ttsFirstAudioAt: null,
      firstAudioSentAt: null
    };

    // Reset TTS buffer state for new turn
    this.ttsBuffer = new Uint8Array(0);
    this.ttsChunkCount = 0;

    // Add user message to conversation history
    this.conversationHistory.push({ role: "user", content: text });

    this.log.info('LLM sending to Groq', { text });

    try {
      // Create AbortController for canceling Groq request
      this.groqAbortController = new AbortController();

      // Track LLM start time
      this.pipelineTimings.llmStartAt = Date.now();

      // Stream LLM response from Groq
      const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${this.env.GROQ_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: "llama-3.3-70b-versatile",
          messages: this.conversationHistory,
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

      const groqResponseTime = Date.now();
      this.log.timing('⚡ Groq response started', groqResponseTime - startTime);

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let assistantMessage = "";
      this.currentContextId = `turn_${Date.now()}`;
      let buffer = "";  // Buffer for incomplete SSE lines
      let firstTokenTime = null;
      let ttfaTime = null;
      let tokenCount = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        // Append new data to buffer, keeping stream alive for incomplete chunks
        buffer += decoder.decode(value, { stream: true });

        // Split by newlines, but keep last incomplete line in buffer
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";  // Keep incomplete line for next iteration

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
                  this.pipelineTimings.llmFirstTokenAt = firstTokenTime;
                  this.log.metric('TTFT (Time To First Token)', firstTokenTime - startTime);
                }

                assistantMessage += content;

                // Stream to TTS immediately with full config
                if (this.cartesiaTtsWs && this.cartesiaTtsWs.readyState === WebSocket.READY_STATE_OPEN) {
                  this.cartesiaTtsWs.send(JSON.stringify({
                    model_id: "sonic-3",
                    transcript: content,
                    voice: {
                      mode: "id",
                      id: "a0e99841-438c-4a64-b679-ae501e7d6091"
                    },
                    generation_config: {
                      speed: 1.0
                    },
                    output_format: {
                      container: "raw",
                      encoding: "pcm_s16le",
                      sample_rate: 24000
                    },
                    language: "en",
                    context_id: this.currentContextId,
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

      // Finalize TTS with full config
      if (this.cartesiaTtsWs && this.cartesiaTtsWs.readyState === WebSocket.READY_STATE_OPEN) {
        this.cartesiaTtsWs.send(JSON.stringify({
          model_id: "sonic-3",
          transcript: "",
          voice: {
            mode: "id",
            id: "a0e99841-438c-4a64-b679-ae501e7d6091"
          },
          generation_config: {
            speed: 1.0
          },
          output_format: {
            container: "raw",
            encoding: "pcm_s16le",
            sample_rate: 24000
          },
          language: "en",
          context_id: this.currentContextId,
          continue: false
        }));
      }

      const completionTime = Date.now();
      this.pipelineTimings.llmCompleteAt = completionTime;
      const totalTime = completionTime - startTime;
      const tokensPerSecond = Math.round(tokenCount / (totalTime / 1000));

      this.log.info(`✅ LLM stream complete: ${totalTime}ms (${tokenCount} tokens, ${tokensPerSecond} tok/s)`);
      this.log.info('📊 Backend pipeline summary:');
      this.log.info(`  - Groq response start: ${groqResponseTime - startTime}ms`);
      if (firstTokenTime) {
        this.log.info(`  - TTFT (First Token): ${firstTokenTime - startTime}ms`);
      }
      if (this.ttfaTime) {
        this.log.info(`  - TTFA (First Audio from TTS): ${this.ttfaTime}ms`);
      }
      this.log.info(`  - Total backend time: ${totalTime}ms`);

      // Save assistant response to history
      this.conversationHistory.push({ role: "assistant", content: assistantMessage });
      this.log.info('LLM response complete', { preview: assistantMessage.substring(0, 100) + '...' });

      // Send response to client UI
      if (this.clientWs && this.clientWs.readyState === WebSocket.READY_STATE_OPEN) {
        this.clientWs.send(JSON.stringify({
          type: 'response',
          text: assistantMessage
        }));
      }

    } catch (error) {
      // Handle abort gracefully (not an error)
      if (error.name === 'AbortError') {
        this.log.info('LLM request aborted');
        return;
      }

      this.log.error('LLM error', error);

      // Send error to client UI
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
