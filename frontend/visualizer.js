// =====================================================================
// RELAY VISUALIZER — Rendering engine
// =====================================================================
//
// Globals shared with app.js:
//   currentState  — 'standby' | 'idle' | 'human' | 'ai'
//   vizConnected  — boolean, drives boot/shutdown/standby branching
//
// Exposed functions for app.js:
//   vizBoot()                  — trigger boot animation (WebSocket connect)
//   vizShutdown()              — trigger shutdown animation (endCall)
//   vizSetAnalysers(mic, ai)   — provide AnalyserNodes for frequency data
//
// =====================================================================

const canvas = document.getElementById('spectrogram');
const ctx = canvas.getContext('2d');

let width, height;
let time = 0;
let lastTimestamp = 0;
let bootProgress = 0;
let vizConnected = false;
let isShuttingDown = false;

// Analyser nodes provided by app.js
let micAnalyser = null;
let aiAnalyser = null;
let frequencyData = null; // Uint8Array, reused each frame

// STATE MACHINE — written by app.js, read by visualizer
// 'standby' | 'idle' | 'human' | 'ai'
let currentState = 'standby';

// Visual amplitude (0.0-1.0)
let currentAmplitude = 0;
let targetAmplitude = 0.1;

// Smooth color transition — lerped each frame toward the target state color
let displayColor = [80, 80, 80]; // starts gray

function resize() {
    width = canvas.width = window.innerWidth;
    height = canvas.height = window.innerHeight;
}
window.addEventListener('resize', resize);
resize();

// --- Public API for app.js ---

function vizBoot() {
    vizConnected = true;
    isShuttingDown = false;
    bootProgress = 0;
    currentState = 'idle';
    targetAmplitude = 0.1;

    document.getElementById('main-status').textContent = 'TERMINATE_LINK';
    document.getElementById('ch').textContent = 'MONO';
    updateUI();
    console.log('[VIZ] Boot triggered');
}

function vizShutdown() {
    isShuttingDown = true;
    currentState = 'idle';
    targetAmplitude = 0;
    document.getElementById('main-status').textContent = 'LINK_TERMINATED';
    document.getElementById('ch').textContent = 'NULL';

    // Clean up analyser refs (app.js owns the nodes, we just drop our refs)
    micAnalyser = null;
    aiAnalyser = null;
    frequencyData = null;

    console.log('[VIZ] Shutdown triggered');

    setTimeout(() => {
        if (!vizConnected) {
            document.getElementById('main-status').textContent = 'ESTABLISH_LINK';
            document.getElementById('start-overlay').classList.remove('hidden');
        }
    }, 1000);
}

function vizSetAnalysers(mic, ai) {
    micAnalyser = mic;
    aiAnalyser = ai;

    // Size frequencyData to the larger of the two
    const binCount = Math.max(
        mic ? mic.frequencyBinCount : 0,
        ai ? ai.frequencyBinCount : 0
    );
    if (binCount > 0) {
        frequencyData = new Uint8Array(binCount);
    }
    console.log('[VIZ] Analysers set — mic:', !!mic, 'ai:', !!ai, 'bins:', binCount);
}

// --- 3D Projection ---

function project3D(x, y, z) {
    const fov = 600;
    const distance = 400;
    const scale = fov / (fov + z + distance);

    const spread = 1.8;
    const x2d = (x - width/2) * scale * spread + width/2;

    const yOffset = height * 0.1;
    const y2d = y * scale + yOffset + (height * 0.2 * (1-scale));

    return { x: x2d, y: y2d, scale };
}

// --- Waveform ---

// Called once per frame in drawSpectrogram — fills frequencyData from the active analyser
function fetchFrequencyData() {
    const activeAnalyser = (currentState === 'ai') ? aiAnalyser : micAnalyser;
    if (frequencyData && activeAnalyser) {
        activeAnalyser.getByteFrequencyData(frequencyData);
    }
}

function getWaveform(x, z, t) {
    if (currentState === 'standby' || bootProgress < 1) return 0;

    const activeAnalyser = (currentState === 'ai') ? aiAnalyser : micAnalyser;

    if (frequencyData && activeAnalyser) {

        // FORMANT RANGE mapping: 300-3500 Hz
        // With 512 FFT at 48kHz: 256 bins, ~94 Hz per bin
        // 300 Hz = bin 3, 3500 Hz = bin 37
        const zNormalized = z / 3000;
        const binIndex = Math.floor(3 + zNormalized * 34);

        const freqValue = frequencyData[binIndex] || 0;
        let freqAmplitude = freqValue / 255;

        // Gradient gain: compress low freqs, boost high freqs
        const gainGradient = 0.6 + ((binIndex - 3) / 34) * 0.9;
        freqAmplitude = Math.min(freqAmplitude * gainGradient, 1.0);

        const amplitudeWithFloor = Math.max(freqAmplitude, 0.15);

        const w1 = Math.sin(x * 0.012 + t * 0.162 + z * 0.004);
        const w2 = Math.sin(x * 0.012 * 2.3 + t * 0.24) * 0.3;
        const noise = (Math.random() - 0.5) * 0.13 * amplitudeWithFloor;

        const wave = w1 + w2 + noise;
        return amplitudeWithFloor * 370 * wave;
    }

    // Fallback: synthetic waves (idle with no analyser data)
    let freq, chaos, waveHeight;

    if (currentState === 'idle') {
        freq = 0.005;
        chaos = 0.1;
        waveHeight = 20 * currentAmplitude;
    } else {
        freq = 0.01;
        chaos = 0.2;
        waveHeight = 175 * currentAmplitude;
    }

    const w1 = Math.sin(x * freq + t * 0.1 + z * 0.005);
    const w2 = Math.sin(x * freq * 2.3 + t * 0.15) * 0.3;
    const noise = (Math.random() - 0.5) * chaos * currentAmplitude;

    return (w1 + w2 + noise) * waveHeight;
}

// --- Colors ---

const STATE_COLORS = {
    idle:  [80, 80, 80],
    human: [255, 60, 40],
    ai:    [40, 200, 255]
};

// Called once per frame to smoothly lerp displayColor toward the target
function updateDisplayColor(timeIncrement) {
    const target = STATE_COLORS[currentState] || STATE_COLORS.idle;
    // ~300ms transition at 60fps (0.08 per frame * 60 = ~5 frames to 67%)
    const speed = 0.08 * timeIncrement;
    displayColor[0] += (target[0] - displayColor[0]) * speed;
    displayColor[1] += (target[1] - displayColor[1]) * speed;
    displayColor[2] += (target[2] - displayColor[2]) * speed;
}

function getStateColor(intensity, z) {
    const r = Math.round(displayColor[0]);
    const g = Math.round(displayColor[1]);
    const b = Math.round(displayColor[2]);

    const depthFade = 1 - (z / 3000);
    const alpha = (0.1 + intensity * 0.6) * depthFade * (isShuttingDown ? (1-bootProgress) : bootProgress);

    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

// --- Drawing ---

function drawSpectrogram(timestamp = 0) {
    // Frame-rate independent timing
    if (lastTimestamp === 0) {
        lastTimestamp = timestamp;
        var timeIncrement = 1.0;
    } else {
        const deltaTime = timestamp - lastTimestamp;
        lastTimestamp = timestamp;
        var timeIncrement = deltaTime / 16.67;
    }

    time += timeIncrement;

    // Fetch frequency data ONCE per frame (not per-point)
    fetchFrequencyData();

    // Clear with trail effect
    ctx.fillStyle = 'rgba(0, 0, 0, 0.3)';
    ctx.fillRect(0, 0, width, height);

    // Boot sequence
    if (vizConnected && bootProgress < 1) {
        bootProgress += 0.03 * timeIncrement;
        drawBootSequence();
    } else if (isShuttingDown) {
        bootProgress -= 0.02 * timeIncrement;
        if (bootProgress <= 0) {
            bootProgress = 0;
            isShuttingDown = false;
            vizConnected = false;
            currentState = 'standby';
        }
        drawActiveSpectrogram();
    } else if (vizConnected) {
        drawActiveSpectrogram();
    } else {
        drawStandby();
    }

    // Smooth amplitude transition
    currentAmplitude += (targetAmplitude - currentAmplitude) * 0.7;

    // Smooth color transition
    updateDisplayColor(timeIncrement);

    // Update UI readouts when connected
    if (vizConnected) {
        updateUI();
    }

    requestAnimationFrame(drawSpectrogram);
}

function drawStandby() {
    const y = height * 0.8 + Math.sin(time * 0.03) * 5;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();
}

function drawBootSequence() {
    const scanY = height * 0.3 + (bootProgress * height * 0.5);

    ctx.strokeStyle = `rgba(255, 255, 255, ${bootProgress})`;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, scanY);
    ctx.lineTo(width, scanY);
    ctx.stroke();

    ctx.shadowBlur = 20;
    ctx.shadowColor = 'rgba(255,255,255,0.5)';
    ctx.stroke();
    ctx.shadowBlur = 0;

    if (bootProgress > 0.3) {
        drawActiveSpectrogram(true);
    }
}

function drawActiveSpectrogram(duringBoot = false) {
    const numLines = duringBoot ? Math.floor((bootProgress - 0.3) * 50) : 50;
    const depth = 3000;

    for (let i = 0; i < numLines; i++) {
        const z = Math.pow(i / numLines, 2) * depth;
        if (z < 10) continue;

        const yBase = height * 0.75;

        const projRef = project3D(0, 0, z);
        const perspectiveCompensation = 1 / projRef.scale;

        ctx.beginPath();

        const steps = 250;
        for (let s = 0; s <= steps; s++) {
            const normalizedX = s / steps;
            const edgeFade = Math.sin(normalizedX * Math.PI);

            const centeredX = (normalizedX - 0.5) * width * 1.2;
            const compensated = centeredX * Math.min(perspectiveCompensation, 3.0);
            const x = compensated + width / 2;

            const wave = getWaveform(x, z, time);
            const finalY = yBase - wave * edgeFade;

            const projected = project3D(x, finalY, z);

            if (s === 0) {
                ctx.moveTo(projected.x, projected.y);
            } else {
                ctx.lineTo(projected.x, projected.y);
            }
        }

        const intensity = currentAmplitude;
        ctx.strokeStyle = getStateColor(intensity, z);
        ctx.lineWidth = (1.5 * (1 - z/depth) + 0.5) * (isShuttingDown ? bootProgress : 1);
        ctx.stroke();

        // Vertical striations
        if (currentAmplitude > 0.3 && Math.random() > 0.95 - (currentAmplitude * 0.1)) {
            const sx = Math.random() * width;
            const swave = getWaveform(sx, z, time);
            const p1 = project3D(sx, yBase - swave, z);
            const p2 = project3D(sx, yBase - swave - 150 * currentAmplitude, z);

            ctx.beginPath();
            ctx.moveTo(p1.x, p1.y);
            ctx.lineTo(p2.x, p2.y);
            const sr = Math.round(Math.min(displayColor[0] * 1.2, 255));
            const sg = Math.round(Math.min(displayColor[1] * 1.2, 255));
            const sb = Math.round(Math.min(displayColor[2] * 1.2, 255));
            ctx.strokeStyle = `rgba(${sr}, ${sg}, ${sb}, ${0.4 * (1-z/depth)})`;
            ctx.lineWidth = 0.5;
            ctx.stroke();
        }
    }
}

// --- UI Updates ---

function updateUI() {
    const stateText = document.getElementById('state-text');
    const modeText = document.getElementById('mode');
    const connText = document.getElementById('connection-status');

    if (!vizConnected) {
        stateText.classList.remove('visible');
        modeText.textContent = 'STANDBY';
        connText.textContent = 'OFFLINE';
        return;
    }

    connText.textContent = 'ONLINE';
    stateText.classList.add('visible');

    if (currentState === 'idle') {
        stateText.textContent = 'SILENCE';
        stateText.style.color = 'rgba(255,255,255,0.2)';
        modeText.textContent = 'IDLE';
    } else if (currentState === 'human') {
        stateText.textContent = 'HUMAN_TRANSMITTING';
        stateText.style.color = 'rgba(255,80,60,0.6)';
        modeText.textContent = 'RECV_HUMAN';
    } else {
        stateText.textContent = 'AI_TRANSMITTING';
        stateText.style.color = 'rgba(60,200,255,0.6)';
        modeText.textContent = 'RECV_AI';
    }

    // Freq readout (driven by analyser data when available)
    if (currentState === 'human') {
        document.getElementById('hz').textContent = (85 + Math.random() * 255).toFixed(0).padStart(5, '0');
        document.getElementById('db').textContent = '-' + (Math.random() * 20 + 5).toFixed(1);
    } else if (currentState === 'ai') {
        document.getElementById('hz').textContent = (400 + Math.random() * 400).toFixed(0).padStart(5, '0');
        document.getElementById('db').textContent = '-' + (Math.random() * 15 + 10).toFixed(1);
    }
}

// Debug: number keys 0-9 manually set amplitude
document.addEventListener('keydown', (e) => {
    if (!vizConnected) return;
    if (e.key >= '1' && e.key <= '9') {
        targetAmplitude = parseInt(e.key) / 10;
    }
    if (e.key === '0') targetAmplitude = 0.05;
});

// Start render loop immediately
drawSpectrogram();
