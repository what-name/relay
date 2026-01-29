import { DurableObject } from "cloudflare:workers";

export class VoiceSession extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);

    this.ctx = ctx;
    this.env = env;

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

    // Timing measurements
    this.turnStartTime = null;
    this.ttfaTime = null;

    // Conversation state
    this.conversationHistory = [
      { role: "system", content: "You are a helpful, concise AI assistant. Keep responses brief and conversational. You are talking to the user through an audio call, your harness translates their voice to you, and your responses back to speech." }
    ];

    console.log('[VoiceSession] Initialized');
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

    console.log('[VoiceSession] Client WebSocket accepted');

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
      console.log('[STT] Connected with config in URL');
    });

    this.cartesiaSttWs.addEventListener('message', (event) => {
      try {
        const data = JSON.parse(event.data);

        if (data.type === "transcript" && data.is_final) {
          console.log('[STT] Transcript:', data.text);
          console.log(`[TIMING] 🎤 STT duration: ${data.duration ? (data.duration * 1000).toFixed(0) : 'N/A'}ms`);

          // Send transcript to client UI
          if (this.clientWs && this.clientWs.readyState === WebSocket.READY_STATE_OPEN) {
            this.clientWs.send(JSON.stringify({
              type: 'transcript',
              text: data.text
            }));
          }

          this.handleTranscript(data.text);
        } else if (data.type === "error") {
          console.error('[STT] Error:', data);

          // Send error to client UI
          if (this.clientWs && this.clientWs.readyState === WebSocket.READY_STATE_OPEN) {
            this.clientWs.send(JSON.stringify({
              type: 'error',
              message: `STT Error: ${data.message || JSON.stringify(data)}`
            }));
          }
        } else if (data.type === "done") {
          console.log('[STT] Session ended');
        }
      } catch (error) {
        console.error('[STT] Parse error:', error);
      }
    });

    this.cartesiaSttWs.addEventListener('error', (error) => {
      console.error('[STT] WebSocket error:', error);
    });

    this.cartesiaSttWs.addEventListener('close', (event) => {
      console.log('[STT] WebSocket closed:', event.code, event.reason);
    });

    // Initialize TTS WebSocket
    // TTS doesn't need initial config - config is sent with each generation request
    const ttsUrl = `wss://api.cartesia.ai/tts/websocket?api_key=${this.env.CARTESIA_API_KEY}&cartesia_version=2024-06-10`;
    this.cartesiaTtsWs = new WebSocket(ttsUrl);

    this.cartesiaTtsWs.addEventListener('open', () => {
      console.log('[TTS] Connected - ready to receive text');
    });

    this.cartesiaTtsWs.addEventListener('message', (event) => {
      try {
        // CRITICAL: Cartesia sends JSON with Base64-encoded audio, NOT raw binary!
        const data = JSON.parse(event.data);

        if (data.type === "chunk" && data.data) {
          // Filter chunks by context_id to prevent audio mixing on interrupts
          if (data.context_id !== this.currentContextId) {
            console.log('[TTS] Skipping chunk from old context:', data.context_id);
            return;
          }

          // Track Time To First Audio (backend received first TTS chunk)
          if (!this.ttfaTime && this.turnStartTime) {
            this.ttfaTime = Date.now() - this.turnStartTime;
            console.log(`[TIMING] 🔊 TTFA (TTS First Audio from Cartesia): ${this.ttfaTime}ms from transcript`);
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
              this.clientWs.send(chunk.buffer);

              if (this.ttsChunkCount === 0 && this.turnStartTime) {
                const timeToFirstChunkSent = sendTime - this.turnStartTime;
                console.log(`[TTS] 🔊 Sent FIRST buffered chunk to client: ${chunk.length} bytes (${(chunk.length / 2 / 24000 * 1000).toFixed(0)}ms audio) - ${timeToFirstChunkSent}ms from transcript`);
              } else {
                console.log(`[TTS] 🔊 Sent buffered chunk ${this.ttsChunkCount}: ${chunk.length} bytes (${(chunk.length / 2 / 24000 * 1000).toFixed(0)}ms)`);
              }
            }

            this.ttsChunkCount++;
          }

        } else if (data.type === "done" && data.done) {
          console.log('[TTS] 🎬 Generation complete');

          // Flush remaining buffer
          if (this.ttsBuffer.length > 0) {
            if (this.clientWs && this.clientWs.readyState === WebSocket.READY_STATE_OPEN) {
              this.clientWs.send(this.ttsBuffer.buffer);
              console.log(`[TTS] 🔊 Flushed final chunk: ${this.ttsBuffer.length} bytes`);
            }
          }

          // Reset buffer state
          this.ttsBuffer = new Uint8Array(0);
          this.ttsChunkCount = 0;

        } else if (data.type === "error") {
          console.error('[TTS] Error:', data);
        }
      } catch (error) {
        console.error('[TTS] Parse error:', error);
      }
    });

    this.cartesiaTtsWs.addEventListener('error', (error) => {
      console.error('[TTS] WebSocket error:', error);
    });

    this.cartesiaTtsWs.addEventListener('close', (event) => {
      console.log('[TTS] WebSocket closed:', event.code, event.reason);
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
          console.log('[Session] Interrupt received - canceling');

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
        console.error('[Session] Failed to parse control message:', error);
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
    console.log(`[TIMING] ⏱️ Backend received transcript: "${text}"`);
    console.log(`[TIMING] ⏱️ Starting pipeline at ${new Date().toISOString()}`);

    // Reset TTS buffer state for new turn
    this.ttsBuffer = new Uint8Array(0);
    this.ttsChunkCount = 0;

    // Add user message to conversation history
    this.conversationHistory.push({ role: "user", content: text });

    console.log('[LLM] Sending to Groq:', text);

    try {
      // Create AbortController for canceling Groq request
      this.groqAbortController = new AbortController();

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
        console.error('[LLM] Error:', response.status, response.statusText);
        return;
      }

      const groqResponseTime = Date.now();
      console.log(`[TIMING] ⚡ Groq response started: ${groqResponseTime - startTime}ms`);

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
                  console.log(`[TIMING] 🎯 TTFT (Time To First Token): ${firstTokenTime - startTime}ms`);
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
              console.error('[LLM] Parse error:', e, 'Line:', json);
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
      const totalTime = completionTime - startTime;
      const tokensPerSecond = Math.round(tokenCount / (totalTime / 1000));

      console.log(`[TIMING] ✅ LLM stream complete: ${totalTime}ms (${tokenCount} tokens, ${tokensPerSecond} tok/s)`);
      console.log(`[TIMING] 📊 Backend pipeline summary:`);
      console.log(`  - Groq response start: ${groqResponseTime - startTime}ms`);
      if (firstTokenTime) {
        console.log(`  - TTFT (First Token): ${firstTokenTime - startTime}ms`);
      }
      if (this.ttfaTime) {
        console.log(`  - TTFA (First Audio from TTS): ${this.ttfaTime}ms`);
      }
      console.log(`  - Total backend time: ${totalTime}ms`);

      // Save assistant response to history
      this.conversationHistory.push({ role: "assistant", content: assistantMessage });
      console.log('[LLM] Response complete:', assistantMessage.substring(0, 100) + '...');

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
        console.log('[LLM] Request aborted');
        return;
      }

      console.error('[LLM] Error:', error);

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
    console.log('[Session] WebSocket closed:', code, reason);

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
    console.error('[Session] WebSocket error:', error);
  }
}
