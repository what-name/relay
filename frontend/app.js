
// =====================================================================
// RELAY APP — Voice session + state wiring
// =====================================================================
//
// Depends on visualizer.js globals:
//   currentState, targetAmplitude, vizConnected
//
// Calls visualizer.js functions:
//   vizBoot(), vizShutdown(), vizSetAnalysers(mic, ai)
//
// =====================================================================

let ws = null;
let audioContext = null;
let mediaStream = null;
let audioWorklet = null;
let isConnected = false;
let vadInstance = null;
let keepaliveInterval = null;

// Analyser nodes for visualizer
let micAnalyserNode = null;
let aiAnalyserNode = null;

// Audio playback state
let isPlaying = false;
let nextScheduledTime = 0;
let activeAudioSources = [];

// Timing tracking for end-to-end latency
let userSpeechEndTime = null;
let hasMeasuredThisTurn = false;
let speechProbDropTime = null;  // When VAD prob first drops below threshold
let isSpeechActive = false;     // Whether VAD thinks we're in speech
let speechEndSentTime = null;   // When speech_end WS message sent
let newTurnReceivedTime = null; // When new_turn received from server
let firstPlayAudioCallTime = null; // When playAudio() first called this turn

// Speculative buffer + gate (frontend gate pattern)
let speculativeBuffer = [];
let gateOpen = false;
let firstAudioReceivedTime = null;

// Echo protection — mute-and-verify during AI playback
let aiGainNode = null;
let interruptDeferred = false;
let deferredMuteTime = null;

// Handle user speech start (interrupt) — close gate, clear buffer
function handleUserSpeechStart() {
    if (!ws || !isConnected) return;

    // Echo protection: if AI is playing, mute output and defer the interrupt.
    // After muting, echo stops immediately. If onSpeechEnd fires quickly
    // (~330ms = silence detection + redemption), it was echo. If speech
    // continues longer, it's a real user interrupt.
    if (isPlaying && aiGainNode) {
        console.log('[VAD] AI playing — muting output, deferring interrupt');
        aiGainNode.gain.value = 0;
        interruptDeferred = true;
        deferredMuteTime = Date.now();
        currentState = 'human';
        targetAmplitude = 0.6;
        return;
    }

    // Normal interrupt flow (AI not playing)
    executeInterrupt();
}

// Execute a confirmed interrupt — stop audio, notify server
function executeInterrupt() {
    currentState = 'human';
    targetAmplitude = 0.6;

    gateOpen = false;
    speculativeBuffer = [];

    userSpeechEndTime = null;
    hasMeasuredThisTurn = false;
    firstAudioReceivedTime = null;
    speechProbDropTime = null;
    speechEndSentTime = null;
    newTurnReceivedTime = null;
    firstPlayAudioCallTime = null;

    stopAllAudio();

    ws.send(JSON.stringify({ type: 'interrupt' }));
    console.log('[Interrupt] Sent interrupt, gate closed, state → human');
}

// Stop all audio playback immediately
function stopAllAudio() {
    console.log('[Audio] Stopping all audio (' + activeAudioSources.length + ' sources)');

    activeAudioSources.forEach(source => {
        try {
            source.stop();
        } catch (e) {
            // Already stopped
        }
    });

    activeAudioSources = [];
    isPlaying = false;
    nextScheduledTime = 0;

    console.log('[Audio] All audio stopped and schedule cleared');
}

// --- Click handler for main button (single control for start/stop) ---

document.getElementById('main-status').addEventListener('click', function() {
    if (isConnected) {
        endCall();
    } else if (!audioContext) {
        // Guard: audioContext exists while connecting but before isConnected is set
        startCall();
    }
});

async function startCall() {
    try {
        // Immediate UI feedback
        const statusEl = document.getElementById('main-status');
        statusEl.textContent = 'CONNECTING';
        statusEl.classList.remove('pre-call');
        document.getElementById('connection-status').textContent = 'CONNECTING';

        // Initialize audio context at native sample rate
        audioContext = new (window.AudioContext || window.webkitAudioContext)();
        console.log('[Audio] Context sample rate:', audioContext.sampleRate);

        // Get microphone access
        mediaStream = await navigator.mediaDevices.getUserMedia({
            audio: {
                channelCount: 1,
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true
            }
        });

        // Initialize VAD
        console.log('[VAD] Initializing Silero VAD...');
        try {
            vadInstance = await vad.MicVAD.new({
                stream: mediaStream,
                onSpeechStart: () => {
                    isSpeechActive = true;
                    speechProbDropTime = null;
                    console.log('[VAD] User started speaking — interrupt');
                    handleUserSpeechStart();
                },
                onSpeechEnd: (audio) => {
                    isSpeechActive = false;

                    // Resolve deferred interrupt (echo protection)
                    if (interruptDeferred) {
                        const timeSinceMute = Date.now() - deferredMuteTime;
                        interruptDeferred = false;
                        deferredMuteTime = null;

                        if (timeSinceMute < 500) {
                            // Short speech after mute — echo stopped when we muted,
                            // so VAD detected silence quickly. Resume AI playback.
                            console.log(`[VAD] Echo detected (${timeSinceMute}ms after mute) — resuming AI playback`);
                            aiGainNode.gain.value = 1;
                            currentState = 'ai';
                            targetAmplitude = 0.5;
                            speechProbDropTime = null;
                            return;
                        }

                        // Speech continued well after mute — real user interrupt.
                        // Stop old AI audio, then fall through to normal speech_end flow.
                        console.log(`[VAD] Real interrupt confirmed (${timeSinceMute}ms after mute)`);
                        aiGainNode.gain.value = 1;
                        stopAllAudio();
                        gateOpen = false;
                        speculativeBuffer = [];
                        firstAudioReceivedTime = null;
                        firstPlayAudioCallTime = null;
                        // Don't send interrupt — speech_end below will trigger
                        // startPipelineFromSpeechEnd on the server, which cancels
                        // the old pipeline and starts the new one.
                    }

                    // Normal onSpeechEnd flow
                    userSpeechEndTime = Date.now();
                    hasMeasuredThisTurn = false;

                    const vadOverhead = speechProbDropTime ? (userSpeechEndTime - speechProbDropTime) : null;
                    console.log(`[TIMING] ──────── TURN TIMING ────────`);
                    console.log(`[TIMING] 🔴 onSpeechEnd fired` +
                        (vadOverhead !== null ? ` (${vadOverhead}ms after silence first detected)` : ' (no silence tracking)'));

                    // Open the gate — play buffered audio immediately
                    gateOpen = true;
                    const bufferedCount = speculativeBuffer.length;
                    speculativeBuffer.forEach(chunk => playAudio(chunk));
                    speculativeBuffer = [];

                    // If no buffered audio arrived, go to idle (silence)
                    if (bufferedCount === 0 && activeAudioSources.length === 0) {
                        currentState = 'idle';
                        targetAmplitude = 0.1;
                    }

                    // Tell server the user is done
                    if (ws && ws.readyState === WebSocket.OPEN) {
                        ws.send(JSON.stringify({ type: 'speech_end' }));
                        speechEndSentTime = Date.now();
                        console.log(`[TIMING] 📤 speech_end sent to server`);
                    }
                    console.log('[VAD] Gate opened, flushed ' + bufferedCount + ' buffered chunks');
                },
                onFrameProcessed: (probs) => {
                    if (isSpeechActive && probs.isSpeech < 0.50 && !speechProbDropTime) {
                        speechProbDropTime = Date.now();
                        console.log(`[TIMING] 🟡 VAD silence detected (prob: ${probs.isSpeech.toFixed(3)}) — redemption countdown starts`);
                    }
                    if (isSpeechActive && probs.isSpeech >= 0.50 && speechProbDropTime) {
                        speechProbDropTime = null;
                    }
                },
                positiveSpeechThreshold: 0.50,
                negativeSpeechThreshold: 0.30,
                redemptionMs: 300,
                minSpeechMs: 250,
                onnxWASMBasePath: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.23.2/dist/',
                baseAssetPath: 'https://cdn.jsdelivr.net/npm/@ricky0123/vad-web@0.0.30/dist/'
            });
            vadInstance.start();
            console.log('[VAD] Started successfully');
        } catch (e) {
            console.error('[VAD] Failed to initialize:', e);
        }

        // Connect to WebSocket
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = `${protocol}//${window.location.host}/ws`;
        ws = new WebSocket(wsUrl);

        ws.binaryType = 'arraybuffer';

        ws.onopen = () => {
            console.log('[WS] Connected');
            isConnected = true;

            // --- Create analyser nodes ---

            // Mic analyser: second MediaStreamSource from same stream
            micAnalyserNode = audioContext.createAnalyser();
            micAnalyserNode.fftSize = 512;
            micAnalyserNode.smoothingTimeConstant = 0.7;
            micAnalyserNode.minDecibels = -90;
            micAnalyserNode.maxDecibels = -25;

            const micSource2 = audioContext.createMediaStreamSource(mediaStream);
            micSource2.connect(micAnalyserNode);
            // Not connected to destination — visualization only

            // AI analyser: TTS audio routes through this
            aiAnalyserNode = audioContext.createAnalyser();
            aiAnalyserNode.fftSize = 512;
            aiAnalyserNode.smoothingTimeConstant = 0.7;
            aiAnalyserNode.minDecibels = -90;
            aiAnalyserNode.maxDecibels = -25;

            // GainNode for echo protection — mutes TTS output to break echo loop
            aiGainNode = audioContext.createGain();
            aiAnalyserNode.connect(aiGainNode);
            aiGainNode.connect(audioContext.destination);

            // Hand analysers to visualizer
            vizSetAnalysers(micAnalyserNode, aiAnalyserNode);

            // Trigger boot animation
            vizBoot();

            // Log audio output latency
            const baseLat = audioContext.baseLatency || 0;
            const outLat = audioContext.outputLatency || 0;
            console.log(`[Audio] Output latency — baseLatency: ${(baseLat * 1000).toFixed(1)}ms, outputLatency: ${(outLat * 1000).toFixed(1)}ms, total: ${((baseLat + outLat) * 1000).toFixed(1)}ms`);

            // Start sending audio to server
            startAudioCapture();

            // Keep Durable Object alive
            keepaliveInterval = setInterval(() => {
                if (ws && ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({ type: 'ping' }));
                }
            }, 25000);
        };

        ws.onmessage = async (event) => {
            if (event.data instanceof ArrayBuffer) {
                // Track when first audio chunk arrives
                if (!firstAudioReceivedTime) {
                    firstAudioReceivedTime = Date.now();
                    if (userSpeechEndTime) {
                        console.log(`[TIMING] 📥 First audio binary: ${event.data.byteLength} bytes (+${firstAudioReceivedTime - userSpeechEndTime}ms from onSpeechEnd)`);
                    }
                }
                // Audio from TTS — gate controls play vs buffer
                if (gateOpen) {
                    playAudio(event.data);
                } else {
                    speculativeBuffer.push(event.data);
                }
            } else {
                try {
                    const data = JSON.parse(event.data);

                    if (data.type === 'new_turn') {
                        newTurnReceivedTime = Date.now();
                        if (userSpeechEndTime) {
                            console.log(`[TIMING] 📥 new_turn received (+${newTurnReceivedTime - userSpeechEndTime}ms from onSpeechEnd)`);
                        }
                        speculativeBuffer = [];
                        firstAudioReceivedTime = null;
                        firstPlayAudioCallTime = null;
                        if (gateOpen) {
                            stopAllAudio();
                            // After stopping stale audio, go idle
                            currentState = 'idle';
                            targetAmplitude = 0.1;
                        }
                        console.log('[WS] New turn — cleared speculative buffer' + (gateOpen ? ' + stopped audio' : ''));
                    } else if (data.type === 'transcript') {
                        console.log('[WS] 🔵🎙️ Transcript:', data.text);
                    } else if (data.type === 'response') {
                        console.log('[WS] 🤖🔊 Response:', data.text);
                    } else if (data.type === 'error') {
                        console.log('[WS] Error:', data.message);
                    }
                } catch (e) {
                    console.error('[WS] Parse error:', e);
                }
            }
        };

        ws.onerror = (error) => {
            console.error('[WS] Error:', error);
        };

        ws.onclose = () => {
            console.log('[WS] Closed');
            // Only trigger endCall if not already ending (user-initiated close
            // nulls onclose before calling ws.close, so this only fires for
            // server-initiated disconnects)
            endCall();
        };

    } catch (error) {
        console.error('Failed to start call:', error);
        // Reset UI on failure
        const statusEl2 = document.getElementById('main-status');
        statusEl2.textContent = 'START CALL';
        statusEl2.classList.add('pre-call');
        document.getElementById('connection-status').textContent = 'OFFLINE';
        if (audioContext) {
            audioContext.close();
            audioContext = null;
        }
    }
}

function startAudioCapture() {
    const source = audioContext.createMediaStreamSource(mediaStream);
    const processor = audioContext.createScriptProcessor(4096, 1, 1);

    const sourceSampleRate = audioContext.sampleRate;
    const targetSampleRate = 16000;
    const sampleRateRatio = sourceSampleRate / targetSampleRate;

    processor.onaudioprocess = (e) => {
        if (ws && ws.readyState === WebSocket.OPEN) {
            const inputData = e.inputBuffer.getChannelData(0);

            // Resample to 16kHz
            const outputLength = Math.floor(inputData.length / sampleRateRatio);
            const resampled = new Float32Array(outputLength);

            for (let i = 0; i < outputLength; i++) {
                const srcIndex = Math.floor(i * sampleRateRatio);
                resampled[i] = inputData[srcIndex];
            }

            // Convert Float32 to Int16 for STT
            const int16Data = new Int16Array(resampled.length);
            for (let i = 0; i < resampled.length; i++) {
                const s = Math.max(-1, Math.min(1, resampled[i]));
                int16Data[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
            }

            ws.send(int16Data.buffer);
        }
    };

    source.connect(processor);
    processor.connect(audioContext.destination);

    audioWorklet = { source, processor };
}

function playAudio(arrayBuffer) {
    const isFirstChunk = !firstPlayAudioCallTime;
    const playStart = Date.now();
    if (isFirstChunk) firstPlayAudioCallTime = playStart;

    // Convert Int16 PCM to Float32 for Web Audio API
    const int16Array = new Int16Array(arrayBuffer);
    const float32Array = new Float32Array(int16Array.length);

    for (let i = 0; i < int16Array.length; i++) {
        float32Array[i] = int16Array[i] / (int16Array[i] < 0 ? 0x8000 : 0x7FFF);
    }

    const conversionDone = Date.now();

    // Create audio buffer at TTS sample rate (24kHz)
    const audioBuffer = audioContext.createBuffer(1, float32Array.length, 24000);
    audioBuffer.getChannelData(0).set(float32Array);

    const bufferDone = Date.now();

    // Set state to AI (cyan) when playing TTS
    currentState = 'ai';
    targetAmplitude = 0.5;

    // Calculate precise start time for gapless playback
    const now = audioContext.currentTime;
    const startTime = Math.max(now, nextScheduledTime);

    // Detailed timing summary for first chunk only
    if (isFirstChunk && userSpeechEndTime) {
        const baseLatency = audioContext.baseLatency || 0;
        const outputLatency = audioContext.outputLatency || 0;
        const audioOutputMs = Math.round((baseLatency + outputLatency) * 1000);
        const scheduleDelay = Math.round((startTime - now) * 1000);
        const vadOverhead = (speechProbDropTime && speechProbDropTime < userSpeechEndTime)
            ? userSpeechEndTime - speechProbDropTime : 0;
        const networkAndBackend = firstAudioReceivedTime ? firstAudioReceivedTime - userSpeechEndTime : 0;
        const audioProcessing = bufferDone - playStart;
        const totalFromSpeechEnd = bufferDone - userSpeechEndTime;

        console.log(`[TIMING] 🔊 First chunk: ${arrayBuffer.byteLength} bytes (${Math.round(audioBuffer.duration * 1000)}ms audio)`);
        console.log(`[TIMING]    PCM→Float32: ${conversionDone - playStart}ms | Buffer create: ${bufferDone - conversionDone}ms`);
        console.log(`[TIMING]    Schedule: delay=${scheduleDelay}ms from now`);
        console.log(`[TIMING] ─── LATENCY SUMMARY ───`);
        console.log(`[TIMING]  VAD redemption overhead:  ${vadOverhead}ms`);
        console.log(`[TIMING]  Network + backend:        ${networkAndBackend}ms`);
        console.log(`[TIMING]  Audio processing:         ${audioProcessing}ms`);
        console.log(`[TIMING]  Audio output latency:     ~${audioOutputMs}ms`);
        console.log(`[TIMING]  Schedule delay:           ${scheduleDelay}ms`);
        console.log(`[TIMING]  ──────────────────────────`);
        console.log(`[TIMING]  MEASURED (speechEnd→now): ${totalFromSpeechEnd}ms`);
        console.log(`[TIMING]  EST. PERCEIVED TOTAL:     ~${totalFromSpeechEnd + vadOverhead + audioOutputMs + scheduleDelay}ms`);
        console.log(`[TIMING]  ──────────────────────────`);
        hasMeasuredThisTurn = true;
    }

    // Create and schedule source — route through AI analyser
    const source = audioContext.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(aiAnalyserNode); // → aiAnalyserNode → destination
    source.start(startTime);

    activeAudioSources.push(source);

    nextScheduledTime = startTime + audioBuffer.duration;

    if (!isPlaying) {
        isPlaying = true;
    }

    source.onended = () => {
        const index = activeAudioSources.indexOf(source);
        if (index > -1) {
            activeAudioSources.splice(index, 1);
        }

        // Only transition to idle if AI was speaking naturally to completion.
        // If state is 'human' (user interrupted), don't override — the interrupt
        // already set the correct state. The onended callbacks from stopAllAudio()
        // fire asynchronously and would clobber it.
        if (currentState === 'ai' && activeAudioSources.length === 0 && audioContext && audioContext.currentTime >= nextScheduledTime - 0.01) {
            isPlaying = false;
            currentState = 'idle';
            targetAmplitude = 0.1;
        }
    };
}

let isEndingCall = false;

async function endCall() {
    if (isEndingCall) return;
    isEndingCall = true;

    if (keepaliveInterval) {
        clearInterval(keepaliveInterval);
        keepaliveInterval = null;
    }

    // Stop audio playback BEFORE closing context (sources need a live context)
    stopAllAudio();

    if (ws) {
        ws.onclose = null; // Prevent ws.onclose from re-triggering endCall
        ws.close();
        ws = null;
    }

    if (vadInstance) {
        vadInstance.destroy();
        vadInstance = null;
        console.log('[VAD] Destroyed');
    }

    if (audioWorklet) {
        audioWorklet.processor.disconnect();
        audioWorklet.source.disconnect();
        audioWorklet = null;
    }

    if (mediaStream) {
        mediaStream.getTracks().forEach(track => track.stop());
        mediaStream = null;
    }

    if (audioContext) {
        await audioContext.close();
        audioContext = null;
    }

    speculativeBuffer = [];
    gateOpen = false;
    isPlaying = false;
    nextScheduledTime = 0;
    isConnected = false;

    micAnalyserNode = null;
    aiAnalyserNode = null;
    aiGainNode = null;
    interruptDeferred = false;
    deferredMuteTime = null;

    // Trigger visualizer shutdown animation
    vizShutdown();

    isEndingCall = false;
}
