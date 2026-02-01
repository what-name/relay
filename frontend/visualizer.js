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

    const statusEl = document.getElementById('main-status');
    statusEl.textContent = 'END CALL';
    statusEl.classList.add('in-call');
    updateUI();
    console.log('[VIZ] Boot triggered');
}

function vizShutdown() {
    isShuttingDown = true;
    currentState = 'idle';
    targetAmplitude = 0;
    const shutdownEl = document.getElementById('main-status');
    shutdownEl.textContent = 'START CALL';
    shutdownEl.classList.remove('in-call');
    shutdownEl.classList.add('pre-call');

    // Null analysers (stop fetching new data) but keep frequencyData
    // so getWaveform uses the frozen snapshot for a smooth fade-out
    micAnalyser = null;
    aiAnalyser = null;

    updateUI();
    console.log('[VIZ] Shutdown triggered');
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
    if (currentState === 'standby') return 0;

    if (frequencyData) {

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

        const amplitudeWithFloor = isShuttingDown ? freqAmplitude : Math.max(freqAmplitude, 0.15);

        const w1 = Math.sin(x * 0.012 + t * 0.162 + z * 0.004);
        const w2 = Math.sin(x * 0.012 * 2.3 + t * 0.24) * 0.3;
        const noise = (Math.random() - 0.5) * 0.13 * amplitudeWithFloor;

        const wave = w1 + w2 + noise;
        return amplitudeWithFloor * 370 * wave * bootProgress;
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

    return (w1 + w2 + noise) * waveHeight * bootProgress;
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
    const alpha = (0.1 + intensity * 0.6) * depthFade * bootProgress;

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

    // State-driven rendering (no boot scan line — just fade in/out via bootProgress)
    if (vizConnected && bootProgress < 1) {
        bootProgress = Math.min(bootProgress + 0.03 * timeIncrement, 1);
        drawActiveSpectrogram();
    } else if (isShuttingDown) {
        bootProgress = Math.max(bootProgress - 0.02 * timeIncrement, 0);
        // Decay frozen frequency data so waves actually flatten
        if (frequencyData) {
            for (let i = 0; i < frequencyData.length; i++) {
                frequencyData[i] = Math.floor(frequencyData[i] * 0.92);
            }
        }
        if (bootProgress <= 0) {
            isShuttingDown = false;
            vizConnected = false;
            currentState = 'standby';
            frequencyData = null;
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

    updateUI();

    requestAnimationFrame(drawSpectrogram);
}

function drawStandby() {
    // Draw faint flat lines in the same layout as the active spectrogram
    const numLines = 50;
    const depth = 3000;
    const yBase = height * 0.75;

    for (let i = 0; i < numLines; i++) {
        const z = Math.pow(i / numLines, 2) * depth;
        if (z < 10) continue;

        const projected = project3D(width / 2, yBase, z);
        const depthFade = 1 - (z / depth);

        ctx.strokeStyle = `rgba(255, 255, 255, ${0.12 * depthFade})`;
        ctx.lineWidth = 0.5;
        ctx.beginPath();
        ctx.moveTo(0, projected.y);
        ctx.lineTo(width, projected.y);
        ctx.stroke();
    }
}

function drawActiveSpectrogram() {
    const numLines = bootProgress < 1 ? Math.max(1, Math.floor(bootProgress * 50)) : 50;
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
        ctx.lineWidth = (1.5 * (1 - z/depth) + 0.5) * bootProgress;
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
    const connText = document.getElementById('connection-status');

    if (!vizConnected || isShuttingDown) {
        stateText.textContent = 'SILENCE';
        stateText.style.color = 'rgba(255,255,255,0.25)';
        stateText.classList.add('visible');
        // Don't overwrite CONNECTING during connection setup
        if (connText.textContent !== 'CONNECTING') {
            connText.textContent = 'OFFLINE';
        }
        return;
    }

    connText.textContent = 'ONLINE';
    stateText.classList.add('visible');

    if (currentState === 'idle') {
        stateText.textContent = 'SILENCE';
        stateText.style.color = 'rgba(255,255,255,0.25)';
    } else if (currentState === 'human') {
        stateText.textContent = 'HUMAN_TRANSMITTING';
        stateText.style.color = 'rgba(255,80,60,0.7)';
    } else {
        stateText.textContent = 'AI_TRANSMITTING';
        stateText.style.color = 'rgba(60,200,255,0.7)';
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
