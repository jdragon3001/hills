# Real-time music analysis in the browser — implementation spec

Scope: a music visualizer that needs a live, per-frame answer to "how much is going on
in this music right now?" plus enough sub-features to drive distinct visual channels.

Everything below is either quoted from a primary source (spec text, paper, standard) or
derived arithmetically from one. Anything I could not verify is marked **[UNVERIFIED]**.

---

## 1. AnalyserNode reality check

### 1.1 What the spec actually computes

Normative source: W3C Web Audio API 1.1, §1.8 AnalyserNode.
<https://www.w3.org/TR/webaudio-1.1/#AnalyserNode>

Frequency data is produced by this exact pipeline (§1.8.6 "FFT Windowing and Smoothing
over Time"):

1. Compute the current time-domain data (most recent `fftSize` frames, down-mixed).
2. Apply a Blackman window.
3. Apply a Fourier transform.
4. Smooth over time.
5. Convert to dB.

**Down-mix (§1.8.5).** "the input signal must be down-mixed to mono as if `channelCount`
is 1, `channelCountMode` is `"max"` and `channelInterpretation` is `"speakers"`. This is
independent of the settings for the AnalyserNode itself." So you always analyse mono. You
cannot get per-channel spectra from one AnalyserNode — use a `ChannelSplitterNode` into two
AnalyserNodes if you want stereo.

**Blackman window (§1.8.6), exact:**

```
alpha = 0.16
a0 = (1 - alpha) / 2 = 0.42
a1 = 1 / 2         = 0.5
a2 = alpha / 2     = 0.08
w[n] = a0 - a1*cos(2*PI*n / N) + a2*cos(4*PI*n / N),  n = 0 .. N-1     // N = fftSize
xhat[n] = x[n] * w[n]
```

Note the denominator is `N`, not the textbook `N-1`. Blackman has ~ -58 dB sidelobes and a
main lobe 6 bins wide — good leakage rejection, poor frequency resolution. You cannot change
it. If you need a different window (Hann is the usual MIR choice), you must do your own FFT.

**Fourier transform (§1.8.6), note the 1/N normalisation:**

```
X[k] = (1/N) * SUM_{n=0}^{N-1} xhat[n] * W_N^{-kn},   W_N = e^(2*PI*i/N),  k = 0 .. N/2-1
```

**Smoothing over time (§1.8.6) — this is the one that surprises people:**

```
Xhat[k] = tau * Xhat_prev[k] + (1 - tau) * |X[k]|
```

where `tau` = `smoothingTimeConstant`. Three consequences:

- It smooths the **linear magnitude**, *before* the dB conversion. It is not a dB-domain
  smoother, so its effective time constant in perceived (dB) terms is level-dependent.
- It is a plain one-pole IIR with **equal attack and release**. There is no fast-attack
  behaviour; transients are smeared exactly as much as decays. This is the single biggest
  reason raw `getByteFrequencyData` looks mushy.
- "If `Xhat[k]` is NaN, positive infinity or negative infinity, set `Xhat[k]` = 0."

Changing `fftSize` resets the smoothing state: "the previous block ... is set to 0 for all k."
You get one frame of artificially low output after any `fftSize` change.

**dB conversion (§1.8.6):** `Y[k] = 20 * log10(Xhat[k])`. This `Y[k]` is what
`getFloatFrequencyData()` copies out. When `Xhat[k]` is 0 you get `-Infinity` — guard for it.

**Byte conversion (§1.8.3), exact:**

```
b[k] = floor( 255 / (dB_max - dB_min) * (Y[k] - dB_min) )
```

"If `b[k]` lies outside the range of 0 to 255, `b[k]` is clipped to lie in that range."

**Byte time-domain conversion (§1.8.3), exact:** `b[k] = floor(128 * (1 + x[k]))`, clipped to
0..255. So silence is **128**, not 127 and not 127.5. To recover the float sample:
`x ≈ b/128 - 1`.

### 1.2 getByte vs getFloat — the practical difference

| | `getByteFrequencyData` | `getFloatFrequencyData` |
|---|---|---|
| Output | `Uint8Array`, length `frequencyBinCount` | `Float32Array`, length `frequencyBinCount` |
| Units | dB, linearly re-mapped to 0..255 over `[minDecibels, maxDecibels]` | dB, unbounded (can be `-Infinity`) |
| Default dynamic range | 70 dB (-100 → -30) mapped to 256 steps ≈ **0.2745 dB per step** | full |
| Clipping | anything above `maxDecibels` saturates at 255, silently | none |
| Good for | direct display; you get free normalisation and clamping | any feature you will do arithmetic on |

**Use `getFloatFrequencyData` for features, `getByteFrequencyData` only for direct bar
display.** The byte path quantises to 0.27 dB and, worse, hard-clips at `maxDecibels = -30`
— a normal loud master sits well above -30 dBFS in the bass bins, so the low bars pin at 255
and every energy/flux feature computed from them goes flat exactly when the music is loudest.

If you do use the byte path, widen the window first — e.g. `minDecibels = -90`,
`maxDecibels = -10` — so nothing pins.

### 1.3 fftSize, frequencyBinCount, and Hz per bin

- `fftSize` default **2048**. MUST be a power of two in **32 .. 32768**, else `IndexSizeError`.
- `frequencyBinCount` is read-only and is always **`fftSize / 2`**.
- Bin `k` covers centre frequency **`k * sampleRate / fftSize`**, `k = 0 .. N/2-1`.
- The analyser retains the last **32768** sample-frames regardless of `fftSize`, so raising
  `fftSize` is cheap in memory and immediately valid.

Derived (arithmetic, from the formulas above):

**At 44100 Hz (Nyquist 22050 Hz):**

| fftSize | bins | Hz/bin | window length |
|---|---|---|---|
| 512 | 256 | 86.13 | 11.61 ms |
| 1024 | 512 | 43.07 | 23.22 ms |
| **2048** | **1024** | **21.53** | **46.44 ms** |
| 4096 | 2048 | 10.77 | 92.88 ms |
| 8192 | 4096 | 5.38 | 185.76 ms |

**At 48000 Hz (Nyquist 24000 Hz):**

| fftSize | bins | Hz/bin | window length |
|---|---|---|---|
| 512 | 256 | 93.75 | 10.67 ms |
| 1024 | 512 | 46.88 | 21.33 ms |
| **2048** | **1024** | **23.44** | **42.67 ms** |
| 4096 | 2048 | 11.72 | 85.33 ms |
| 8192 | 4096 | 5.86 | 170.67 ms |

The trade is the classic one. At `fftSize = 2048` / 44.1 kHz you get 21.5 Hz bins — that is
**coarser than a semitone below about A3 (220 Hz)**: the semitone step at 110 Hz is only
~6.5 Hz. So a 2048-point analyser genuinely cannot resolve bass pitch. But its 46 ms window
is already long enough to smear a kick transient. There is no `fftSize` that is
simultaneously good for bass pitch and good for transients — which is why onset detection
and pitch/chroma should use **different** analysers (see §7).

**Practical picks:** `fftSize = 1024` (23 ms) for the onset/flux path, `fftSize = 4096`
(93 ms) for chroma/tonal features, `fftSize = 2048` for display bars.

### 1.4 minDecibels / maxDecibels / smoothingTimeConstant

| attribute | default | constraint |
|---|---|---|
| `minDecibels` | **-100** | `IndexSizeError` if set >= `maxDecibels` |
| `maxDecibels` | **-30** | `IndexSizeError` if set <= `minDecibels` |
| `smoothingTimeConstant` | **0.8** | 0..1, `IndexSizeError` outside |

`minDecibels`/`maxDecibels` affect **only** `getByteFrequencyData`. They do nothing to the
float path. `smoothingTimeConstant` affects **both** frequency paths and **not** the
time-domain paths.

What `smoothingTimeConstant = 0.8` means in time: the spec only defines the smoother relative
to "the previous block ... computed by the previous smoothing over time operation", and it
defines frequency data as computed on demand with a per-render-quantum cache. So the update
rate equals **your polling rate**, capped at one update per render quantum.
**[UNVERIFIED]** whether Chromium/Gecko run the smoother eagerly every quantum or lazily per
call — if eagerly, the effective time constant is ~6x shorter than the figure below when you
poll at 60 Hz. Either way the ordering (smooth-then-dB, symmetric attack/release) is normative.
Treating it as a one-pole with `tau = 0.8` per update at 60 updates/s, the -3 dB time constant is
`-1 / (60 * ln(0.8))` ≈ **75 ms**, and it takes ~5 updates (~83 ms) to reach 67% of a step.
**Set it to 0** for anything you feed into a flux/onset detector — the built-in smoother is a
low-pass on exactly the transients you are trying to detect. Do your own smoothing downstream,
where you can use different attack and release constants (§4).

### 1.5 Node defaults and lifetime

From the AnalyserNode property table (§1.8):

| property | value |
|---|---|
| numberOfInputs | 1 |
| numberOfOutputs | 1 — "This output may be left unconnected." |
| channelCount | **2** |
| channelCountMode | **"max"** |
| channelInterpretation | **"speakers"** |
| tail-time | No |

(Note: `channelCount: 2 / "max"` is the node's own config for pass-through. The *analysis*
always down-mixes to mono per §1.8.5 regardless.)

**Does the analyser need to reach `destination`?** No — per §1.5.3 AudioNode Lifetime, "All
other AudioNodes start actively processing when any AudioNode connected to one of its inputs
is actively processing", and a `MediaElementAudioSourceNode` "is actively processing if and
only if its mediaElement is playing". So `source -> analyser` with the analyser output dangling
still produces data. **But your audio will be silent**, because the source was re-routed
(§1.6). Always build:

```js
source.connect(analyser);
analyser.connect(ctx.destination);   // or source.connect(destination) in parallel
```

`AnalyserNode` is pass-through (it does not modify the signal), so putting it inline is free.

### 1.6 The gotchas, each verified

**Autoplay / suspended context.** Spec §1.1: "A newly-created AudioContext will always begin
in the suspended state". §1.2: "An AudioContext is said to be *allowed to start* if the user
agent allows the context state to transition from 'suspended' to 'running'. A user agent may
disallow this initial transition, and to allow it only when the AudioContext's relevant global
object has **sticky activation**." Chrome's policy doc: "If an AudioContext is created before
the document receives a user gesture, it will be created in the 'suspended' state, and you
will need to call `resume()` after the user gesture", and it recommends sticking to `click`
events. <https://developer.chrome.com/blog/autoplay/>

```js
// call inside a real click/keydown handler
if (ctx.state !== 'running') await ctx.resume();
```

Also listen for `statechange` — an OS audio-device change can suspend you later.

**`createMediaElementSource` re-routes the element.** Spec §1.22: "the rendered audio will no
longer be heard directly, but instead will be heard as a consequence of the
MediaElementAudioSourceNode being connected through the routing graph." Forget to connect to
`destination` and you get a silent, still-playing `<audio>` element. This is the #1 "my
visualizer works but there's no sound" bug.

**You can only do it once per element.** Not in the spec, but Chromium throws
`DOMException: Failed to construct 'MediaElementAudioSourceNode': HTMLMediaElement already
connected previously to a different MediaElementSourceNode.`
<https://issues.chromium.org/issues/40580139>. Cache the node per element; never call it in a
React render or effect that can re-run.

**CORS: cross-origin audio yields digital silence, not an error.** Spec §1.22.4 "Security with
MediaElementAudioSourceNode and Cross-Origin Resources": "a MediaElementAudioSourceNode MUST
output **silence** instead of the normal output of the HTMLMediaElement if it has been created
using an HTMLMediaElement for which the execution of the fetch algorithm labeled the resource
as CORS-cross-origin." No exception is thrown, nothing logs, the element reports that it is
playing — you simply get zeros out of the graph, so both the sound and every feature die
together. Fix: serve the audio same-origin,
or set `audioEl.crossOrigin = 'anonymous'` **before** setting `src` and have the server send
`Access-Control-Allow-Origin`. `fetch()` + `decodeAudioData` has the same CORS requirement but
at least fails loudly.

**`decodeAudioData` vs `MediaElementSource`:**

| | `decodeAudioData` + `AudioBufferSourceNode` | `createMediaElementSource` |
|---|---|---|
| Memory | full track decoded to Float32 in RAM: `44100 * 2ch * 4B` ≈ **353 kB/s**, ~**21 MB per 60 s** | streaming, small |
| Start latency | must download + decode whole file first | plays as it buffers |
| Seeking | re-create the node each time; `start(when, offset)` | native `currentTime` |
| Offline pre-analysis | **yes** — you can render the whole track through an `OfflineAudioContext` faster than real time and precompute beats/sections | no |
| Transport UI | you build it | free, `<audio controls>` |

Use `MediaElementSource` for user-supplied/long tracks. Use `decodeAudioData` when you own the
track and want a precomputed beat grid — offline analysis beats any real-time beat tracker and
costs you nothing at runtime (§6.7).

**Clocks.** `ctx.currentTime` advances in render-quantum steps and "always represents the time
of the start of the next audio block to be processed" (§1.1). It is not `performance.now()`.
For scheduling visuals against audio, read `ctx.currentTime` once per rAF and interpolate;
account for `ctx.outputLatency` (audio you *hear* is `outputLatency` behind `currentTime`).

**Multiple reads per frame are free but useless.** Spec §1.8.3: "If another call to
`getByteFrequencyData()` or `getFloatFrequencyData()` occurs within the same render quantum
as a previous call, the current frequency data is not updated with the same data. Instead, the
previously computed data is returned." So the FFT runs at most once per render quantum
(128 frames = **2.90 ms** at 44.1 kHz, **2.67 ms** at 48 kHz), i.e. ~345 Hz max. A 60 Hz rAF
loop reading once per frame gets a *fresh* FFT each time but **skips ~5 of every 6 render
quanta**. That is the core reason accurate onset detection cannot live in rAF (§7).

### 1.7 Sample rate

`BaseAudioContext.sampleRate` is read-only and is "the preferred sample rate of the output
device" unless you pass `new AudioContext({ sampleRate: 44100 })`. Requesting a rate forces a
resample of everything, including the `MediaElementSource` output — the spec explicitly allows
this: "If the sample rate of the HTMLMediaElement differs from the sample rate of the
associated AudioContext, then the output from the HTMLMediaElement must be resampled to match
the context's sample rate" (§1.22).

**Pinning `sampleRate: 44100` is worth it**, because every constant you tune (bin indices,
hop-to-seconds, tempo lag bins) then stops depending on the user's audio interface. macOS
commonly runs 44100, Windows/Bluetooth commonly 48000. Never hard-code 44100 without pinning
it; always derive Hz-per-bin as `ctx.sampleRate / analyser.fftSize`.

### 1.8 AudioWorklet

- Render quantum is **128 frames** by default: spec `AudioContextRenderSizeCategory` —
  `"default"`: "The AudioContext's render quantum size is the default value of 128 frames."
  Web Audio 1.1 adds `renderSizeHint` (`"default"` | `"hardware"` | an integer) and
  `BaseAudioContext.renderQuantumSize`; it "is a hint that might not be honored."
- Timing budget: Chrome's guidance is "the timing budget of render quantum (~3ms at 44.1kHz)";
  exceed it and "it will affect the onset timing of subsequent callback function and eventually
  cause glitches." <https://developer.chrome.com/blog/audio-worklet-design-pattern/>
- Worklet → main thread: `port.postMessage` is "suboptimal for real-time audio processing
  because of repetitive memory allocation and messaging latency"; the recommended pattern is a
  **`SharedArrayBuffer` ring buffer with `Atomics`**. Same source.
- `SharedArrayBuffer` requires a secure context **and** cross-origin isolation:
  `Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy: require-corp`,
  checkable via `self.crossOriginIsolated`.
  <https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/SharedArrayBuffer>
- Allocate nothing inside `process()`. No `new Float32Array`, no array literals, no closures —
  GC in the audio thread is a glitch.
- `ScriptProcessorNode` is marked **DEPRECATED** in the spec; legal `bufferSize` values are
  256, 512, 1024, 2048, 4096, 8192, 16384. It runs on the main thread and will glitch. Do not
  use it for new code.

**Pragmatic escape hatch:** if you do not want the COOP/COEP burden, a worklet that computes
its features down to a ~20-float summary and `postMessage`s that summary at ~86 Hz (every 512
frames) is perfectly fine. The postMessage warning is about shipping *audio buffers*, not
about 20 floats.

---
