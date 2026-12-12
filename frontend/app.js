
// =====================================================================
// RELAY APP — Voice session + state wiring
// =====================================================================
//
// Depends on visualizer.js globals:
//   currentState, targetAmplitude
//
// Calls visualizer.js functions:
//   vizBoot(), vizShutdown(), vizSetAnalysers(mic, ai)
//
// Turn-taking protocol (client → server):
//   speech_start  VAD heard something that might be speech (flags possible echo of our own voice)
//   pause         VAD saw the first silent frame → server starts STT+LLM+TTS speculatively
//   resume        user kept talking → server discards the speculative turn
//   speech_end    VAD is sure the user finished → the gate opens and buffered audio plays
//   interrupt     real speech (200 ms+) over the AI → server cancels the current turn
//   speech_cancel too short to count as speech (misfire), or our own voice echoing back.
//                 On a misfire the server still answers if the transcript has 2+ words.
// =====================================================================

const VAD_POSITIVE = 0.5;
const VAD_NEGATIVE = 0.35;
const ECHO_TAIL_MS = 600;   // speakers keep playing a little after Web Audio says it's done
const CDN_BASES = [
    {
        name: 'jsdelivr',
        ort: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.23.2/dist/',
        vad: 'https://cdn.jsdelivr.net/npm/@ricky0123/vad-web@0.0.30/dist/',
    },
    {
        name: 'unpkg',
        ort: 'https://unpkg.com/onnxruntime-web@1.23.2/dist/',
        vad: 'https://unpkg.com/@ricky0123/vad-web@0.0.30/dist/',
    },
];
let activeCdn = CDN_BASES[0];
let everConnected = false;
let callNoticeReason = null;

let ws = null;
let audioContext = null;
let mediaStream = null;
let audioCapture = null;
let isConnected = false;
let vadInstance = null;
let keepaliveInterval = null;

let micAnalyserNode = null;
let aiAnalyserNode = null;

// Audio playback
let isPlaying = false;
let nextScheduledTime = 0;
let activeAudioSources = [];

// Speculative gate: audio that arrives before the user has finished is held here
let speculativeBuffer = [];
let gateOpen = false;
let awaitingNewTurn = false;  // drops stale tail audio from a prior turn until server sends new_turn

// Turn-taking + latency
let isSpeechActive = false;
let speechIsReal = false;     // lasted minSpeechMs: only then may it interrupt or start a turn
let playbackEndedAt = 0;
let pauseSent = false;
let silenceStart = null;      // first silent VAD frame of the current utterance
let turnSilenceStart = null;  // silenceStart that belongs to the turn being answered
let misfireAt = null;         // end of the last too-short burst, in case the server answers it
let serverMetrics = null;
let measuredThisTurn = false;

// Echo protection: mute-and-verify during AI playback
let aiGainNode = null;
let interruptDeferred = false;
let deferredMuteTime = null;

const $ = (id) => document.getElementById(id);

function showNotice(msg) {
    const el = $('call-notice');
    if (!el) return;
    el.textContent = msg || '';
    el.classList.toggle('visible', !!msg);
}

function loadScript(src) {
    return new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = src;
        s.onload = resolve;
        s.onerror = () => reject(new Error(`Failed to load ${src}`));
        document.head.appendChild(s);
    });
}

async function ensureVadLoaded() {
    if (typeof vad !== 'undefined' && typeof ort !== 'undefined') return;
    // Primary CDN (cdn.jsdelivr.net) was blocked or slow — fail over to unpkg.com
    const fallback = CDN_BASES[1];
    if (typeof ort === 'undefined') await loadScript(`${fallback.ort}ort.js`);
    if (typeof vad === 'undefined') await loadScript(`${fallback.vad}bundle.min.js`);
    if (typeof vad === 'undefined') throw new Error('Voice detector scripts unavailable');
    activeCdn = fallback;
    reportClientEvent('cdn_failover', { cdn: fallback.name });
}

function friendlyStartError(stage, error) {
    const name = error?.name || '';
    if (stage === 'no_media_devices') return 'Microphone API unavailable in this browser — open relay.nagy.im in Safari or Chrome';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') return 'Microphone access blocked — allow mic permission and try again';
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return 'No microphone found on this device';
    if (name === 'NotReadableError') return 'Microphone is busy in another app — close it and try again';
    if (stage === 'mic_vad' || stage === 'vad_load') return 'Voice detector failed to load — check network or content blocker and retry';
    return 'Could not start call — check mic permission and network, then retry';
}

function sendJson(msg) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function reportClientEvent(kind, detail = {}) {
    try {
        const body = JSON.stringify({
            kind,
            referrer: document.referrer || null,
            viewport: { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio || 1 },
            language: navigator.language || null,
            ...detail,
        });
        if (navigator.sendBeacon) {
            navigator.sendBeacon('/api/client-log', new Blob([body], { type: 'application/json' }));
        } else {
            fetch('/api/client-log', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {});
        }
    } catch {}
}

// --- HUD + captions --------------------------------------------------

function showLatency(totalMs, m) {
    $('hud-total').textContent = `${Math.round(totalMs)} ms`;
    if (m) {
        const net = Math.max(0, totalMs - m.server);
        $('hud-split').textContent = `stt ${m.stt} · llm ${m.llm} · voice ${m.tts} · net+client ${Math.round(net)}`;
    }
    $('hud').classList.add('visible');
}

// Captions are off by default: reading the reply before hearing it breaks the illusion
function caption(who, text) {
    const el = $(who === 'you' ? 'cap-you' : 'cap-ai');
    el.textContent = text;
    $('captions').classList.add('has-text');
}

$('cc-toggle').addEventListener('click', () => {
    const on = $('captions').classList.toggle('cc-on');
    $('cc-toggle').classList.toggle('on', on);
    sendJson({ type: 'cc_toggle', on });
});

// --- Interrupts --------------------------------------------------------

function handleUserSpeechStart() {
    if (!ws || !isConnected) return;

    // If the AI is talking, this may be its own voice leaking into the mic.
    // Mute playback and wait: echo stops right away, a real user keeps talking.
    if (isPlaying && aiGainNode) {
        aiGainNode.gain.value = 0;
        interruptDeferred = true;
        deferredMuteTime = Date.now();
        currentState = 'human';
        targetAmplitude = 0.6;
        return;
    }
    executeInterrupt();
}

function executeInterrupt() {
    currentState = 'human';
    targetAmplitude = 0.6;
    gateOpen = false;
    awaitingNewTurn = true;
    speculativeBuffer = [];
    stopAllAudio();
    sendJson({ type: 'interrupt' });
}

function stopAllAudio() {
    activeAudioSources.forEach(source => {
        source.onended = null; // prevent stopped sources from racing with the next turn's playback state
        try { source.stop(); } catch (e) {}
    });
    activeAudioSources = [];
    isPlaying = false;
    nextScheduledTime = 0;
}

// --- Call lifecycle ------------------------------------------------------

$('main-status').addEventListener('click', function () {
    if (isConnected) endCall();
    else if (!audioContext) startCall();
});

async function startCall() {
    let stage = 'init';
    everConnected = false;
    callNoticeReason = null;
    showNotice('');
    try {
        const statusEl = $('main-status');
        statusEl.textContent = 'CONNECTING';
        statusEl.classList.remove('pre-call');
        $('connection-status').textContent = 'CONNECTING';

        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            stage = 'no_media_devices';
            throw new Error('navigator.mediaDevices.getUserMedia unavailable');
        }

        stage = 'vad_load';
        await ensureVadLoaded();

        stage = 'audio_context';
        audioContext = new (window.AudioContext || window.webkitAudioContext)();
        audioContext.resume().catch(() => {});

        stage = 'get_user_media';
        mediaStream = await navigator.mediaDevices.getUserMedia({
            audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
        });

        stage = 'mic_vad';
        const createVad = (cdn) => vad.MicVAD.new({
            model: 'v5',                 // 32 ms frames (legacy model uses 96 ms)
            stream: mediaStream,
            positiveSpeechThreshold: VAD_POSITIVE,
            negativeSpeechThreshold: VAD_NEGATIVE,
            redemptionMs: 300,           // silence needed before we treat the turn as finished
            minSpeechMs: 200,
            onnxWASMBasePath: cdn.ort,
            baseAssetPath: cdn.vad,
            onSpeechStart: () => {
                isSpeechActive = true;
                speechIsReal = false;
                pauseSent = false;
                silenceStart = null;
                const echoRisk = isPlaying || performance.now() - playbackEndedAt < ECHO_TAIL_MS;
                sendJson({ type: 'speech_start', echoRisk });
                // Show "you're talking" right away; interrupting waits for real speech
                if (!isPlaying) {
                    currentState = 'human';
                    targetAmplitude = 0.6;
                }
            },
            onSpeechRealStart: () => {
                // Coughs and clicks never get here, so they can't cut the AI off
                speechIsReal = true;
                handleUserSpeechStart();
            },
            onFrameProcessed: (probs) => {
                if (!isSpeechActive) return;
                // Confirm real human interrupt mid-utterance once active speech continues >= 350 ms after
                // muting AI, instead of holding interruptDeferred until speech_end (which blocked speculative pause
                // and cost +300 ms on interrupt turns). Only fires while speech is actively continuing (not during silence).
                if (interruptDeferred && speechIsReal && silenceStart === null && probs.isSpeech >= VAD_NEGATIVE && Date.now() - deferredMuteTime >= 350) {
                    interruptDeferred = false;
                    deferredMuteTime = null;
                    executeInterrupt();
                    if (aiGainNode) aiGainNode.gain.value = 1;
                }
                if (probs.isSpeech < VAD_NEGATIVE && silenceStart === null) {
                    silenceStart = performance.now();
                    // Only real speech starts a turn, and not while echo is being verified
                    if (speechIsReal && !interruptDeferred) {
                        pauseSent = true;
                        awaitingNewTurn = true;
                        gateOpen = false;
                        speculativeBuffer = [];
                        sendJson({ type: 'pause' });
                    }
                } else if (probs.isSpeech >= VAD_POSITIVE && silenceStart !== null) {
                    silenceStart = null;
                    if (pauseSent) {
                        pauseSent = false;
                        sendJson({ type: 'resume' });
                    }
                }
            },
            onVADMisfire: () => {
                // Too short to count as speech. If Deepgram heard real words in it, the server answers anyway
                // (new_turn with fragment: true), and that answer is timed from here.
                misfireAt = silenceStart ?? performance.now();
                isSpeechActive = false;
                speechIsReal = false;
                if (!isPlaying && currentState === 'human') {
                    currentState = 'idle';
                    targetAmplitude = 0.1;
                }
                if (pauseSent) sendJson({ type: 'resume' });
                pauseSent = false;
                if (interruptDeferred) resolveEcho();
                sendJson({ type: 'speech_cancel', reason: 'misfire' });
            },
            onSpeechEnd: () => {
                isSpeechActive = false;
                speechIsReal = false;

                if (interruptDeferred) {
                    const sinceMute = Date.now() - deferredMuteTime;
                    if (sinceMute < 500) {
                        // Our own voice: speech stopped as soon as we muted. Keep playing.
                        resolveEcho();
                        sendJson({ type: 'speech_cancel', reason: 'echo' });
                        return;
                    }
                    // Real interrupt: drop the old answer, then continue as a normal turn
                    interruptDeferred = false;
                    aiGainNode.gain.value = 1;
                    stopAllAudio();
                    speculativeBuffer = [];
                }

                const hadPause = pauseSent;
                turnSilenceStart = silenceStart ?? performance.now();
                measuredThisTurn = false;
                pauseSent = false;

                // Open the gate: anything generated for THIS turn plays immediately.
                // If no pause was sent yet, wait for the server's new_turn so tail chunks from a prior turn are ignored.
                gateOpen = true;
                if (!hadPause) {
                    awaitingNewTurn = true;
                    speculativeBuffer = [];
                }
                const buffered = awaitingNewTurn ? [] : speculativeBuffer;
                speculativeBuffer = [];
                buffered.forEach(chunk => playAudio(chunk));
                if (buffered.length === 0 && !isPlaying) {
                    currentState = 'idle';
                    targetAmplitude = 0.1;
                }
                sendJson({ type: 'speech_end' });
            },
        });
        try {
            vadInstance = await createVad(activeCdn);
        } catch (firstErr) {
            if (activeCdn === CDN_BASES[0]) {
                activeCdn = CDN_BASES[1];
                reportClientEvent('cdn_wasm_failover', { message: String(firstErr?.message || firstErr) });
                vadInstance = await createVad(activeCdn);
            } else {
                throw firstErr;
            }
        }
        vadInstance.start();

        stage = 'websocket';
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        ws = new WebSocket(`${protocol}//${window.location.host}/ws`);
        ws.binaryType = 'arraybuffer';

        ws.onopen = () => {
            everConnected = true;
            isConnected = true;
            gateOpen = true; // let the greeting play
            awaitingNewTurn = false;
            showNotice('');
            if (audioContext && audioContext.state === 'suspended') audioContext.resume().catch(() => {});

            const track = mediaStream?.getAudioTracks?.()[0];
            const s = track?.getSettings?.() || {};
            sendJson({
                type: 'client_info',
                viewport: { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio || 1 },
                audioSampleRate: audioContext?.sampleRate || null,
                audioState: audioContext?.state || null,
                micLabel: track?.label || null,
                micSettings: {
                    sampleRate: s.sampleRate ?? null,
                    channelCount: s.channelCount ?? null,
                    echoCancellation: s.echoCancellation ?? null,
                    noiseSuppression: s.noiseSuppression ?? null,
                    autoGainControl: s.autoGainControl ?? null,
                },
                language: navigator.language || null,
                timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || null,
                referrer: document.referrer || null,
            });

            micAnalyserNode = audioContext.createAnalyser();
            micAnalyserNode.fftSize = 512;
            micAnalyserNode.smoothingTimeConstant = 0.7;
            micAnalyserNode.minDecibels = -90;
            micAnalyserNode.maxDecibels = -25;
            audioContext.createMediaStreamSource(mediaStream).connect(micAnalyserNode);

            aiAnalyserNode = audioContext.createAnalyser();
            aiAnalyserNode.fftSize = 512;
            aiAnalyserNode.smoothingTimeConstant = 0.7;
            aiAnalyserNode.minDecibels = -90;
            aiAnalyserNode.maxDecibels = -25;

            aiGainNode = audioContext.createGain();
            aiAnalyserNode.connect(aiGainNode);
            aiGainNode.connect(audioContext.destination);

            vizSetAnalysers(micAnalyserNode, aiAnalyserNode);
            vizBoot();
            startAudioCapture();

            keepaliveInterval = setInterval(() => sendJson({ type: 'ping' }), 25000);
        };

        ws.onmessage = (event) => {
            if (event.data instanceof ArrayBuffer) {
                if (awaitingNewTurn) return;
                if (gateOpen) playAudio(event.data);
                else speculativeBuffer.push(event.data);
                return;
            }
            let data;
            try { data = JSON.parse(event.data); } catch { return; }

            if (data.type === 'new_turn') {
                if (!data.cancelled) awaitingNewTurn = false;
                speculativeBuffer = [];
                serverMetrics = null;
                if (data.fragment && misfireAt !== null) {
                    turnSilenceStart = misfireAt;
                    measuredThisTurn = false;
                    gateOpen = true;
                }
                if (gateOpen) {
                    stopAllAudio();
                    if (!isSpeechActive) {
                        currentState = 'idle';
                        targetAmplitude = 0.1;
                    }
                }
            } else if (data.type === 'metrics') {
                serverMetrics = data;
            } else if (data.type === 'transcript') {
                caption('you', data.text);
            } else if (data.type === 'response') {
                caption('ai', data.text);
            } else if (data.type === 'voice_down') {
                // No voice: say so, and show the conversation as text instead of going silent
                $('voice-banner').classList.add('visible');
                $('captions').classList.add('cc-on');
                $('cc-toggle').classList.add('on');
            } else if (data.type === 'voice_up') {
                $('voice-banner').classList.remove('visible');
            } else if (data.type === 'limit_reached') {
                callNoticeReason = data.reason === 'duration'
                    ? 'Demo ended — 10-minute call limit reached'
                    : 'Demo ended — per-call turn limit reached';
            } else if (data.type === 'idle_hangup') {
                callNoticeReason = 'Call ended after 90s of silence';
            } else if (data.type === 'error') {
                console.error('[Relay]', data.message);
            }
        };

        ws.onerror = (error) => {
            console.error('[WS] Error:', error);
            reportClientEvent('ws_error', { connected: isConnected });
        };
        ws.onclose = (ev) => {
            if (!isEndingCall) {
                if (!everConnected) {
                    callNoticeReason = 'Could not connect — network may block WebSockets or rate limit hit. Try again in a moment.';
                }
                if (ev && ev.code !== 1000) {
                    reportClientEvent('ws_closed_unexpected', { code: ev.code, reason: ev.reason || null, wasClean: !!ev.wasClean, everConnected });
                }
            }
            endCall();
        };

    } catch (error) {
        console.error('Failed to start call:', error);
        reportClientEvent('call_start_failed', { stage, name: error?.name || null, message: String(error?.message || error) });
        showNotice(friendlyStartError(stage, error));
        const statusEl = $('main-status');
        statusEl.textContent = 'START CALL';
        statusEl.classList.add('pre-call');
        $('connection-status').textContent = 'OFFLINE';
        if (mediaStream) {
            mediaStream.getTracks().forEach(track => track.stop());
            mediaStream = null;
        }
        if (audioContext) {
            audioContext.close();
            audioContext = null;
        }
    }
}

function resolveEcho() {
    interruptDeferred = false;
    deferredMuteTime = null;
    if (aiGainNode) aiGainNode.gain.value = 1;
    if (isPlaying) {
        currentState = 'ai';
        targetAmplitude = 0.5;
    } else {
        currentState = 'idle';
        targetAmplitude = 0.1;
    }
}

// Mic → 16 kHz Int16 PCM → server. Small buffers so the last word reaches
// the server before the VAD's "pause" message does.
function startAudioCapture() {
    const source = audioContext.createMediaStreamSource(mediaStream);
    const processor = audioContext.createScriptProcessor(1024, 1, 1);
    const ratio = audioContext.sampleRate / 16000;

    processor.onaudioprocess = (e) => {
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        const input = e.inputBuffer.getChannelData(0);
        const outLen = Math.floor(input.length / ratio);
        const out = new Int16Array(outLen);
        // Box-average decimation to 16 kHz avoids nearest-neighbor aliasing on 44.1/48 kHz phone mics
        for (let i = 0; i < outLen; i++) {
            const start = Math.floor(i * ratio);
            const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
            let sum = 0;
            for (let j = start; j < end; j++) sum += input[j];
            const s = Math.max(-1, Math.min(1, sum / (end - start)));
            out[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
        }
        ws.send(out.buffer);
    };

    const sink = audioContext.createGain();
    sink.gain.value = 0; // keep onaudioprocess ticking on Safari/Chrome with zero speaker bleed
    source.connect(processor);
    processor.connect(sink);
    sink.connect(audioContext.destination);
    audioCapture = { source, processor, sink };
}

// Server sends 24 kHz Int16 PCM chunks; schedule them back to back.
function playAudio(arrayBuffer) {
    if (!audioContext) return;
    if (audioContext.state === 'suspended') audioContext.resume().catch(() => {});
    const int16 = new Int16Array(arrayBuffer);
    const float32 = new Float32Array(int16.length);
    for (let i = 0; i < int16.length; i++) float32[i] = int16[i] / (int16[i] < 0 ? 0x8000 : 0x7FFF);

    const audioBuffer = audioContext.createBuffer(1, float32.length, 24000);
    audioBuffer.getChannelData(0).set(float32);

    // Don't flash back to AI (blue) while muted for an active human interrupt check
    if (!interruptDeferred) {
        currentState = 'ai';
        targetAmplitude = 0.5;
    }

    const now = audioContext.currentTime;
    const startTime = Math.max(now, nextScheduledTime);

    // Latency for this turn: user's first silent frame → this audio starts playing
    if (!measuredThisTurn && turnSilenceStart !== null && !awaitingNewTurn) {
        measuredThisTurn = true;
        const heardMs = performance.now() + (startTime - now) * 1000 - turnSilenceStart;
        showLatency(heardMs, serverMetrics);
        sendJson({ type: 'latency', ms: Math.round(heardMs) });
        turnSilenceStart = null;
    }

    const source = audioContext.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(aiAnalyserNode);
    source.start(startTime);
    activeAudioSources.push(source);
    nextScheduledTime = startTime + audioBuffer.duration;
    isPlaying = true;

    source.onended = () => {
        const i = activeAudioSources.indexOf(source);
        if (i > -1) activeAudioSources.splice(i, 1);
        // Always keep isPlaying accurate even if currentState is currently 'human' (e.g. during an interrupt check)
        if (activeAudioSources.length === 0 && audioContext && audioContext.currentTime >= nextScheduledTime - 0.01) {
            isPlaying = false;
            playbackEndedAt = performance.now();
            if (currentState === 'ai') {
                currentState = 'idle';
                targetAmplitude = 0.1;
            }
        }
    };
}

let isEndingCall = false;

async function endCall() {
    if (isEndingCall) return;
    isEndingCall = true;

    clearInterval(keepaliveInterval);
    keepaliveInterval = null;
    stopAllAudio();

    if (ws) {
        ws.onclose = null;
        ws.close();
        ws = null;
    }
    if (vadInstance) {
        vadInstance.destroy();
        vadInstance = null;
    }
    if (audioCapture) {
        audioCapture.processor.disconnect();
        audioCapture.source.disconnect();
        audioCapture.sink?.disconnect();
        audioCapture = null;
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
    awaitingNewTurn = false;
    isConnected = false;
    isSpeechActive = false;
    pauseSent = false;
    micAnalyserNode = null;
    aiAnalyserNode = null;
    aiGainNode = null;
    interruptDeferred = false;
    deferredMuteTime = null;

    vizShutdown();
    $('hud').classList.remove('visible');
    $('captions').classList.remove('has-text');
    $('voice-banner').classList.remove('visible');
    if (callNoticeReason) {
        showNotice(callNoticeReason);
        callNoticeReason = null;
    }
    isEndingCall = false;
}

// iOS Safari reliability: cleanly close calls on tab swipe/navigation, and resume audio if foregrounded
window.addEventListener('pagehide', () => { if (isConnected) endCall(); });
document.addEventListener('visibilitychange', () => {
    if (!document.hidden && isConnected && audioContext && audioContext.state === 'suspended') {
        audioContext.resume().catch(() => {});
    }
});
