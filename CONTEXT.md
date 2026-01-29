# Context: Migrated from speakeasy Demo

**Source**: `/Users/nagy/Desktop/Files/AI/experiments/speakeasy`

## What Was Proven

Local prototype achieved **883ms best-case latency** (target: <1000ms ✅)

- **STT**: Parakeet TDT v3 (MLX) - 137-194ms
- **LLM**: Groq llama-3.3-70b - 289-398ms TTFT (main bottleneck)
- **TTS**: Cartesia Sonic Turbo - 101-372ms first audio
- **Architecture**: Python FastAPI + browser VAD + Web Audio API

## Key Learnings (Don't Repeat These)

### Critical Bugs We Fixed
1. **Async race in audio playback** - AbortController must cross async boundary
2. **WebSocket multiplexing** - Must filter TTS chunks by `context_id`
3. **VAD sensitivity** - Keyboard typing triggered false interrupts
4. **Barge-in debounce** - Need 500ms to distinguish real speech from noise

### What Worked
- Progressive chunking (150ms → 400ms → 1500ms) for gapless audio
- Sentence-level splitting for TTS (not word-level)
- Pre-warming models on startup eliminates cold-start spikes
- `clean_for_tts()` to strip markdown artifacts (em dashes, asterisks)

### What Didn't Work
- Kokoro (local TTS) - too slow, GPU contention with STT
- Cerebras LLM - slower TTFT than Groq, unreliable
- VAD < 300ms - cuts off speech

## Why We're Moving to Edge

**Limitations of local approach**:
- Requires Apple Silicon (not portable)
- Can't scale to multiple users
- STT/TTS run on same GPU (contention)

**Edge wins**:
- Global distribution (lower user latency)
- Dedicated STT/TTS services (no contention)
- Cartesia Sonic 3 (40ms TTFA vs 204ms Turbo)
- Target: 400-470ms (even faster than demo!)

## Performance Baseline to Beat

```
Demo (speakeasy):
Best:    883ms
Average: 1083ms
Success: 75% under 1s

Target (relay):
Best:    400ms
Average: 470ms
Success: 95% under 500ms
```

## Files Worth Referencing

- `speakeasy/demo/frontend/app.js` - VAD config (lines 420-562), audio scheduling (115-200)
- `speakeasy/BUGS.md` - All the issues we hit and fixed
- `speakeasy/HISTORY.md` - Full benchmark data, LLM comparisons

## Don't Copy These (They're Local-Specific)

- `backend/audio_utils.py` - MLX/Parakeet code (using Cartesia now)
- `backend/tts.py` - Cartesia client already in implementation plan
- Frontend VAD setup - Using Pipecat SDK instead

---

Last sync: 2026-01-28
