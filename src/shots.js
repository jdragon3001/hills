import { clamp, lerp } from './audio/dsp.js';

/**
 * Shot regimes — the fix for "it's beautiful for thirty seconds".
 *
 * The flight model can be made as smooth and as organic as you like and the
 * scene will still go dead after half a minute, because the camera's
 * STATISTICS never change: the same speed, the same ride height, the same
 * distribution of turns, forever. A viewer builds a predictive model of a
 * stationary process in ten or twenty seconds, and after that the shot
 * carries no new information. More noise of the same kind is the same
 * process; it does not help.
 *
 * What helps is non-stationarity — piecewise regimes with real contrast
 * between them. Low and fast immediately after high and slow is worth more
 * than either could ever be on its own, which is why the scheduler refuses to
 * repeat a shot and prefers one far from the current settings.
 *
 * Two rules borrowed from the visualizers that hold up over an hour:
 *
 *  - DURATIONS ARE DRAWN, NOT FIXED. MilkDrop and projectM both randomise
 *    preset duration rather than using a constant, because a fixed timer is
 *    itself a pattern and gets learned within a minute.
 *
 *  - CHANGES LAND ON SECTIONS, NOT BEATS. Switching on transients reads as a
 *    cheap music video; switching when the music's character changes reads as
 *    composed. So a change waits for a novelty peak, within a window.
 */

/**
 * Note which way the speed multipliers point. The fast-feeling shot is the
 * SLOW one.
 *
 * Perceived self-motion is optical flow, which is velocity divided by eye
 * height, so dropping the camera to two thirds of its cruising height already
 * makes it feel half again as fast. Adding actual speed on top of that buys
 * very little sensation and a great deal of vertical acceleration, because a
 * camera holding station close over hills has to climb and dive with every
 * one of them. Trading real speed for low altitude gets a shot that feels
 * quicker and rides better. "Soar" is the same trade run backwards: high and
 * genuinely faster, which reads as slow and vast.
 */
const SHOTS = [
  //  name      clearance  speed   yaw    fov
  { name: 'cruise', clear: 1.0, speed: 1.0, yaw: 1.0, fov: 42 },
  { name: 'skim', clear: 0.70, speed: 0.80, yaw: 0.55, fov: 50 },
  { name: 'soar', clear: 1.60, speed: 1.14, yaw: 0.5, fov: 37 },
  { name: 'carve', clear: 1.06, speed: 0.95, yaw: 2.0, fov: 44 },
];

/** Seconds. A change may happen anywhere in this window. */
const MIN_HOLD = 16;
const MAX_HOLD = 30;
/**
 * Seconds to cross-fade between regimes.
 *
 * Long, and it has to be. "Soar" rides more than twice as high as "skim", so
 * a short blend asks the camera to climb a hundred metres in a few seconds —
 * which turns out to be the largest vertical acceleration in the whole
 * system, larger than anything the terrain itself demands. The transition
 * between shots was quietly worse than any shot.
 */
const BLEND = 11.0;

export class ShotDirector {
  /** @param {() => number} rng injected so tests are reproducible */
  constructor(rng = Math.random) {
    this.rng = rng;
    this.from = SHOTS[0];
    this.to = SHOTS[0];
    this.blend = 1;
    this.held = 0;
    this.hold = MIN_HOLD + rng() * (MAX_HOLD - MIN_HOLD);
    this.clear = 1;
    this.speed = 1;
    this.yaw = 1;
    this.fov = SHOTS[0].fov;
    this.name = SHOTS[0].name;
  }

  /**
   * @param {number} dt
   * @param {number} novelty 0..1, how much the music's character just changed
   */
  update(dt, novelty = 0) {
    this.held += dt;

    // Past the minimum, a novelty peak triggers the change; past the maximum,
    // it happens anyway. So cuts land on the music when the music offers one
    // and the scene still never stalls when it doesn't.
    const ready = this.held > this.hold && this.blend >= 1;
    const forced = this.held > this.hold + MAX_HOLD * 0.5;
    if (ready && (novelty > 0.28 || forced)) this._pick();

    if (this.blend < 1) {
      this.blend = Math.min(1, this.blend + dt / BLEND);
      // smoothstep, so the regime eases in and out with zero slope at both
      // ends and the transition itself is never a visible event.
      const t = this.blend * this.blend * (3 - 2 * this.blend);
      this.clear = lerp(this.from.clear, this.to.clear, t);
      this.speed = lerp(this.from.speed, this.to.speed, t);
      this.yaw = lerp(this.from.yaw, this.to.yaw, t);
      this.fov = lerp(this.from.fov, this.to.fov, t);
    }
    return this;
  }

  _pick() {
    // Prefer the regime furthest from where we are: contrast is the product,
    // not variety for its own sake. Never the same one twice.
    let best = null;
    let bestScore = -1;
    for (const s of SHOTS) {
      if (s === this.to) continue;
      const d =
        Math.abs(s.clear - this.to.clear) +
        Math.abs(s.yaw - this.to.yaw) +
        Math.abs(s.speed - this.to.speed) * 3;
      // A little randomness so the sequence isn't a fixed cycle.
      const score = d * (0.65 + 0.7 * this.rng());
      if (score > bestScore) {
        bestScore = score;
        best = s;
      }
    }
    this.from = { clear: this.clear, speed: this.speed, yaw: this.yaw, fov: this.fov };
    this.to = best;
    this.name = best.name;
    this.blend = 0;
    this.held = 0;
    this.hold = MIN_HOLD + this.rng() * (MAX_HOLD - MIN_HOLD);
  }
}

/** Slew a field-of-view towards a target no faster than `degPerSec`. */
export function slewFov(current, target, dt, degPerSec = 1.6) {
  const step = degPerSec * dt;
  return clamp(target, current - step, current + step);
}
