# V3 — The Lightning in a Bottle Manual

---

## 1. HOW IT WORKS (Architecture)

**State Machine**
- `currentState`: `'standby'` → `'idle'` → `'human'` or `'ai'`
- `targetAmplitude`: Instant input level (0.0 to 1.0+)
- `currentAmplitude`: Smoothed display level (creates the 200ms liquid response)

**3D Pipeline**
1. `drawActiveSpectrogram()` draws horizontal lines
2. Each line has a Z-depth (0 = close/feet, 3000 = far/horizon)
3. `project3D()` maps world coordinates → screen coordinates with perspective
4. `getWaveform()` calculates wave height at each X position
5. Lines fade with depth (`depthFade`)

---

## 2. TUNING THE LOOK (Easy Adjustments)

### Make it BIGGER (Vertical)
Find in `drawActiveSpectrogram()`:
```javascript
const yBase = height * 0.6; // Horizon line position
```
Change `0.6` → `0.75` (lower on screen = waves have more room to grow up)

Find in `getWaveform()`:
```javascript
height = 100 * currentAmplitude; // Human wave height
height = 80 * currentAmplitude;  // AI wave height
```
Change `100` → `180`, `80` → `150` (taller waves)

### Make it WIDER (Rear Edge Fix)
Find in `project3D()`:
```javascript
const spread = 1.8; // Multiplier for horizontal spread
```
Change `1.8` → `2.2` or `2.5` (rear lines stretch wider to edges)
*Note: This is the "pre-trapezoid" simple spread method*

### Trail Length (Motion Blur)
Find in `drawSpectrogram()`:
```javascript
ctx.fillStyle = 'rgba(0, 0, 0, 0.15)'; // Trail fade
```
Lower `0.15` → `0.08` (longer trails, more liquid)
Higher `0.15` → `0.25` (sharper, crisp lines)

---

## 3. WAVE CHARACTER

In `getWaveform()`:

**Human Voice (Red)**
```javascript
freq = 0.012 + (currentAmplitude * 0.008); // Wave density (UPDATED from 0.02 + 0.03)
chaos = 0.4;                                // Jitter/noise (UPDATED from 0.8)
height = 100 * currentAmplitude;            // Max height
```

**AI Voice (Blue)**
```javascript
freq = 0.01;        // Lower = slower waves
chaos = 0.2;        // Lower = cleaner/digital
height = 80 * ...   // Slightly shorter than human
```

**Idle (Gray)**
```javascript
freq = 0.005;       // Very slow
chaos = 0.1;        // Minimal movement
height = 20 * ...   // Tiny waves
```

**Note on chaos values:**
- `chaos = 0.2` (AI): Very smooth sine waves
- `chaos = 0.4` (Human): Slight organic variation, still smooth
- `chaos = 0.8` (Original): Choppy, glitchy appearance

---

## 4. HOOKING UP REAL AUDIO

Replace the contents of `getWaveform(x, z, t)` with:

```javascript
function getWaveform(x, z, t) {
  if (!isConnected) return 0;

  // Get audio data (init these arrays elsewhere)
  analyser.getByteFrequencyData(frequencyData);

  // Map X coordinate to frequency bin
  const binIndex = Math.floor((x / width) * frequencyData.length);
  const value = frequencyData[binIndex] || 0; // 0-255

  // Detect if sound is present
  const average = frequencyData.reduce((a,b)=>a+b) / frequencyData.length;
  targetAmplitude = average / 255; // Update global

  // Set state based on volume threshold
  if (average > 20) currentState = 'human'; // or 'ai' depending on source

  // Return wave height
  const amplitude = value / 255;
  return amplitude * 100; // Scale to pixels
}
```

**Initialization** (call in `establishConnection()`):
```javascript
const audioCtx = new AudioContext();
const analyser = audioCtx.createAnalyser();
analyser.fftSize = 256; // 128 bins

// Mic input
navigator.mediaDevices.getUserMedia({audio:true})
  .then(stream => {
    const source = audioCtx.createMediaStreamSource(stream);
    source.connect(analyser);
  });
```

---

## 5. COLOR PALETTE

Find in `getStateColor()`:
```javascript
const idle = [80, 80, 80];      // RGB Gray
const human = [255, 60, 40];    // RGB Red-Orange
const ai = [40, 200, 255];      // RGB Cyan
```
Modify RGB values (0-255).

---

## 6. CHROMATIC ABERRATION

The `drawChromaticAberration()` function creates the RGB split effect. Triggers when `currentAmplitude > 0.5` (loud sounds).

To disable: Comment out the call in `drawActiveSpectrogram()`.

To intensify: Change the `0.3` multiplier to `0.6` in the function.

---

## 7. PERFORMANCE KNOBS

In `drawActiveSpectrogram()`:
```javascript
const steps = 250;      // Lines across screen (UPDATED from 100 - higher = smoother curves)
const numLines = 50;    // Depth lines (reduce to 30 for speed)
```

**Note on steps:** Increased from 100 to 250 to properly sample high-frequency human waveforms and eliminate angular/aliasing artifacts.

---

## 8. THE BOOT SEQUENCE

`bootProgress` goes 0→1 during startup:
- `0.0` to `0.3`: White scan line moves down screen
- `0.3` to `1.0`: Spectrogram fades in behind scan line

Speed: Change `bootProgress += 0.01` (lower = slower boot)

---

## TL;DR Adjustments:

- **Bigger waves**: Change `0.6` to `0.75` (yBase) and increase `100`/`80` heights
- **Wider rear**: Change `spread = 1.8` to `2.5` in project3D()
- **Smoother human**: Currently at `chaos = 0.4` (was 0.8 originally)
- **Longer trails**: Change `0.15` fade to `0.08`
- **Real audio**: Replace getWaveform() body with analyser.getByteFrequencyData()
- **Fix angular waves**: Increase `steps` from 100 to 250+ for high-frequency waveforms

---

## Current Tuned Values (as of session)

These differ from Kimmy's original V3:
- Human frequency: `0.012 + (currentAmplitude * 0.008)` (reduced for fewer peaks)
- Human chaos: `0.4` (reduced from 0.8 for smoothness)
- Steps: `250` (increased from 100 to eliminate aliasing)
