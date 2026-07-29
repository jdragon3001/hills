import { clamp, lerp, smoothstep, smoothCoef } from './audio/dsp.js';
import { AMP, OCTAVES } from './terrain/shape.js';

/**
 * The brief, turned into numbers.
 *
 *   "more hills when there's more going on"        -> weight moves UP the octave ladder
 *   "fewer hills are taller"                       -> relief falls as density rises,
 *                                                     and fine octaves are inherently shorter
 *   "many hills should have inconsistent heights"  -> variance field strength rises with density
 *   "correlated with different parts of the music" -> octave k is fed by frequency band k
 *
 * Nothing here touches spatial frequency. The octave frequencies are fixed
 * constants; only their amplitudes move. That is the whole reason the
 * landscape never swims.
 */

/** RMS relief of one fully-weighted coarse octave — the normalisation target. */
const REF_RELIEF = AMP[0];

/** Where the weight sits on the octave ladder at maximum density. */
const MAX_CENTRE = 1.45;

/**
 * A floor under the two coarsest octaves, applied before normalisation.
 *
 * Without it, a dense passage moves *all* the weight to the fine octaves and
 * the landscape collapses into an even rash of bumps with no landform under
 * it. Keeping a broad shape beneath the detail is the difference between
 * "hilly country" and "gravel".
 */
const FLOOR = [0.60, 0.34, 0.11, 0.025];

export const IDLE_ROW = {
  w: [1.0, 0.52, 0.20, 0.05],
  variance: 0.10,
  relief: 0.80,
  tint: 0.4,
};

export class Mapper {
  constructor() {
    this.row = { w: new Float32Array(OCTAVES), variance: 0, relief: 0, tint: 0 };
    this.levelSlow = 0.5;
    this.reliefSmooth = 0.8;
  }

  /**
   * @param {Analysis} a
   * @param {number} dt
   * @returns {{w: Float32Array, variance: number, relief: number, tint: number}}
   */
  update(a, dt) {
    const row = this.row;
    const d = a.density;

    // A soft window sliding up the octave ladder. Its width grows with
    // density too, so a busy passage genuinely uses several scales at once
    // instead of just swapping one for another.
    const centre = d * MAX_CENTRE;
    const sigma = 1.05 + 0.4 * d;
    const twoSigmaSq = 2 * sigma * sigma;

    let l2 = 0;
    for (let k = 0; k < OCTAVES; k++) {
      const dk = k - centre;
      let w = Math.exp(-(dk * dk) / twoSigmaSq);
      // Octave k listens to band k. The 0.42 floor keeps a shape there even
      // when a band goes quiet — terrain should breathe, not blink.
      w *= 0.42 + 0.92 * a.bands[k];
      row.w[k] = w + FLOOR[k];
    }

    // Onsets stipple the two finest octaves. A snare doesn't move a mountain;
    // it roughens the ground you're about to fly over.
    row.w[2] += 0.10 * a.onset;
    row.w[3] += 0.18 * a.onset;

    for (let k = 0; k < OCTAVES; k++) {
      const c = row.w[k] * AMP[k];
      l2 += c * c;
    }
    // Normalise so the field's RMS relief is constant, then put ALL of the
    // magnitude into `relief`. Without this, the octave window sliding up the
    // ladder would dim the terrain to nothing as a side effect.
    const norm = Math.sqrt(l2) > 1e-6 ? REF_RELIEF / Math.sqrt(l2) : 0;
    for (let k = 0; k < OCTAVES; k++) row.w[k] *= norm;

    // Slow loudness: 10s-ish, so a quiet verse still reads quieter than the
    // chorus but a quiet *track* isn't a flat plain.
    this.levelSlow = lerp(this.levelSlow, a.level, smoothCoef(dt, 1.0));

    // Fewer hills, taller. More hills, shorter. One line, both bullets.
    const reliefTarget =
      lerp(1.05, 0.66, d) * (0.34 + 0.66 * this.levelSlow) * (0.55 + 0.45 * a.level);
    this.reliefSmooth = lerp(this.reliefSmooth, reliefTarget, smoothCoef(dt, 0.45));
    row.relief = clamp(this.reliefSmooth, 0.05, 1.6);

    // Inconsistency. Only kicks in once the landscape is genuinely busy —
    // a sparse passage should read as a few clean, confident hills.
    row.variance = clamp(
      smoothstep(0.30, 0.90, d) * (0.42 + 0.58 * a.roughness) * 0.62,
      0,
      0.62
    );

    row.tint = clamp(0.35 * a.brightness + 0.45 * a.tonality + 0.2 * a.novelty, 0, 1);

    return row;
  }

  /** Ease everything back to the calm default when nothing is playing. */
  idle(dt) {
    const row = this.row;
    const k = smoothCoef(dt, 1.8);
    for (let i = 0; i < OCTAVES; i++) row.w[i] = lerp(row.w[i], IDLE_ROW.w[i], k);
    row.variance = lerp(row.variance, IDLE_ROW.variance, k);
    row.relief = lerp(row.relief, IDLE_ROW.relief, k);
    row.tint = lerp(row.tint, IDLE_ROW.tint, k);
    this.reliefSmooth = row.relief;
    return row;
  }
}
