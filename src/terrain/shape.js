import { snoise2 } from './noise.js';

/**
 * The height field.
 *
 * ONE function, two implementations that must agree: the GLSL below (which
 * runs per-vertex on the GPU and is what you see) and `heightAt()` (which
 * runs on the CPU and is what keeps the camera off the ground).
 *
 * Design rules, in order of importance:
 *
 *  1. Frequencies are CONSTANTS. They are never animated, never scaled by
 *     anything musical. Only per-octave amplitudes vary, and those come from
 *     the frozen score strip. Amplitude-only change is purely vertical, so
 *     hills grow and shrink in place and the landscape never slides.
 *  2. Coarse octaves are the "few tall hills", fine octaves the "many short
 *     ones". Because fBm amplitude falls as gain^i, moving the weight up the
 *     octave ladder automatically gives you more hills that are shorter —
 *     the brief's first two bullets fall out of the maths.
 *  3. Each octave is fed by its own frequency band of the music, so a bass
 *     line sculpts the broad landforms while hi-hats stipple the surface.
 *  4. A separate low-frequency noise field modulates the fine octaves, with
 *     its strength coming from the strip. That is what makes a busy passage
 *     produce hills of *inconsistent* height rather than a uniform rash.
 */

// ---------------------------------------------------------------- constants

export const OCTAVES = 4;

/** Spatial frequency of each octave: feature size is 1/f world units. */
export const FREQ = [1 / 1400, 1 / 620, 1 / 290, 1 / 135];
/** Feature sizes: 1400, 620, 290, 135 world units. Four octaves, not five:
 *  a fifth only ever added surface fuzz, and fuzz is the enemy of "rolling".
 *
 *  These are ~4x the sizes this started with, and that change is what turned
 *  a green mound into a landscape. The clipmap can see 3 km; hills 300 units
 *  across at that range are noise, not landform. Sized against the flight
 *  speed instead, the coarse octave is a hill every ~15 seconds and the fine
 *  one is a fold in the ground every second and a half — which is what
 *  "rolling" means when you are moving. */

/** Amplitude ladder, gain ~0.5. Steeper than the fBm default on purpose:
 *  the fine octaves are surface inflection, not hills of their own. Flatten
 *  this and the landscape reads as gravel however you weight it. */
export const AMP = [1.0, 0.50, 0.23, 0.10];

/** Per-octave noise offsets so the octaves don't share features. */
const OFF = [
  [0, 0],
  [19.3, 7.1],
  [-8.2, 41.9],
  [63.7, -22.4],
];

/** Frequency of the field that makes hill heights inconsistent. */
export const VAR_FREQ = 1 / 3800; // broad regions, several hills across
const VAR_OFF = [91.7, -14.2];

/**
 * A fifth octave, present only near the camera.
 *
 * The four landform octaves bottom out at 135 world units, so anything closer
 * than a couple of hundred metres has literally no shape in it — the whole
 * foreground is one smooth gradient, which is why it reads as a painted
 * backdrop rather than as ground you are flying over.
 *
 * It cannot simply be a fifth entry in the ladder. At 90 units it is finer
 * than the coarse clipmap levels can sample (40-unit cells out at 3 km), so
 * left on everywhere it would alias into crawling static across the far
 * ridges. Its amplitude therefore fades to zero between DETAIL_NEAR and
 * DETAIL_FAR, well inside the range where cells are still small enough to
 * resolve it. Detail you cannot sample is worse than no detail.
 *
 * The amplitude is deliberately tiny — 1.9 world units over a 90-unit
 * wavelength, a maximum slope of about 7 degrees. The first pass at this used
 * 8 units over 55 and turned the foreground into gravel, which is the exact
 * opposite of the soft rolling ground this is supposed to be. This octave's
 * job is not to add shape; it is to give the light something to break on.
 */
export const DETAIL_FREQ = 1 / 90;
export const DETAIL_AMP = 0.011;
const DETAIL_OFF = [-37.4, 18.6];
/** Full strength nearer than the first, gone by the second. */
export const DETAIL_NEAR = 320.0;
export const DETAIL_FAR = 1400.0;

/** World units of relief for a fully-weighted coarse octave. */
export const HEIGHT_SCALE = 170.0;

// ------------------------------------------------------------------- GLSL

/**
 * Format a JS number as a GLSL float literal. `${1.0}` stringifies to "1",
 * which GLSL reads as an int and then refuses to multiply by a float.
 */
const f = (n) => (Number.isInteger(n) ? n.toFixed(1) : String(n));

/**
 * Emitted into the vertex shader. Requires `snoise2` (see noise.glsl.js) and
 * the uniforms uStripA / uStripB / uHead / uStripSize / uStripDz.
 */
export const GLSL_SHAPE = /* glsl */ `
uniform sampler2D uStripA;
uniform sampler2D uStripB;
uniform float uHead;
uniform float uStripSize;
uniform float uStripDz;
uniform float uHeightScale;

const vec4 HILLS_F   = vec4(${f(FREQ[0])}, ${f(FREQ[1])}, ${f(FREQ[2])}, ${f(FREQ[3])});
const float HILLS_VF = ${f(VAR_FREQ)};

// Map a strip index to a texture coordinate, mirroring ScoreStrip.sample():
// clamp to the write head so terrain beyond it continues the present, then
// wrap into the ring.
float hillsStripCoord(float idx) {
  float oldest = uHead - uStripSize + 2.0;
  float u = clamp(idx, oldest, uHead);
  return (mod(u, uStripSize) + 0.5) / uStripSize;
}

// Read the two parameter rows for a world Z. Split out from hillsHeight so a
// caller taking finite differences can sample the strip ONCE and reuse it.
//
// That is not just an optimisation. The strip lives in a half-float texture,
// so its values carry ~11 bits. Let each of the five samples in a central
// difference do its own lookup and the quantisation lands in a difference of
// nearly-equal numbers, where it is amplified by 1/eps^2 — which painted the
// hillsides with contour lines of pure numerical noise. Sampling once makes
// the difference depend only on the noise field, in full float precision.
// It is also more correct: a slow parameter drift along Z is not a slope.
void hillsRow(float z, out vec4 A, out vec4 B) {
  float c = hillsStripCoord(-z / uStripDz);
  A = texture2D(uStripA, vec2(c, 0.5));
  B = texture2D(uStripB, vec2(c, 0.5));
}

// p is world (x, z).
// A = the four octave weights. B = (variance, relief, tint, unused).
float hillsHeightRow(vec2 p, vec4 A, vec4 B, float detail) {
  // Broad regions of "tall here, flat there". Strength is musical density,
  // so a dense passage gets varied hills instead of an even rash of bumps.
  float varField = snoise2(p * HILLS_VF + vec2(${f(VAR_OFF[0])}, ${f(VAR_OFF[1])}));
  float vmod = max(1.0 + B.x * 1.25 * varField, 0.10);
  float vlow = mix(1.0, vmod, 0.30);

  float h = 0.0;
  h += A.x * ${f(AMP[0])} * vlow * snoise2(p * HILLS_F.x + vec2(${f(OFF[0][0])}, ${f(OFF[0][1])}));
  h += A.y * ${f(AMP[1])} * vlow * snoise2(p * HILLS_F.y + vec2(${f(OFF[1][0])}, ${f(OFF[1][1])}));
  h += A.z * ${f(AMP[2])} * vmod * snoise2(p * HILLS_F.z + vec2(${f(OFF[2][0])}, ${f(OFF[2][1])}));
  h += A.w * ${f(AMP[3])} * vmod * snoise2(p * HILLS_F.w + vec2(${f(OFF[3][0])}, ${f(OFF[3][1])}));
  h += ${f(DETAIL_AMP)} * detail * snoise2(p * ${f(DETAIL_FREQ)} + vec2(${f(DETAIL_OFF[0])}, ${f(DETAIL_OFF[1])}));

  return h * B.y * uHeightScale;
}

float hillsHeight(vec2 p) {
  vec4 A, B;
  hillsRow(p.y, A, B);
  return hillsHeightRow(p, A, B, 1.0);
}

float hillsDetailFade(float dist) {
  return 1.0 - smoothstep(${f(DETAIL_NEAR)}, ${f(DETAIL_FAR)}, dist);
}

// The two coarse octaves only. Used for shadow raymarching, where what
// matters is which landform blocks the sun — the fine octaves are surface
// inflection and cannot cast a shadow anyone would notice, but they would
// cost as much as the landforms to sample.
float hillsHeightCoarse(vec2 p, vec4 A, vec4 B) {
  float h = A.x * ${f(AMP[0])} * snoise2(p * HILLS_F.x + vec2(${f(OFF[0][0])}, ${f(OFF[0][1])}));
  h += A.y * ${f(AMP[1])} * snoise2(p * HILLS_F.y + vec2(${f(OFF[1][0])}, ${f(OFF[1][1])}));
  return h * B.y * uHeightScale;
}
`;

// --------------------------------------------------------------------- CPU

const _row = new Float32Array(8);

/**
 * CPU mirror of `hillsHeight`. Used for camera altitude only, so it is called
 * a handful of times a frame, not 60k.
 *
 * @param {ScoreStrip} strip
 * @param {number} x world X
 * @param {number} z world Z
 */
export function heightAt(strip, x, z, detail = 1) {
  strip.sample(strip.indexAt(z), _row);
  const varField = snoise2(x * VAR_FREQ + VAR_OFF[0], z * VAR_FREQ + VAR_OFF[1]);
  const vmod = Math.max(1 + _row[4] * 1.25 * varField, 0.1);
  const vlow = 1 + (vmod - 1) * 0.3;

  let h = 0;
  for (let i = 0; i < OCTAVES; i++) {
    const fr = FREQ[i];
    const m = i < 2 ? vlow : vmod;
    h += _row[i] * AMP[i] * m * snoise2(x * fr + OFF[i][0], z * fr + OFF[i][1]);
  }
  h += DETAIL_AMP * detail
     * snoise2(x * DETAIL_FREQ + DETAIL_OFF[0], z * DETAIL_FREQ + DETAIL_OFF[1]);
  return h * _row[5] * HEIGHT_SCALE;
}

/**
 * A SMOOTH stand-in for "the highest ground near (x, z)".
 *
 * The obvious version takes `Math.max` over a ring of samples. Don't: as the
 * ring slides forward, which sample happens to be the peak switches abruptly,
 * so the value has a kink at every switch. Feed that to the camera and it
 * jerks upward on every crest — a discontinuity in the target is a
 * discontinuity in the motion, and no amount of smoothing downstream removes
 * it cleanly.
 *
 * This is a soft maximum instead: a temperature-weighted average, where
 * `temp` sets how sharply it leans towards the tallest sample. It agrees with
 * the true max to within a few units, and it is continuous in x and z, which
 * is the property that actually matters.
 */
export function softMaxHeightNear(strip, x, z, radius = 18, samples = 6, temp = 7) {
  let wsum = 0;
  let hsum = 0;
  let peak = -Infinity;
  const hs = _ring;
  hs[0] = heightAt(strip, x, z);
  for (let i = 0; i < samples; i++) {
    const a = (i / samples) * Math.PI * 2;
    hs[i + 1] = heightAt(strip, x + Math.cos(a) * radius, z + Math.sin(a) * radius);
  }
  const n = samples + 1;
  for (let i = 0; i < n; i++) if (hs[i] > peak) peak = hs[i];
  for (let i = 0; i < n; i++) {
    // Subtract the peak before exponentiating, or a tall hill overflows.
    const w = Math.exp((hs[i] - peak) / temp);
    wsum += w;
    hsum += w * hs[i];
  }
  return hsum / wsum;
}

const _ring = new Float64Array(16);
