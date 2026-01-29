
const button = document.getElementById('call-button');
const status = document.getElementById('status');
const metrics = document.getElementById('metrics');
const transcripts = document.getElementById('transcripts');

let ws = null;
let audioContext = null;
let mediaStream = null;
let audioWorklet = null;
let isConnected = false;
let vadInstance = null;

// Audio playback state
let audioQueue = [];
let isPlaying = false;
let nextScheduledTime = 0;
let activeAudioSources = []; // Track all scheduled audio sources for cancellation

// Timing tracking for end-to-end latency
let userSpeechEndTime = null; // When user stopped speaking
let firstAudioPlayTime = null; // When first audio actually plays
let waitingForNewTurn = false; // Flag to ignore old audio chunks

// Handle user speech start (interrupt)
function handleUserSpeechStart() {
  if (!ws || !isConnected) return;

  // Reset timing markers - we're interrupting, don't measure this
  userSpeechEndTime = null;
  firstAudioPlayTime = null;
  waitingForNewTurn = false;

  // Send interrupt message to server
  ws.send(JSON.stringify({ type: 'interrupt' }));
  console.log('[Interrupt] Sent interrupt message to server');

  // Stop all currently playing/scheduled audio
  stopAllAudio();
}

// Stop all audio playback immediately
function stopAllAudio() {
  console.log('[Audio] Stopping all audio (' + activeAudioSources.length + ' sources)');

  // Stop all scheduled audio sources
  activeAudioSources.forEach(source => {
    try {
      source.stop();
    } catch (e) {
      // Already stopped, ignore
    }
  });

  // Clear the sources array
  activeAudioSources = [];

  // Reset playback state
  isPlaying = false;
  nextScheduledTime = 0;

  console.log('[Audio] All audio stopped and schedule cleared');
}

// Helper to add transcript to UI
function addTranscript(type, text) {
  transcripts.style.display = 'block';
  const div = document.createElement('div');
  div.className = `transcript ${type}`;

  const label = document.createElement('div');
  label.className = 'label';
  label.textContent = type === 'user' ? 'You:' : type === 'assistant' ? 'AI:' : 'Error:';

  const content = document.createElement('div');
  content.textContent = text;

  div.appendChild(label);
  div.appendChild(content);
  transcripts.appendChild(div);
  transcripts.scrollTop = transcripts.scrollHeight;
}

button.addEventListener('click', async () => {
  if (!isConnected) {
    await startCall();
  } else {
    await endCall();
  }
});

async function startCall() {
  try {
    status.textContent = 'Connecting...';
    button.disabled = true;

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

    // Initialize VAD (Voice Activity Detection)
    console.log('[VAD] Initializing Silero VAD...');
    try {
      vadInstance = await vad.MicVAD.new({
        stream: mediaStream,
        onSpeechStart: () => {
          console.log('[VAD] 🎤 User started speaking - triggering interrupt');
          handleUserSpeechStart();
        },
        onSpeechEnd: (audio) => {
          userSpeechEndTime = performance.now();
          waitingForNewTurn = true; // Flag that we're waiting for new audio
          firstAudioPlayTime = null; // Reset for new measurement
          console.log('[VAD] 🛑 User stopped speaking at ' + userSpeechEndTime.toFixed(0) + 'ms');
          console.log('[TIMING] ⏱️ === NEW TURN STARTED - Waiting for transcript + audio ===');
        },
        positiveSpeechThreshold: 0.7,
        minSpeechFrames: 3,
        redemptionFrames: 8,
        // CDN paths for ONNX runtime and VAD assets
        onnxWASMBasePath: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.23.2/dist/',
        baseAssetPath: 'https://cdn.jsdelivr.net/npm/@ricky0123/vad-web@0.0.30/dist/'
      });
      vadInstance.start();
      console.log('[VAD] Started successfully');
    } catch (e) {
      console.error('[VAD] Failed to initialize:', e);
      status.textContent = 'VAD init failed - continuing without interrupt detection';
    }

    // Connect to WebSocket
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws`;
    ws = new WebSocket(wsUrl);

    ws.binaryType = 'arraybuffer';

    ws.onopen = () => {
      console.log('[WS] Connected');
      status.textContent = 'Connected - Start speaking!';
      button.textContent = 'End Call';
      button.disabled = false;
      isConnected = true;

      // Start sending audio
      startAudioCapture();
    };

    ws.onmessage = async (event) => {
      if (event.data instanceof ArrayBuffer) {
        // Audio from TTS
        const receiveTime = performance.now();

        // Only measure latency for FIRST audio of NEW turn (after transcript)
        if (userSpeechEndTime && waitingForNewTurn && !firstAudioPlayTime) {
          const endToEndLatency = receiveTime - userSpeechEndTime;
          console.log('[TIMING] 🎯 END-TO-END LATENCY: ' + endToEndLatency.toFixed(0) + 'ms (speech end → first NEW audio received)');
          console.log('[TIMING] 🎯 This includes: STT processing + network + LLM + TTS + network back');
          firstAudioPlayTime = receiveTime;
          waitingForNewTurn = false; // Stop measuring for this turn
        }

        playAudio(event.data);
      } else {
        // Control message (transcript, error, etc.)
        try {
          const data = JSON.parse(event.data);

          if (data.type === 'transcript') {
            const transcriptReceivedTime = performance.now();
            if (userSpeechEndTime && waitingForNewTurn) {
              const sttLatency = transcriptReceivedTime - userSpeechEndTime;
              console.log('[TIMING] 📝 STT latency: ' + sttLatency.toFixed(0) + 'ms (speech end → transcript)');
              console.log('[TIMING] ⏳ Waiting for first audio chunk from NEW response...');
            }
            console.log('[WS] Transcript:', data.text);
            addTranscript('user', data.text);
          } else if (data.type === 'response') {
            console.log('[WS] Response:', data.text);
            addTranscript('assistant', data.text);
          } else if (data.type === 'error') {
            console.log('[WS] Error:', data.message);
            addTranscript('error', data.message);
          }
        } catch (e) {
          console.error('[WS] Parse error:', e);
        }
      }
    };

    ws.onerror = (error) => {
      console.error('[WS] Error:', error);
      status.textContent = 'Connection error';
    };

    ws.onclose = () => {
      console.log('[WS] Closed');
      endCall();
    };

  } catch (error) {
    console.error('Failed to start call:', error);
    status.textContent = 'Failed to start: ' + error.message;
    button.disabled = false;
  }
}

function startAudioCapture() {
  const source = audioContext.createMediaStreamSource(mediaStream);
  const processor = audioContext.createScriptProcessor(4096, 1, 1);

  const sourceSampleRate = audioContext.sampleRate;
  const targetSampleRate = 16000;  // STT expects 16kHz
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
  // Convert Int16 PCM to Float32 for Web Audio API
  const int16Array = new Int16Array(arrayBuffer);
  const float32Array = new Float32Array(int16Array.length);

  for (let i = 0; i < int16Array.length; i++) {
    float32Array[i] = int16Array[i] / (int16Array[i] < 0 ? 0x8000 : 0x7FFF);
  }

  // Create audio buffer at TTS sample rate (24kHz)
  const audioBuffer = audioContext.createBuffer(1, float32Array.length, 24000);
  audioBuffer.getChannelData(0).set(float32Array);

  // Calculate precise start time for gapless playback
  const now = audioContext.currentTime;
  const startTime = Math.max(now, nextScheduledTime);

  // Create and schedule source
  const source = audioContext.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(audioContext.destination);
  source.start(startTime); // Precise scheduling!

  // Track this source for potential cancellation
  activeAudioSources.push(source);

  // Update next scheduled time for gapless playback
  nextScheduledTime = startTime + audioBuffer.duration;

  console.log('[Audio] Scheduled at ' + startTime.toFixed(3) + 's, duration ' + audioBuffer.duration.toFixed(3) + 's');

  // Track playing state
  if (!isPlaying) {
    isPlaying = true;
  }

  source.onended = () => {
    // Remove from active sources list
    const index = activeAudioSources.indexOf(source);
    if (index > -1) {
      activeAudioSources.splice(index, 1);
    }

    // Check if more audio coming or truly done
    if (audioContext.currentTime >= nextScheduledTime - 0.01) {
      isPlaying = false;
      console.log('[Audio] Playback complete');
    }
  };
}

async function endCall() {
  if (ws) {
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

  stopAllAudio();
  audioQueue = [];
  isPlaying = false;
  nextScheduledTime = 0;
  isConnected = false;

  button.textContent = 'Start Call';
  button.disabled = false;
  status.textContent = 'Ready';
}
