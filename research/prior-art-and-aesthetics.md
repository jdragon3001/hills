# Audio-reactive 3D terrain visualizers — prior art, aesthetics, and mapping design

Research report. Sources are linked inline. Anything marked **[inference]** is reasoning, not a citation.

---

## 0. VERDICT FIRST — Q3: morph-the-whole-field vs. spatial-history-scroll

**Spatial-history scroll. Not close. And the brief itself is what decides it.**

The brief asks for *more musical activity → more hills (higher spatial frequency)*. "Higher spatial frequency" is
the **one parameter you can never animate in a coherent noise field**. So the morph-the-field approach is not
merely worse here — it is structurally unable to deliver the stated requirement without the landscape visibly
sliding apart.

### 0.1 Why animating noise frequency makes the world swim (the actual math)

Terrain as a field: `h(p, t) = A(t) · fbm( f(t) · p )` where `p = (x, z)` in world space.

- **Animating `A` (amplitude) is safe.** `∂h/∂t = A'(t)·fbm(f·p)`. The motion is purely vertical and purely local.
  Hills grow and shrink *in place*. Nothing slides.
- **Animating `f` (frequency) is catastrophic.** By the chain rule:

  ```
  ∂h/∂t = A · (df/dt) · ( ∇fbm(f·p) · p )
  ```

  The `· p` term is the killer: **the apparent lateral velocity of a terrain feature is proportional to its
  distance from the noise-space origin.** A hill 10 units out creeps. A hill 400 units out — i.e. everything at
  your horizon — rips sideways 40× faster. The entire landscape appears to flow/expand out of an invisible
  centre. Artists call it *swimming*, *sliding*, or *boiling*. **[inference — the derivation is mine, the
  artifact is well documented]**

  Corroboration that this is a real, named, reproduced artifact:
  - Cinema 4D users report exactly this: animating a noise node's frequency between two values makes the
    intermediate frames show "exaggerated erratic movement" —
    <https://www.core4d.com/ipb/forums/topic/55567-animating-noise-frequency-results-in-unwanted-side-effects/>
  - snibgo's fractal-noise-animation notes that in fBm the octaves do **not** move together under parameter
    change: *"higher frequency noise moves fastest"* — <https://im.snibgo.com/fracnseanim.htm>. So even a small
    frequency animation shears the octaves against each other, which is the visual signature of "cheap procedural".
  - Octane users hit the same on the default procedural noise:
    <https://render.otoy.com/forum/viewtopic.php?t=57511>

- **Domain warping and offset animation are safe** (`fbm(f·p + o(t))`) — that is a rigid translation, everything
  moves at one speed. This is why every good infinite-terrain implementation animates the *offset*, never the
  *scale*. See the Godot vertex-displacement doc for the canonical minimal form
  (`float height = fbm(VERTEX.xz * 4.0); VERTEX.y += height * 0.5;` — the `4.0` is a **constant**):
  <https://docs.godotengine.org/en/3.0/tutorials/3d/vertex_displacement_with_shaders.html>

### 0.2 Why morphing is also perceptually wrong under a moving camera

Under a flying camera, everything on screen already has an optic-flow velocity determined by camera speed and
depth. If the terrain *also* morphs, you superimpose a second, inconsistent flow field on top of it — strongest
in the periphery, where features are furthest from the noise origin and moving fastest. Peripheral optic flow is
precisely what drives **vection**, and conflicting vection is the primary driver of visually-induced motion
sickness (see §4.2). A scrolled-history landscape has exactly **one** coherent flow field: every point moves at
camera velocity and nothing else. It is the most comfortable possible construction. **[inference, grounded in
the vection literature in §4.2]**

Secondary but real: if the field morphs, **terrain you already flew over changes behind and beside you**. The
viewer's spatial memory is contradicted every frame. The world stops feeling like a place.

### 0.3 Why time→distance is the *right* isomorphism

Music is a time series. A landscape is a spatial series. Mapping time onto the depth axis and letting the camera
travel it at constant speed is the natural, and historically standard, encoding — it is the **waterfall
spectrogram**, which predates WebGL by decades.

Real, verifiable implementation using exactly the one-row-per-frame scroll:
- **conwayjw97/3D-Spectrogram** — <https://github.com/conwayjw97/3D-Spectrogram>,
  live: <https://conwayjw97.github.io/3D-Spectrogram/>. Reading `app.js`, the history buffer is a ring scrolled
  with a single call:

  ```js
  audioData.copyWithin(rowSize, 0, audioData.length - rowSize);  // shift every row back one, drop oldest
  ```

  New FFT frame is written into the freed front row (RGBA-packed, `val,val,val,255`), the whole thing lives in a
  data texture, and the vertex shader reads it via a `u_writeIndex` uniform so no per-frame geometry upload is
  needed. Grid is `new THREE.PlaneGeometry(width, depth, freqSamples-1, timeSamples-1)`, default **128×128**,
  world size 100×100.

This also happens to be the single strongest answer to *"the visualizer looks identical for every song"* (§4.6):
with spatial history, **the landscape literally is the song's structure**. A quiet intro is a plain; the drop is
a mountain range you can see coming from 5 seconds away.

### 0.4 The catch — naive spatial history *is* the "Winamp spectrum extruded into 3D" look

This must be said plainly, because it is the failure mode the brief is trying to avoid. The classic waterfall
spectrogram looks cheap for three specific, fixable reasons:

1. **FFT bin index is mapped directly to the X axis.** Adjacent bins are highly correlated, so you get long
   ridges running along Z — corrugated iron, a graph, not a landscape.
2. **The X axis is semantically meaningful** (left = bass, right = treble), which forbids isotropy. Real terrain
   has no preferred horizontal direction.
3. **Row pitch is tied to frame rate**, so the terrain's Z-scale silently depends on your GPU.

The fix is to keep the *architecture* (spatial history) and throw away the *mapping* (bin→X).

### 0.5 Recommended architecture — "frozen strips": terrain is a pure function of world position, music writes a 1-D parameter track indexed by distance

Three layers, and only one of them ever knows about audio.

**Layer A — the shape field. Defined in world space. Never animated. Ever.**
`h_base(x, z)` is a fixed function of world coordinates with fixed frequencies. The camera moves through it.
Zero swim, zero pop, trivially cacheable, and correct by construction. This is the same principle as
ZyFou/ProceduralTerrains, whose whole design rule is *terrain is a deterministic function of `(world XZ, seed,
params)`; `Math.random()` is never used for shape* — <https://github.com/ZyFou/ProceduralTerrains>

**Layer B — the score strip.** A 1-D ring buffer indexed by **world Z**, not by frame. Every time the camera
advances a fixed spatial pitch `Δz` (say 2 world units), you append **one** sample of the music's current state:

```
{ density, bandEnergy[0..3], onsetFlag, brightness, ... }
```

Advance on **distance travelled, not on elapsed time** — otherwise the terrain's Z-scale changes with frame
rate, which is the bug conwayjw97's row-per-frame scroll has (harmless in a static orbit view, fatal in a
fly-through). **[inference]**

**Layer C — the terrain.** `h(x,z) = shape(h_base, scoreStrip[z])`. Because the strip entry at a given Z is
written once and then **frozen forever**, terrain that has been born never changes again. This is the whole
trick: *every temporal artifact class — swimming, popping, morph-behind-you — is eliminated by construction, not
by tuning.*

### 0.6 How to get "more hills / shorter" and "fewer hills / taller" without touching frequency

Two options; the second is better for this brief.

**Option 1 — fixed-frequency octave crossfade.** Keep a bank of octaves at **constant** frequencies
`f, 2f, 4f, 8f` and animate only their **weights**. Amplitude-only ⇒ vertical-only ⇒ no lateral slide (§0.1).
Density up = shift weight from coarse to fine octaves. And you get "shorter on average" for free: in standard fBm
the amplitude of octave *i* is `gain^i`, so the fine octaves are inherently lower-amplitude. Shifting weight up
the octave ladder automatically yields more, smaller bumps. Standard fBm intuition —
<https://iquilezles.org/articles/fbm/>. Crossfading between two fixed-frequency layers is also the workaround
the C4D thread arrives at rather than animating frequency (see §0.1 link).

**Option 2 (recommended) — a cellular hill field with per-hill control.**
Partition world XZ into cells of fixed size `s`. Each cell deterministically hashes to a hill centre, a radius,
and a **band assignment**. Height is the smooth-max (`smax`, see §2) of the bumps in the 3×3 cell neighbourhood:

```
h(p) = smax_over_neighbours( bumpProfile(|p - centre_i| / r_i) * amplitude_i , k )
```

- **Hill count** is controlled *not* by changing `s` (that would slide everything — same `·p` problem) but by a
  per-cell **presence** term: `present_i = smoothstep(hash_i - w, hash_i + w, density(z_of_cell))`. Cells whose
  hash falls below the current density threshold produce a hill; others produce nothing. Because `density` is
  read **once, at the cell's birth Z, and frozen**, presence never flips after the fact — so it never pops.
- **Per-hill height inconsistency correlated with different instruments** — the exact third bullet of the brief —
  falls straight out: `amplitude_i = base * bandEnergy[ hash_i % 4 ]` sampled from the score strip at the cell's
  birth Z. Hill A was born from the kick, hill B from the hats, hill C from the vocal. They differ, and they
  differ *for a musical reason*. **[inference — this is design, not a cited technique]**
- **Height/density anticorrelation**: scale `base` by `1/sqrt(density)` (or any decreasing function) so total
  displaced volume is roughly conserved. Many hills ⇒ each is shorter. Few hills ⇒ each is taller. This is the
  brief's first two bullets in one line.
- `smax` with a healthy `k` is what makes overlapping hills merge into ridges and saddles rather than
  intersecting cones — this is the same operator as iq's smooth minimum, negated:
  <https://iquilezles.org/articles/smin/>

Add a small, **static** fine-detail fBm on top for surface interest. Static ⇒ free ⇒ never swims.

### 0.7 Lookahead: the terrain at your horizon is the music from N seconds ago — unless you cheat

Spatial history has one honest cost. If a strip is born at the horizon and travels to the camera, the viewer sees
each musical moment **`horizonDistance / cameraSpeed` seconds after it was heard**. At 300 world units of
horizon and 60 u/s that's a 5-second lag between hearing the drop and flying into it.

Two resolutions:

- **Live/mic input**: accept it, and *sell* it. Terrain at the horizon = now; you fly into your recent past. Keep
  lookahead in the **2–6 s** band; longer and the correlation between sound and sight stops being perceptible.
  **[inference]**
- **File input (recommended default)**: pre-analyse the *entire* track offline before playback with
  `decodeAudioData` + `OfflineAudioContext`, then generate terrain from the **future**. A strip born at the
  horizon carries the music from `t_now + lookahead`, so the moment it passes under the camera is exactly the
  moment it plays. Perfect sync, and you get free extras only offline analysis can give: global loudness
  normalisation (kills the "every song looks the same" *and* the "quiet song looks flat" problems at once),
  whole-track structure, and true beat-grid alignment. This is the strongest single argument for the
  `decodeAudioData` path over `createMediaElementSource` (§5.6).

### 0.8 What morphing *is* still good for

Not everything must be frozen. Safe to morph continuously, because none of it moves anything laterally:

- global vertical scale (a gentle "loudness breathing"), kept slow — ≤ ~0.15 Hz
- material colour / hue, fog density, light intensity and direction
- camera speed, height, FOV (gently — see §4.2)
- post-processing: DOF focus distance, bloom threshold

Rule of thumb: **anything that changes where a vertex is in XZ must be frozen; anything that changes only Y-scale,
colour, or light may morph.** **[inference]**

### 0.9 Smoothing rates (frame-rate independent)

Use exponential damping, not naive `lerp(a, b, 0.1)` — the latter is frame-rate dependent and gives a different
feel at 60 vs 144 Hz:

```
x += (target - x) * (1 - Math.exp(-lambda * dt));   // lambda in 1/seconds
```

Rory Driscoll, *Frame Rate Independent Damping using Lerp* —
<https://www.rorydriscoll.com/2016/03/07/frame-rate-independent-damping-using-lerp/>; Freya Holmér's writeup of
the same identity — <https://mastodon.social/@acegikmo/111931613710775864>. `1/lambda` is the time constant.

Suggested starting values **[inference — tuning, verify by eye]**:

| Signal | λ (1/s) | time const | why |
|---|---|---|---|
| per-hill height | — | — | **frozen at birth, never smoothed** |
| `density` (hill count) | 0.5 – 1.0 | 1–2 s | must move over *bars*, not beats, or the horizon churns |
| global loudness / height scale | 3 – 6 | ~0.2–0.3 s | tracks phrases |
| band energies (attack) | 30 – 60 | ~20–30 ms | transients must be crisp |
| band energies (release) | 3 – 6 | ~0.2–0.3 s | asymmetric: fast attack, slow release |
| camera speed | 0.3 – 0.8 | 1.5–3 s | see §4.2; acceleration is the sickness-maker |

**Non-obvious trap:** `AnalyserNode.smoothingTimeConstant` (default **0.8**) is itself an exponential smoother
applied *per `getByteFrequencyData` call*, so its effective time constant scales with your frame rate. For
correctness set it to **0** and do your own `dt`-aware smoothing above. MDN —
<https://developer.mozilla.org/en-US/docs/Web/API/AnalyserNode/smoothingTimeConstant>

### 0.10 Summary table

| | Morph the whole field | Spatial history scroll (frozen strips) |
|---|---|---|
| Can express "more hills" | ❌ requires animating frequency ⇒ swim | ✅ octave weights or per-cell presence, amplitude-only |
| Terrain behind you | changes — breaks spatial memory | frozen — world feels real |
| Optic flow | two conflicting fields ⇒ nausea risk | one coherent field at camera velocity |
| Per-hill independent heights | very hard | trivial — each cell reads its own band at birth |
| Reads the song's structure | no — instantaneous state only | yes — you see the drop coming |
| Every song looks the same? | yes, likely | no — landscape *is* the arrangement |
| Chunk/LOD popping | same risk | same risk, but §4.5 fixes apply cleanly |
| Cost | terrain must be regenerated every frame | generate one strip per `Δz`; rest is static |

---

<!--SECTION-1-->

<!--SECTION-2-->

## 4. Common failure modes to design around

### 4.1 Strobing / photosensitive epilepsy — the actual thresholds

**WCAG 2.2 SC 2.3.1 "Three Flashes or Below Threshold" (Level A)** —
<https://www.w3.org/WAI/WCAG22/Understanding/three-flashes-or-below-threshold>

> "Web pages do not contain anything that flashes more than three times in any one second period, or the flash
> is below the general flash and red flash thresholds."

A **flash** is "a pair of opposing changes in relative luminance." Content passes if **either**:

- there are **≤3 general flashes and/or ≤3 red flashes in any one-second period**, **or**
- the combined flashing area is **≤ 0.006 steradians** within any 10° visual field — i.e. **≤25% of any 10°
  visual field**, measured as a **341×256 pixel** rectangle (= 87,296 px, representing 10° at a 1024×768
  viewing distance).

**General flash** = a pair of opposing relative-luminance changes of **≥10%** of max relative luminance (1.0),
*where the darker state is below 0.80 relative luminance*.
**Red flash** = any opposing transition involving saturated red — one state has `R/(R+G+B) ≥ 0.8` and the two
states differ by more than **0.2** in the CIE 1976 UCS diagram.

**SC 2.3.2 "Three Flashes" (Level AAA)** — <https://www.w3.org/WAI/WCAG22/Understanding/three-flashes> — has
**no exemptions at all**: >3 flashes/second fails regardless of brightness, area, or colour.

Industry equivalent: the **Harding FPA**, the de-facto implementation of **ITU-R BT.1702** —
<https://en.wikipedia.org/wiki/Harding_test>

#### The BPM math — why "flash the whole screen on the kick" is not shippable

A fullscreen visualizer covers vastly more than 25% of a 10° field, so **the area exemption is unavailable by
construction**. You are left with only the ≤3 Hz cap or the sub-10%-luminance-delta escape.

| Flash keyed to | Tempo where the flash rate hits 3 Hz | Practical consequence |
|---|---|---|
| quarter note (1/beat) | **180 BPM** | DnB / hardcore (160–180) sits at or over the line |
| 8th note (2/beat) | **90 BPM** | house/techno at 120–135 BPM ⇒ **4.0–4.5 Hz — already failing** |
| 16th note (4/beat) | **45 BPM** | anything ≥120 BPM ⇒ **8–12 Hz — 3–4× over** |

Since most dance music is 100–180 BPM and visualizers conventionally react to hats/snares on subdivisions,
**a naive "brighten the whole frame on every onset" design fails SC 2.3.1 for essentially all mainstream
electronic music.**

**Design rules that follow:**

1. **No full-frame uniform luminance flash driven by onset detection.** Ever. Not at any tempo — you cannot know
   the user's BPM in advance.
2. If you flash on transients, either coalesce onsets closer than **~333 ms** into a single visual event
   (hard-capping at 3 Hz), **or** keep every delta under 10% relative luminance **with the darker state at or
   above 0.80** — i.e. pulse *bright → slightly less bright*, never toward black.
3. Prefer **localized** reactive elements (a hill's rim light, a particle burst, a bloom on one ridge) over
   whole-canvas brightness. Keeps you under the 25%-of-10°-field exemption even at fast tempos.
4. Avoid saturated red entirely. (Convenient — the target palette is green.)
5. Ship a **"reduce flashing / reduce motion"** toggle wired to `prefers-reduced-motion` —
   <https://developer.mozilla.org/en-US/docs/Web/CSS/@media/prefers-reduced-motion>. This is the accepted
   mechanism; MDN explicitly ties it to vestibular risk from "scaling or panning large objects."

**This is good news for the target aesthetic.** Clean bright studio lighting on matte green hills is inherently
low-contrast and low-flash. The soft look and the safe look are the same look.

### 4.2 Motion sickness from the flying camera

**Vection** — illusory self-motion from visual flow alone — is the mechanism. It works on a flat monitor, just
more weakly than in VR. Sensory-conflict theory: sickness arises when vision reports self-motion the vestibular
system doesn't corroborate. Constant velocity produces a *steady* mismatch the brain partially adapts to;
**acceleration and rotation continuously re-trigger it**, which is why they are far worse.

The canonical mitigation is dynamic FOV restriction: **Fernandes & Feiner, "Combating VR Sickness through Subtle
Dynamic Field-of-View Modification", IEEE 3DUI 2016** (Best Paper) —
<https://www.semanticscholar.org/paper/Combating-VR-sickness-through-subtle-dynamic-Fernandes-Feiner/c2378b9809763e862533c1edd2771b1b68fde5ad>,
coverage: <https://magazine.engineering.columbia.edu/fall2016/combating-virtual-reality-sickness>. Soft-edged FOV
cutout applied when visual/physical mismatch is high; in a 30-participant Rift DK2 study it **reduced reported
sickness without reducing presence, and most participants never noticed it**. Follow-up on asymmetric
restriction: <https://dl.acm.org/doi/fullHtml/10.1145/3485279.3485284>

**Concrete rules for a minutes-long flythrough on a monitor:**

- **Constant forward velocity.** If speed must respond to the music, ease it over seconds (λ ≈ 0.3–0.8, §0.9),
  never per-beat. Per-beat speed modulation is per-beat acceleration — the single worst thing you can do.
- **Zero camera roll.** Horizon dead level.
- **No beat-synced head bob / camera shake.** This is repeated small rotational conflict — the worst category.
- **Slow, small yaw/pitch only** — a gentle sinusoidal drift, no snapping.
- **Moderate FOV** (50–65°). Ultra-wide exaggerates peripheral flow. **[inference]**
- A **subtle edge vignette** during motion is a free screen-space analogue of the FOV restrictor — and it also
  happens to reinforce the soft-focus miniature look (§2.5). Two problems, one effect.
- Respect `prefers-reduced-motion`: slow or stop the camera, don't just dim things.

### 4.3 "Everything pulses on the kick"

The root cause is one degree of freedom: every visual parameter driven by a single RMS value. Fix by extracting
**perceptually distinct** features and giving each its own visual channel *and its own time constant*.

**Meyda.js** — <https://meyda.js.org/audio-features.html> — features worth using and what they mean:

| Feature | Perceptual meaning | Good visual target |
|---|---|---|
| `rms` / `loudness` (Bark-scale) | overall intensity; Bark version is closer to *perceived* loudness than raw RMS | global height scale, camera speed |
| `spectralCentroid` | timbral **brightness** — high = harsh/bright, low = warm/dark | hue shift, light colour, sky tint |
| `spectralFlux` | how fast the spectrum is changing — **spikes on onsets**; far better onset cue than RMS in dense mixes | hill birth events, rim-light pops |
| `spectralFlatness` | tonal (≈0) vs noisy (≈1); sine ≈ 0, white noise ≈ 1 | roughness / surface detail amount |
| `zcr` | percussive/noisy vs pitched | detail-octave weight |
| `perceptualSharpness` | Bark-loudness-based "sharpness"; separates drum timbres | which band a hill listens to |
| `chroma` | pitch-class content — harmony/key | palette rotation, not motion |
| `spectralRolloff` | frequency below which 99% of energy sits | horizon/fog colour |

For the "density" parameter specifically, **spectral flux and onset *rate* over a multi-second window** is the
right driver — not loudness. Musical *activity* is event density, not volume. **[inference]**

**essentia.js** — <https://mtg.github.io/essentia.js/>, <https://github.com/MTG/essentia.js> — WASM port of the
Essentia MIR library. Adds proper onset detection, beat tracking / BPM, key & chord estimation, and
danceability. Ideal for the **offline whole-track pre-pass** recommended in §0.7.

**RMS vs onset detection**: RMS thresholding works only on monophonic material with hard transients. Spectral
flux (Meyda `spectralFlux`, librosa `onset_strength`) catches onsets in dense mixes and low-energy note starts —
<https://librosa.org/doc/main/generated/librosa.onset.onset_backtrack.html>. "Flash on RMS threshold" is exactly
why cheap visualizers feel sluggish and behind the beat.

**Different time constants per element** is the other half of the fix. An envelope follower with separate attack
and release (`coeff = exp(-1/(timeMs · sampleRate/1000))`) driven off the *same* onset can produce a 1–5 ms
attack / 30–100 ms release "strike" on one element and a 500 ms–2 s release "afterglow" on another. One envelope
everywhere collapses back into monotony. See §0.9 for suggested λ values.

### 4.4 Terrain swimming

Covered in depth in §0.1. Summary: **animate offset, never frequency.** `noise(p + v·t)` is a rigid translation —
every sample moves by the same vector, locally coherent. `noise(p · f(t))` is a non-uniform rescale about the
origin — displacement ∝ distance from origin, so the field slides apart. The frozen-strip architecture (§0.5)
sidesteps the question entirely by never animating the field at all.

### 4.5 Popping at chunk boundaries

Two distinct problems:

- **Cracks** between adjacent chunks at different LOD. Fixes: **skirts** (a downward-hanging ring of geometry
  around each chunk, dropped in the vertex shader) — the approach in ZyFou/ProceduralTerrains,
  <https://github.com/ZyFou/ProceduralTerrains>; or matching boundary vertices exactly.
- **Popping** as vertices snap between LOD levels. Fix: **geomorphing** — each vertex carries its height in the
  *next lower* LOD, and the vertex shader lerps between the two over a transition band. Canonical writeup:
  *Terrain Geomorphing in the Vertex Shader* (ShaderX²), Wagner —
  <https://www.gamedev.net/tutorials/_/technical/graphics-programming-and-theory/terrain-geomorphing-in-the-vertex-shader-r1936/>,
  PDF: <https://www.ims.tuwien.ac.at/publications/tuw-138077.pdf>. A LOD value of 2.25 = "25% of the way from
  LOD 2 to LOD 3." **CDLOD** generalises this with a quadtree.
  General background: <https://en.wikipedia.org/wiki/Popping_(computer_graphics)>

**[inference] For this project you may not need LOD at all.** A soft, low-frequency hill field has very low
geometric complexity. A single 256×256 or 384×384 grid, shaded in the vertex shader, with the far edge hidden in
fog and the near edge behind the camera, is likely enough — and no LOD means no popping and no geomorphing code.
That is the lazy correct answer; add LOD only if a profiler demands it.

### 4.6 "It looks the same for every song"

**Loudness normalisation is the double-edged tool.** EBU R128 targets integrated **−23 LUFS**; ReplayGain 2.0
targets **−18 LUFS** — <https://en.wikipedia.org/wiki/EBU_R_128>, <https://github.com/Moonbase59/loudgain>. Both
measure *once per programme* and apply a single gain.

- **Helps**: without normalisation a quiet acoustic track looks visually dead and a brickwalled master saturates
  every effect.
- **Hurts**: per-frame AGC that rescales to the current min/max erases the difference between a quiet verse and
  a loud chorus, and between a delicate track and a wall of sound. Everything flattens to the same intensity —
  the visual equivalent of the loudness war.

**The fix, by analogy to R128's "measure once per programme":** normalise against a **slowly-decaying running
envelope** (fast attack, release on the order of **10–30 s**), not the instantaneous frame. Preserves within-song
dynamics while adapting across songs. Better still, per §0.7: if the file is fully decoded, compute integrated
loudness over the **whole track** offline and use one fixed gain — exactly ReplayGain, and strictly correct.

But normalisation is not the real answer to this failure mode. **The real answer is §0.3**: with spatial history,
the landscape is the arrangement. A song with a long ambient intro and a hard drop produces a visibly different
landscape from a four-on-the-floor track with uniform density, because the terrain *records* that difference in
space rather than averaging it away in time.

---

## 5. UI/UX for the web app

### 5.1 What the good ones actually do

| App | URL | Notable UX |
|---|---|---|
| **audioMotion** | <https://audiomotion.dev/> · <https://github.com/hvianna/audioMotion-analyzer> · <https://github.com/hvianna/audioMotion.js> | Cleanest engineering. Fullscreen support, HiDPI-aware. Shortcuts: `Shift+↑/↓` analyzer height, `C` radial toggle, `↑/↓` volume. |
| **Butterchurn** | <https://github.com/jberg/butterchurn> · butterchurnviz.com | WebGL2 Milkdrop port. Shortcuts: `Space`/`→` next preset, `Backspace`/`←` previous, `H` hard-cut. Requires WebGL2. |
| **Kaleidosync** | <https://kaleidosync.com> | Spotify OAuth + audio-features API (tempo, timbre, danceability) rather than local files. ~10 sliders, 20+ modes. Ships a **"Zen mode"** that runs passively with no audio — a fallback for "I have nothing to play." |
| **Specterr** | <https://specterr.com/music-visualizer/> | Confirmed **drag-and-drop WAV/MP3 straight onto the canvas** → immediate reactive preview → style panel → video export. |
| **Visicality** | <https://visicality.derekwolpert.com> · <https://github.com/derekwolpert/Visicality> | Explicitly "auto-hides when audio is playing and no mouse movement is detected." |
| **Chrome Music Lab** | <https://musiclab.chromeexperiments.com> | Educational toys, not a file/mic visualizer — different category. |
| **Spotify Canvas** | — | Artist-uploaded 3–8 s silent looping video. **Not** audio-reactive. Not a UX precedent; noted to avoid conflation. |

Milkdrop (Ryan Geiss, 2001) established the enduring conventions: preset cycling by hotkey, hard-cut vs. blended
transitions, community preset libraries. Butterchurn ports those presets directly.

### 5.2 Recommended minimal UI

Three sources, one row, nothing else on screen while playing.

- **Drop a file anywhere on the canvas** (Specterr's pattern). Whole-window drop target with a subtle overlay on
  `dragenter`. No "browse" button competing for attention — but keep a hidden `<input type=file>` triggered by
  click-through for accessibility and mobile.
- **Demo track, autoplay-ready.** *Non-negotiable.* Most first-time visitors have no file to hand; if the first
  screen is an empty file picker, most of them leave. Kaleidosync's Zen mode exists for exactly this reason.
  Bundle one short, well-structured royalty-free track (quiet intro → build → drop — so the terrain visibly
  changes shape). Sources with clear licences: **Free Music Archive** (CC), **ccMixter**, **Kevin MacLeod /
  incompetech** (CC-BY, attribution required), **Pixabay Music**. Ship the attribution in the footer.
  *(No single canonical demo-track source was confirmed in use by the apps surveyed — this is a recommendation.)*
- **Microphone**, behind an explicit button. Never request on load. See §5.6.

### 5.3 Controls

Minimal set, all also on keyboard:

| Key | Action | Note |
|---|---|---|
| `Space` | play / pause | Universal media convention. **Butterchurn uses Space for next-preset instead** — a deliberate divergence for preset-cycling apps. For a listening-focused visualizer, play/pause wins. |
| `F` / double-click | fullscreen | Fullscreen API; `F` and double-click are the video-player convention (YouTube, native `<video>`). **[convention, not per-app confirmed]** |
| `H` | hide/show UI | |
| `←` / `→` | seek ±10 s | file playback only |
| `↑` / `↓` | volume | audioMotion's mapping |
| `Esc` | exit fullscreen | browser-handled |

Plus a scrub bar for file playback (needs `AudioBufferSourceNode` restart-at-offset — see §5.6).

### 5.4 Hiding the UI

Auto-hide on mouse idle **while playing**. Observed timeouts: a general video-mouse-hider extension defaults to
**2 s**; YouTube uses **4 s**. No visualizer-specific canonical value was found. **Recommend 3 s.** Fade out over
~400 ms, restore instantly on any mouse move or key press. Also hide the cursor (`cursor: none`). Never auto-hide
while paused.

### 5.5 Fullscreen

`element.requestFullscreen()` on the canvas *container* (not the canvas itself, so overlay UI survives). Listen
for `fullscreenchange` and resize the renderer. On mobile, iOS Safari's Fullscreen API support is partial — fall
back to a CSS-fixed pseudo-fullscreen.

### 5.6 Web Audio API practicalities that will bite you

1. **AudioContext starts `suspended`.** Chrome's autoplay policy has covered Web Audio since Chrome 71:
   > "If an `AudioContext` is created before the document receives a user gesture, it will be created in the
   > 'suspended' state, and you will need to call `resume()` after the user gesture."

   — <https://developer.chrome.com/blog/autoplay/>,
   <https://developer.mozilla.org/en-US/docs/Web/API/AudioContext/resume>. Check `ctx.state` and gate the whole
   app behind one click.

2. **`createMediaElementSource` vs `decodeAudioData` + `AudioBufferSourceNode`** —
   <https://developer.mozilla.org/en-US/docs/Web/API/AudioContext/createMediaElementSource>,
   <https://developer.mozilla.org/en-US/docs/Web/API/BaseAudioContext/decodeAudioData>

   | | MediaElementSource | decodeAudioData + BufferSource |
   |---|---|---|
   | memory | low, streams progressively | whole decoded PCM resident |
   | seek | native `element.currentTime` | manual: stop + restart at offset (no native seek) |
   | long files | fine | heavy |
   | **whole-track offline pre-analysis** | **impossible without re-decoding** | **yes** |

   MDN: `decodeAudioData` "is the preferred method of creating an audio source... only works on complete file
   data, not fragments." **Given §0.7 (generate terrain from the musical future), `decodeAudioData` is the right
   choice for file input** — the pre-analysis pass is the whole point. Use `MediaElementSource` only if you later
   add streaming URLs.

3. **Connect to `ctx.destination` or there is silence.** Routing an element through
   `createMediaElementSource` diverts its audio into the graph; the `<audio>` element can look like it's playing
   while producing no sound.

4. **Mic constraints.** `getUserMedia({ audio: { echoCancellation: false, autoGainControl: false,
   noiseSuppression: false } })` — <https://developer.mozilla.org/en-US/docs/Web/API/MediaTrackConstraints>.
   MDN documents these as constrainable booleans but does **not** itself recommend disabling them for music;
   that guidance is **[inference from audio-engineering practice]** — all three are voice-call-tuned (AGC assumes
   one dominant voice, noise suppression assumes non-speech = noise) and will gate, pump, and distort music.
   Disable all three. Also expect AGC to actively fight your loudness normalisation if left on.

5. **AnalyserNode defaults** — all from MDN:
   - `fftSize` **default 2048**, power of 2 in **[32, 32768]**; invalid throws `IndexSizeError`
   - `frequencyBinCount` = `fftSize / 2` (read-only)
   - `smoothingTimeConstant` **default 0.8**, range [0,1] — a Blackman-windowed average against the previous
     frame. **Set it to 0** and do your own `dt`-aware smoothing (§0.9), because its effective time constant
     otherwise scales with your frame rate.
     <https://developer.mozilla.org/en-US/docs/Web/API/AnalyserNode/smoothingTimeConstant>
   - `minDecibels` **default −100**, `maxDecibels` **default −30** — these define the dB window mapped onto the
     0–255 byte output; anything at or below `minDecibels` clamps to 0. For music, −90/−20 is often a better
     window. **[inference]**
   - `getByteFrequencyData()` → `Uint8Array` 0–255, scaled/clamped, cheap. `getFloatFrequencyData()` →
     `Float32Array` raw dB, `-Infinity` on silence, more precise.
     <https://developer.mozilla.org/en-US/docs/Web/API/AnalyserNode/getByteFrequencyData>
