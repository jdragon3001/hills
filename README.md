# Hills

A music visualizer. The camera flies at a steady pace over soft green hills whose
shape *is* the music: busy passages grow many small hills, sparse passages grow
a few tall ones, and every hill you fly over was written by the music you heard
a couple of seconds ago.

**Status:** working personal project, tested in Chrome on macOS. It needs WebGL2. Not affiliated with Spotify; it only analyses whatever audio you route into it.

```bash
npm install
npm run dev      # http://localhost:5173
npm test         # DSP + end-to-end analysis checks
```

---

## Getting sound into it

Four ways in. Only the file player sends audio to your speakers; the live
captures analyse silently, because the sound is already coming out of your
speakers and re-routing it would double it.

### Spotify in a Chrome tab — works right now, nothing to install

Click **Listen to my computer**, pick the **tab** playing music in Chrome's
share picker, and tick **Also share tab audio**. That is the whole setup.

### Spotify desktop app on macOS — needs a loopback device

macOS gives no application a route to system audio, so Chrome can't see the
Spotify app no matter what it offers in the picker. You need a virtual audio
device in the middle:

```bash
brew install --cask blackhole-2ch     # asks for your admin password
```

Then, once:

1. Open **Audio MIDI Setup** (`/Applications/Utilities`).
2. **+** → **Create Multi-Output Device**. Tick both **MacBook Pro Speakers**
   and **BlackHole 2ch**. (This is what lets you still *hear* the music while
   it's also being copied to BlackHole.)
3. Set that Multi-Output Device as your Mac's sound output.
4. In Hills, click **Input device** and choose **BlackHole 2ch**.

Loopback by Rogue Amoeba does the same thing with a nicer UI, if you have it.

### A file

**Play a file**, or drag one anywhere onto the window. Nothing is uploaded —
the file never leaves the browser.

### Microphone

Whatever's in the room. Fine for a speaker in the same room, though room noise
and AGC make the analysis noticeably worse than a direct capture.

---

## Controls

| key | |
|---|---|
| `H` | hide / show the interface |
| `space` | play / pause (file mode) |
| `F` | fullscreen |
| `D` | feature meters — density, bands, onsets, BPM, fps |

The interface hides itself after a few seconds of no mouse movement.

---

## How it works

### The architecture: frozen strips

The naive way to do this is to make the terrain a function of the music *right
now* and morph it every frame. That fails, and it fails for a specific,
unfixable reason. Write the terrain as `h(p, t) = A(t) · fbm(f(t) · p)`:

- Animating the **amplitude** `A` is safe. `∂h/∂t = A'(t) · fbm(f·p)` — the
  motion is purely vertical and purely local. Hills grow and shrink in place.
- Animating the **frequency** `f` is fatal. By the chain rule
  `∂h/∂t = A · (df/dt) · (∇fbm(f·p) · p)`. That trailing `· p` means a
  feature's apparent lateral speed is proportional to its distance from the
  noise origin: a hill 10 units away creeps, a hill 400 units away — the whole
  horizon — rips sideways forty times faster. The landscape appears to flow
  out of an invisible centre. Artists call it *swimming*, and no amount of
  tuning removes it.

Since "more hills" means *higher spatial frequency*, the morphing approach
literally cannot express the brief without tearing the world apart.

So the terrain never morphs. Instead:

- **The shape field** (`src/terrain/shape.js`) is a fixed function of world
  position with fixed octave frequencies. The camera moves through it. Nothing
  else ever moves.
- **The score strip** (`src/terrain/strip.js`) is a 1-D ring buffer of musical
  parameters indexed by **distance along the flight path**, not by time. Every
  time the camera advances 1.2 world units, one row is appended a few hundred
  units ahead of the camera — and then frozen forever.
- Terrain beyond the write head reads the head's row, so the far distance is a
  smooth continuation of the present that commits as you reach it.

Everything follows from that. Terrain you have flown over never changes, so the
world reads as a place. There is exactly one optic-flow field on screen — at
camera velocity — which is the most comfortable construction available. And
the landscape *is* the arrangement: a quiet intro is a plain, a drop is a ridge
you can see coming from five seconds out.

Rows advance on **distance travelled, not elapsed frames**, so the terrain's
Z-scale is identical on a 60 Hz laptop and a 144 Hz monitor.

### The mapping (`src/mapping.js`)

Four noise octaves at fixed frequencies (1400, 620, 290, 135 world units), plus
a fifth at 90 units that exists only near the camera. Only their amplitudes
move.

| brief | mechanism |
|---|---|
| more going on → more hills | a soft window slides **up** the octave ladder as `density` rises |
| more hills → shorter | fBm amplitude falls as `gain^i`, so finer octaves are inherently lower — plus `relief` is explicitly scaled down by density |
| many hills → inconsistent heights | a low-frequency noise field modulates the fine octaves; its strength rises with density |
| correlated with parts of the music | octave *k* is fed by frequency band *k* — bass sculpts the landforms, hi-hats stipple the surface |

A floor under the two coarsest octaves keeps a broad landform beneath the
detail. Without it a dense passage collapses into an even rash of bumps —
the difference between hilly country and gravel.

**The parameters are smoothed in space, not in time**, and this is what makes
the landscape read as fluid rather than rigid. The score strip runs two
cascaded one-pole filters *per row of travel*, giving a ~110-world-unit length
scale — a third of the largest hill. Smoothing in time cannot give you that
guarantee: the same time constant is a different distance at a different speed
or frame rate, and half a second of smoothing is only ~12 world units, so a
single hill ends up with a different amplitude at its near end than its far
end. You see the hill being deformed along its own length, which is exactly
what "sudden and rigid" looks like. Two stages rather than one because a
single pole starts moving at full rate immediately — it eases *out* of a change
but lurches *into* it.

Measured: a hard step in the music produces a 10–90% change spread over **184
world units**, and the ramp leaves the step at under 15% of its peak slope.

### The analysis (`src/audio/`)

`density` — "how much is going on" — is deliberately **not** loudness. It's
three independent views of busy-ness so no single one can dominate:

- **onset rate** over a 2 s window, from half-wave-rectified spectral flux with
  an adaptive-median peak picker
- **spectral peak count**, a proxy for how many partials are sounding at once
  (a solo line sits at 3–4; a full mix with drums, bass, chords and a top line
  runs 20–40)
- **band spread**, how much of the spectrum is occupied at once

Onset rate and peak count use **fixed absolute scales**, not adaptive
normalisation. Run them through an auto-ranger and a sparse intro instantly
rescales itself to look maximally busy — that's the AGC failure that makes
every song look the same. Loudness and per-band energy *are* adaptive, with a
slow (10–20 s) decaying envelope, so a quiet acoustic track and a brickwalled
master both use the full range without flattening within-song dynamics.

`AnalyserNode.smoothingTimeConstant` is set to **0**. Its built-in smoother has
equal attack and release, is applied per read (so its time constant silently
scales with frame rate), and low-passes exactly the transients the onset
detector exists to find. All smoothing happens downstream in seconds-denominated
attack/release envelopes.

### The rendering (`src/terrain/terrain.js`, `src/scene.js`, `src/atmosphere.js`)

**A geometry clipmap, not a plane.** Resolving a 90-unit fold underfoot *and* a
ridgeline three kilometres away needs about 1.6 M uniform cells. Five nested
square levels — same 160 x 160 grid each, cell size doubling outward from 2.5 to
40 units — get both from ~100 k, because triangle size then stays roughly
constant in *screen* space. Two details make it seamless:

- **Every level snaps to the coarsest cell size**, not its own. Snap each to its
  own lattice and the holes stop lining up with the level inside, and you are
  into the usual clipmap business of L-shaped filler strips.
- **Seam vertices take the mean of their two neighbours.** Every second vertex
  on a level's outer boundary has no counterpart on the coarser lattice outside
  it; left alone that is a T-junction, and a T-junction on a silhouette is a
  hairline crack of sky. Averaging makes the fine edge exactly collinear with
  the coarse one, so cracks are impossible rather than merely unlikely.

Displacement happens in the vertex shader. Normals come from **central
differences** on the height function, not `dFdx` — screen-space derivatives give
a faceted look, which is the opposite of the target. The difference step is tied
to **camera distance, not to the level's cell size**: cell size is discontinuous
at every level boundary, and a discontinuous epsilon draws a visible crease
along each one.

The strip is read **once per vertex** and reused for all five samples. That is
not an optimisation. The strip is a half-float texture, so letting each sample
do its own lookup puts ~11-bit quantisation into a difference of nearly equal
numbers, where 1/eps² amplifies it — which painted the hillsides with contour
lines of pure numerical noise.

**Aerial perspective, per channel.** Fog is not a grey lerp. Extinction is
`exp(-od · vec3(1.22, 1.14, 1))`, so distance drains a surface *towards the
pale violet of the sky* rather than uniformly greying it. (Real air runs this
ratio the other way — blue scatters hardest — but the palette here is a cool
one and a blue haze would read as daylight, which is the thing being avoided.) Density is
height-based and integrated analytically along the view ray, so valleys pool
with haze while crests stay clear. And **the fog colour is the sky colour in the
same direction** — not a constant, the actual value the sky dome would draw if
the hill weren't there. The horizon then dissolves perfectly and the haze
brightens towards the sun for free.

**The palette is a material, not a place.** Pale cool greys leaning violet,
almost no chroma, no sun colour, nothing warm. High key on purpose: the dark
version of this read as murk, because looking down at a landscape most of the
frame is shadow side and a dark albedo under a low sun leaves only a bruise.
Think plaster model rather than hillside.

**Its own lighting rig, not PBR.** GGX puts a specular sheen along every crest,
which is exactly the plastic look, and charges per pixel for a highlight that
should not be there. Instead: four terms — key, sky dome, one warm bounce,
ambient — with wrapped diffuse for the deep translucent look of grass. Two
details carry most of it: **shadows multiply the key only and occlusion the
fills only** (a shadow on a clear day is lit by the whole blue dome, so it goes
blue, not black), and the **penumbra is coloured**, `pow(shadow, vec3(1, 1.2,
1.5))`, so shade reads as air.

Sun occlusion is a six-step sphere-trace of the coarse octaves towards the sun,
per vertex. Cloud shadows sample a noise deck **projected up the sun vector**,
not at ground XZ — which is what makes the patches lie across the terrain at the
angle the light is coming from. Their floor is 0.34, never zero.

Post-processing is bloom → tone map → SMAA → vignette + dither, in that order
and for that reason. Bloom must see HDR (three compiles tone mapping out of the
materials whenever the target is not the screen, so the chain gets genuine
linear light), and dither must come after the sRGB encode, because that is where
the eight-bit quantisation it exists to break up actually happens.

Antialiasing is **SMAA rather than MSAA**, and that is forced. `antialias: true`
on the renderer only ever applied to the default framebuffer, so introducing a
composer silently threw it away and every ridgeline went stair-stepped. The
obvious repair — `samples: 4` on the composer's targets — makes UnrealBloomPass
return pure red over most of the frame (bisected: identical at samples 0,
broken at 4). SMAA runs on the tone-mapped image instead, which is where it
belongs, and handles the near-horizontal edges a ridgeline is made of better
than 4x MSAA would.

### The camera (`src/flight.js`, `src/shots.js`)

A bird, not a dolly. Four things do the work:

- **It flies a heading**, not a sideways wobble. Yaw rate is a slow slice of a
  noise field, integrated into a heading; position follows that heading. So the
  path curves, and the curvature is continuous.
- **The bank leads the turn.** A pilot rolls in before the nose comes round, and
  a bird redirects its lift vector first; roll *preceding* heading is what makes
  a turn read as intended rather than as a reaction to being shoved. Since the
  yaw noise is a pure function of time, the future is free — the bank is
  computed from the same field evaluated 1.35 s ahead, which measures end to end
  as **0.4 s of visible lead**. It previously arrived a second and a half
  *late*, and no amount of tuning a lag turns it into a lead.
- **The bank is the turn**, by the coordinated-turn relation `tan φ = v·ω/g`, so
  `atan` rather than a gain and a clamp. A clamp saturates before the turn does,
  which decouples tilt from motion exactly when the turn is most visible — the
  reason a bank can end up looking like decoration.
- **It holds an altitude, not a clearance.** Both altitude springs are slow.
  A camera keeping a fixed height above the ground has to trace every slope it
  passes, and these reach forty degrees — at ninety metres a second that is
  forced vertical acceleration no amount of downstream smoothing can remove.
  Aircraft do not fly that way. Holding altitude and letting the ground rise
  and fall beneath cut peak vertical acceleration from **2.2 g to 0.8 g** and
  peak jerk by a factor of three, and it is a better reveal besides: the valley
  opens under you instead of dragging you down into it.
- **It is pitched below the horizon.** That is what makes the score strip
  invisible. Terrain past the write head has no music in it yet and reads the
  head's current row, so the whole far field shifts together every time the
  head advances — with the horizon in shot you watch the landscape being
  decided a kilometre away. `headDistance()` derives where the head goes from
  the camera's own geometry (`height / tan(pitch − halfFov)`), so every hill in
  frame was committed before it came into view, and it stays true when a shot
  regime changes the altitude or the field of view.

Everything is a critically damped spring, integrated implicitly so a dropped
frame can't overshoot. A spring carries velocity across frames and so has no
corner when its target moves; an exponential lerp restarts its approach every
frame and passes any kink in the target straight through to the picture.

The altitude target is a **soft** maximum of the ground around and ahead of the
camera — a temperature-weighted average, not `Math.max`, at both levels (the
ring of samples *and* the five look-ahead points). With a hard max, which sample
is the peak changes abruptly as the ring slides forward, putting a corner in the
target at every switch.

Ride height follows relief only weakly (`K = 0.28`) and over nine seconds. Track
it closely and the camera rises to meet every swell as it arrives, which
silently cancels "fewer hills, taller" before it ever reaches the screen.

**Shot regimes** (`src/shots.js`) are the fix for "beautiful for thirty
seconds". A viewer models a stationary process in ten or twenty seconds, after
which the shot carries no new information — and more noise of the same kind is
the same process. So clearance, speed, turn amplitude and field of view switch
between four regimes (cruise / skim / soar / carve) on musical *section*
changes, with durations drawn rather than fixed, never repeating, and preferring
the regime furthest from the current one. Contrast is the product.

Note which way the speed multipliers point: **the fast-feeling shot is the slow
one.** Perceived speed is optical flow, velocity over eye height, so dropping to
two thirds of cruising height already feels half again as fast; adding real
speed on top buys little sensation and a lot of vertical acceleration.

### The immediate channel (`src/response.js`, `src/motes.js`)

The terrain is a beautiful instrument and a hopeless one for rhythm. It is
committed several hundred units ahead of the camera, so the ground you fly over
is always a memory — and audio-visual desync is detectable at about **45 ms**.
Nothing routed through the strip can ever be in time.

So light, air and motes are wired straight to the analyser, with instant attack
and a tuned release (at 60 fps a frame is 16.7 ms, longer than any attack worth
modelling — all the character is in the fall). An onset moves the haze glow in
the same frame it is detected. A few thousand drifting motes also restore the
near-field parallax that a landscape a kilometre away cannot give: without
something passing close to the lens, the optical flow is nearly uniform and the
eye reads it as a slow zoom rather than as flight.

Between them: the immediate channel carries the rhythm, the terrain carries the
arrangement.

### Nothing flashes

A full-screen visualizer covers far more than 25% of a 10° visual field, so the
WCAG 2.3.1 area exemption is unavailable by construction — leaving only the
≤3 flashes/second cap. Keying a full-frame flash to eighth notes at 120 BPM is
4 Hz, already failing. There is therefore **no full-frame luminance flash
anywhere in this**.

The immediate channel is where that constraint bites, since it is the part that
responds instantly. The key light — the only thing that moves the whole frame —
is held to a 7% relative-luminance swing under a stress test that fires an onset
every other frame, well inside the 10% threshold and something no real music
produces. The visible punch comes instead from things that are *local*: the haze
glow near the sun and the motes, where a large relative change is a small
absolute one. `test/response.test.js` measures it rather than trusting it.

Matte green under soft lighting is inherently low-contrast — the soft look and
the safe look turn out to be the same look.

---

## Verification

```bash
npm test
```

- `test/flight.test.js` — 12 checks that the camera motion is smooth, curves,
  banks into its turns, keeps the horizon level, survives a dropped frame, and
  produces the same path at 30, 60 and 144 fps — plus that the terrain
  parameters change over hundreds of world units rather than in a step, and
  that the strip advances by distance travelled, not by frame rate.

  Two of these are worth naming. **The bank leads the turn**: roll is
  cross-correlated against yaw rate over a range of time shifts and the best
  match must fall at a *positive* lead — currently 0.40 s. And comfort is
  asserted on **frequency**, not just amplitude: sickness from vertical
  oscillation peaks near 0.2 Hz, and holding station over 1.4 km hills at 95 m/s
  means moving 340 m vertically every fifteen seconds whether you like it or
  not. At 0.06 Hz that is a swell; the test fails if it creeps towards a bob.

- `test/response.test.js` — 9 checks that an onset reaches the picture on the
  same frame, that the release is monotonic and complete, that the full-frame
  luminance stays under the flash threshold, that the sky clock only ever runs
  forward, and that the shot director never repeats a regime, never jumps
  between them, and still changes shot on music that offers no cue at all.
- `test/dsp.test.js` — 20 checks on the signal-processing primitives. The bits
  where a sign error is invisible on screen: flux rectification, flatness on
  noise vs tone, chroma octave folding, frame-rate-independent smoothing,
  onset peak-picking and its minimum inter-onset interval, tempo recovery
  including octave-error correction.
- `test/analysis.test.js` — the end-to-end claim, against
  `public/fixture.wav` (regenerate with `npm run fixture`), a synthetic track
  with a known structure: sparse 0–9 s, building 9–15 s, dense 15–27 s, sparse
  27–36 s. It runs the real `Analysis` and `Mapper` over it and asserts density
  rises and falls with the arrangement, weight moves up the octave ladder,
  relief drops as hill count rises, and the tempo estimate lands near 124 BPM.

  Measured: density **0.21 → 0.88 → 0.14**; the share of relief carried by the
  fine octaves **0.064 → 0.137** (more small hills); relief **0.69 → 0.43**
  (and so each hill shorter); variance **0.00 → 0.44**; BPM **125.0** vs 124.

- `parity.html` (open it on the dev server) — renders the GLSL height function
  into a float target, reads it back, and diffs it against the JavaScript port
  that keeps the camera off the ground. The raw noise agrees to **2.4e-6**; the
  composed height to **0.088 world units**, which is the RGBA16F quantisation of
  the score-strip texture and about a thousandth of the camera's clearance. That
  tolerance is *derived* from half-float's 11-bit mantissa and `HEIGHT_SCALE`
  rather than picked, so rescaling the world doesn't quietly require nudging it.

Not verified automatically: live Web Audio capture. It needs a foreground tab
(a hidden tab won't start an `AudioContext`) and a real click on Chrome's share
picker.

---

## Layout

```
src/
  main.js              loop, wiring, adaptive resolution
  scene.js             renderer, camera, sky dome
  atmosphere.js        sky model + aerial perspective, shared by sky and ground
  post.js              bloom -> tone map -> vignette + dither
  flight.js            camera motion
  shots.js             shot regimes, so it doesn't go stale
  response.js          the immediate audio channel (light, haze, palette)
  motes.js             airborne motes: near-field parallax and on-beat response
  mapping.js           musical features -> terrain parameters
  ui.js  ui.css        DOM, transport, meters
  audio/
    source.js          getDisplayMedia / device / file / mic plumbing
    dsp.js             pure signal-processing primitives
    analysis.js        per-frame feature extraction
  terrain/
    noise.glsl.js      simplex noise (Gustavson/McEwan, MIT)
    noise.js           exact JS port of the above
    shape.js           the height field, GLSL + CPU mirror
    strip.js           the score strip ring buffer
    terrain.js         clipmap geometry, lighting rig, cloud + sun shadow
research/              the background reading this was built from
```

## Credits

2-D simplex noise by Ian McEwan and Stefan Gustavson
([webgl-noise](https://github.com/stegu/webgl-noise), MIT).

## License

[MIT](LICENSE). `public/fixture.wav` is a synthetic test track generated by `test/make-fixture.mjs`.
