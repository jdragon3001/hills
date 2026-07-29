import { Color } from 'three';
import { clamp, lerp, smoothCoef } from './audio/dsp.js';

/**
 * The immediate channel: everything the music does to the picture THIS FRAME.
 *
 * The terrain is the slow instrument. It is written into the score strip
 * several seconds ahead of the camera, which is what lets the landscape be a
 * place rather than an effect — but it also means the ground you fly over is
 * always a memory. Audio-visual desync is detectable at roughly 45 ms; the
 * terrain is off by a hundred times that and no tuning can fix it, because
 * the lag is structural.
 *
 * So light, air and motes are wired directly to the analyser instead. Between
 * them they carry the rhythm; the terrain carries the arrangement.
 *
 * Three rules this obeys:
 *
 *  - INSTANT ATTACK, TUNED RELEASE. At 60 fps a frame is 16.7 ms, longer than
 *    any attack worth modelling. All the character is in how it falls away.
 *
 *  - THE FULL-FRAME BRIGHTNESS BARELY MOVES. Whole-screen flashing is both
 *    an accessibility hazard and the loudest tell of an amateur visualizer.
 *    Exposure and key light stay inside ~8% relative luminance; the visible
 *    punch comes from things that are LOCAL — the haze glow near the sun, the
 *    motes — where a large relative change is a small absolute one.
 *
 *  - NOTHING SHARES A CLOCK. Drift rates are mutually irrational, so no two
 *    modulations ever line up into a visible beat.
 */

/** Onset release, seconds. Short enough to articulate, long enough to see. */
const HIT_RELEASE = 0.16;
const BASS_RELEASE = 0.26;

export class Response {
  constructor(atmos, terrainUniforms) {
    this.atmos = atmos;
    this.tu = terrainUniforms;

    this.hit = 0;
    this.bass = 0;
    this.level = 0.35;
    this.glowSlow = 1;
    this.warmth = 0.5;

    // An integrating clock, not a multiplier on time. Speed that accumulates
    // with musical energy means the sky keeps whatever ground it has gained
    // when the music drops, instead of snapping back — motion that pulses is
    // the thing that reads as cheap.
    this.skyClock = 0;

    this.baseGlow = atmos.uSunGlow.value;
    this.baseKey = terrainUniforms.uKeyLight.value.clone();
    this.baseSunTint = atmos.uSunTint.value.clone();
    this._key = new Color();
    this._tint = new Color();
  }

  /**
   * @param {import('./audio/analysis.js').Analysis|null} a
   * @param {number} dt
   * @returns {{pulse: number, level: number}}
   */
  update(a, dt) {
    const live = a && !a.silent;
    const onset = live ? a.onset : 0;
    const bassIn = live ? a.bands[0] : 0;
    const levelIn = live ? a.level : 0.3;

    // max(input, decayed) — instant attack, exponential release.
    this.hit = Math.max(onset, this.hit * Math.exp(-dt / HIT_RELEASE));
    this.bass = Math.max(bassIn, this.bass * Math.exp(-dt / BASS_RELEASE));
    this.level = lerp(this.level, levelIn, smoothCoef(dt, 0.5));

    const hit = clamp(this.hit, 0, 1);

    // Haze glow: the big, safe gesture. It is a local brightening around the
    // sun rather than a full-frame lift, so it can move a long way without
    // approaching a flash threshold — and because the terrain fogs towards
    // the same sky, a beat lights up the air between every ridge at once.
    const glowTarget = 1 + 0.55 * hit + 0.22 * this.bass;
    this.glowSlow = lerp(this.glowSlow, glowTarget, smoothCoef(dt, 0.05));
    this.atmos.uSunGlow.value = this.baseGlow * this.glowSlow;

    // Key light. Deliberately tiny — a few per cent — because this one IS
    // full-frame.
    const keyGain = 1 + 0.07 * hit;
    this._key.copy(this.baseKey).multiplyScalar(keyGain);
    this.tu.uKeyLight.value.copy(this._key);

    // Palette. Brighter, more tonal music runs warmer and more saturated;
    // darker, noisier music runs cooler. Slow, and shallow: a visualizer that
    // changes hue on every hi-hat is exhausting to watch.
    const warmTarget = live ? clamp(0.35 * a.brightness + 0.45 * a.tonality + 0.2 * this.level, 0, 1) : 0.5;
    this.warmth = lerp(this.warmth, warmTarget, smoothCoef(dt, 3.5));
    const w = (this.warmth - 0.5) * 0.16;
    this._tint.setRGB(
      this.baseSunTint.r * (1 + w * 0.5),
      this.baseSunTint.g * (1 + w * 0.1),
      this.baseSunTint.b * (1 - w)
    );
    this.atmos.uSunTint.value.copy(this._tint);

    // Sky clock: drift accumulates with energy.
    this.skyClock += dt * (0.35 + 1.3 * this.level);
    this.atmos.uSkyCloudDrift.value.set(this.skyClock * 0.0031, this.skyClock * -0.0013);

    return { pulse: hit, level: this.level };
  }
}
