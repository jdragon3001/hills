import { Vector3 } from 'three';
import { lerp, clamp, smoothCoef } from './audio/dsp.js';
import { heightAt, softMaxHeightNear, HEIGHT_SCALE } from './terrain/shape.js';
import { snoise2 } from './terrain/noise.js';
import { ShotDirector, slewFov } from './shots.js';

/**
 * The camera flight — a bird, not a drone.
 *
 * Four things make it read as flight rather than as a dolly on rails.
 *
 *  1. It flies a HEADING, not a sideways wobble. Yaw rate is a slow noise
 *     field integrated into a heading, and position follows that heading, so
 *     the path curves and the curve has continuous curvature.
 *
 *  2. THE BANK LEADS THE TURN. This is the single biggest thing, and it was
 *     the single biggest thing wrong before. A real pilot rolls in *before*
 *     the nose comes round, and a bird redirects its lift vector first: roll
 *     preceding heading is what makes a turn read as intended rather than as
 *     a reaction to being pushed. Because the yaw noise is a pure function of
 *     time, the future is free — evaluate the same field at t + LEAD and bank
 *     on that. Previously the roll arrived a second and a half LATE, which is
 *     the opposite, and no amount of tuning a lag can turn it into a lead.
 *
 *  3. THE BANK IS THE TURN, by the coordinated-turn relation tan(phi) = v*w/g.
 *     A gain-and-clamp saturates before the turn does, so bank and turn come
 *     apart exactly when the turn is most visible — which is what makes tilt
 *     look like decoration. atan saturates on its own and needs no clamp, and
 *     it scales with speed for free.
 *
 *  4. THE ALTITUDE RESPONSE IS ASYMMETRIC: climb briskly, sink lazily. Rising
 *     early over a ridge and then hanging there while the ground drops away
 *     is what turns a crest into a reveal. A symmetric spring follows the
 *     ground down as eagerly as it follows it up, so the valley never opens —
 *     it just passes underneath.
 *
 * Every quantity runs through a critically damped spring rather than an
 * exponential lerp. A spring carries velocity across frames, so it has no
 * corner when the target changes; a lerp restarts its approach every frame
 * and hands any kink in the target straight through to the picture.
 */

export const BASE_SPEED = 95; // world units per second
/** Ride height = a floor plus a share of the terrain's current relief. */
/**
 * Ride height = a floor plus a share of the terrain's relief.
 *
 * K is small, and that is the point. Set it near 1 and the camera rises in
 * exact proportion to the hills, so a towering passage and a gentle one
 * subtend the SAME angle and look identical — which silently cancels the
 * whole "fewer hills, taller" idea before it reaches the screen. Keeping most
 * of the ride height fixed is what lets big terrain actually loom.
 *
 * The BASE is large because the camera is pitched below the horizon. How far
 * it can see is then height / tan(PITCH - halfFov), i.e. proportional to
 * altitude — so flying low does not merely get you closer to the ground, it
 * shrinks the visible patch until a single 1.4 km hill no longer fits in
 * frame and the surface reads as a featureless gradient. Altitude is what
 * puts several hills on screen at once, which is what makes it read as a
 * texture rather than as a wall.
 */
export const CLEARANCE_BASE = 205;
export const CLEARANCE_K = 0.34;
/** Seconds over which ride height follows relief. Long, for the same reason. */
const CLEARANCE_TAU = 9.0;
export const LOOK_AHEAD = 620;
/**
 * How far below horizontal the camera looks, in radians.
 *
 * Must exceed half the vertical field of view or the horizon creeps back into
 * frame — and with it the band of terrain that has not been written yet. At
 * 42 degrees of FOV that floor is 21 degrees, so this leaves 9 degrees of
 * margin, which headDistance() below turns into a distance.
 */
const PITCH = 0.46; // ~26 degrees

/** Radians per second of yaw at full deflection. */
const YAW_RATE = 0.055;
/** Never let the heading wander so far that we stop making progress down -Z. */
export const MAX_HEADING = 0.60; // ~34 degrees, still 83% forward progress
/**
 * How far ahead the bank looks, in seconds.
 *
 * Most of it is eaten downstream. The roll spring's group delay is 2/omega,
 * about 0.64 s at 0.5 Hz, and the heading's own restoring term is common to
 * both the present and the future sample, which pulls them together further.
 * Measured end to end (see test/flight.test.js) 1.35 s here comes out as
 * ~0.35 s of visible lead, which is where film animation puts anticipation.
 * This number is calibrated against that measurement, not derived — change
 * the roll spring and it has to be re-measured.
 */
export const BANK_LEAD = 1.35;
/**
 * "Cinematic gravity". Real g would give a physically exact bank; a smaller
 * number banks harder for the same turn, which reads better on a screen where
 * there is no inner ear to argue with it.
 */
export const G_VIS = 12;
/** Seconds of terrain to look ahead of the camera when choosing altitude. */
const GROUND_LEAD = 3.0;
const GROUND_SAMPLES = 4;
const _lead = new Float64Array(GROUND_SAMPLES + 1);
/**
 * Reference eye height for perceived-speed compensation. See update().
 */
const H_REF = 250;

/**
 * Implicit-Euler critically damped spring. Unconditionally stable, so a
 * dropped frame can't make it explode or overshoot.
 * `omega` is the angular frequency: 2*pi*Hz.
 */
function spring(x, v, target, omega, dt) {
  const f = 1 + 2 * dt * omega;
  const oo = omega * omega;
  const hoo = dt * oo;
  const hhoo = dt * hoo;
  const detInv = 1 / (f + hhoo);
  return [(f * x + dt * v + hhoo * target) * detInv, (v + hoo * (target - x)) * detInv];
}

/**
 * The yaw-rate field, as a pure function of time so it can be evaluated in
 * the future. Two octaves, so the turns aren't all the same size, and a
 * noise slice rather than a sine so the pattern never repeats.
 */
function yawNoise(t) {
  return snoise2(t * 0.035, 11.3) * 0.72 + snoise2(t * 0.093, -4.1) * 0.28;
}

export class Flight {
  constructor(strip, rng) {
    this.strip = strip;
    this.shots = new ShotDirector(rng);
    this.fov = 42;
    this.x = 0;
    this.z = 0;
    this.y = 260;
    this.vy = 0;
    this.speed = BASE_SPEED;
    this.reliefSlow = 0.8;
    this.groundY = 0;
    this.heading = 0;
    this.yawRate = 0;
    this.roll = 0;
    this.vroll = 0;
    this.targetY = 0;
    this.vTargetY = 0;
    this.t = 0;
    this.target = new Vector3();
    // typeof guard so test/flight.test.js can drive this outside a browser.
    this.reduced =
      typeof window !== 'undefined'
        ? (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false)
        : false;
  }

  /** Distance down the track, which is what indexes the score strip. */
  get distance() {
    return -this.z;
  }

  update(dt, camera, level = 0.5, relief = 0.8, novelty = 0) {
    this.t += dt;
    const calm = this.reduced ? 0 : 1;
    const shot = this.shots.update(dt, novelty);

    // --- heading ----------------------------------------------------------
    // No low-pass on the yaw rate. The noise is already C1 smooth at periods
    // of 11 and 29 seconds; a filter on top of it contributes nothing but
    // phase lag, and phase lag here is exactly what we are trying to remove.
    const yawAt = (t) => {
      const n = yawNoise(t);
      // Ease back towards straight near the limit so the heading never slams
      // into the clamp. Cubed, and weak, so it only bites in the last fifth
      // of the range — a strong restoring term cancels most of the input at
      // mid-deflection and the camera can never commit to a turn.
      // Two restoring terms. The linear one is weak and always present, so
      // the heading drifts back to straight over a minute or so instead of
      // parking against one side of the corridor and spiralling. The cubic
      // one only bites in the last fifth of the range, where it stops the
      // clamp from ever being reached — hitting a clamp is a corner in the
      // yaw rate, and a corner in yaw is a corner in the bank.
      const k = this.heading / MAX_HEADING;
      return n * YAW_RATE * shot.yaw - (k * 0.18 + k ** 3 * 0.55) * YAW_RATE;
    };
    this.yawRate = yawAt(this.t) * calm;
    this.heading = clamp(this.heading + this.yawRate * dt, -MAX_HEADING, MAX_HEADING);

    const sinH = Math.sin(this.heading);
    const cosH = Math.cos(this.heading);

    // --- altitude ---------------------------------------------------------
    // Follow relief slowly. A clearance that tracks the current bar rises to
    // meet each swell as it arrives, which is precisely how to make sure you
    // never see one.
    this.reliefSlow = lerp(this.reliefSlow, relief, smoothCoef(dt, CLEARANCE_TAU));
    const clearance =
      (CLEARANCE_BASE + CLEARANCE_K * HEIGHT_SCALE * this.reliefSlow) * shot.clear;
    // Sample the whole segment ahead, not two points. A ridge between the
    // samples is a ridge you start climbing far too late — and the tolerance
    // grows with distance so a hill three seconds out nudges the altitude
    // rather than dictating it.
    // A wide ring, not a tight one. The camera must clear the RIDGE, not trace
    // the hillside: sampling over a radius comparable to a fraction of a hill
    // gives a target that changes as slowly as the landform does, instead of
    // one that follows every flank up and down at flight speed.
    for (let i = 0; i <= GROUND_SAMPLES; i++) {
      const s = (i / GROUND_SAMPLES) * GROUND_LEAD * this.speed;
      const g = softMaxHeightNear(this.strip, this.x + sinH * s, this.z - cosH * s, 340, 8, 60);
      // Discount distance: a ridge three seconds out should nudge the
      // altitude, not dictate it.
      _lead[i] = g - i * 26;
    }
    // Combine with a SOFT max, for the same reason each ring uses one. A hard
    // Math.max over the five look-ahead samples has a corner every time which
    // sample is highest changes hands, and that corner is a step in the
    // altitude target — which is a spike in vertical acceleration, which is
    // the bump you feel. Fixing the ring maximum and then taking a hard
    // maximum of the results puts the discontinuity straight back.
    let peak = -Infinity;
    for (let i = 0; i <= GROUND_SAMPLES; i++) if (_lead[i] > peak) peak = _lead[i];
    let wsum = 0;
    let hsum = 0;
    for (let i = 0; i <= GROUND_SAMPLES; i++) {
      const w = Math.exp((_lead[i] - peak) / 30);
      wsum += w;
      hsum += w * _lead[i];
    }
    const ground = hsum / wsum;
    this.groundY = ground;

    const want = ground + clearance;
    if (this.targetY === 0) this.targetY = want;
    // Climb briskly, sink lazily — the asymmetry is the reveal.
    //
    // Both are SLOW, and that is the point. A camera that holds a constant
    // clearance has to trace every slope it passes over, and these slopes
    // reach forty degrees: at ninety metres a second that is forced vertical
    // acceleration nothing downstream can smooth away. Real aircraft do not
    // do this. They hold an altitude and let the ground rise and fall
    // underneath, which is both far calmer and a better reveal — the valley
    // opens beneath you instead of dragging you down into it. The large fixed
    // CLEARANCE_BASE is what buys the headroom to fly that way.
    const f = want > this.targetY ? 0.155 : 0.065;
    [this.targetY, this.vTargetY] = spring(
      this.targetY,
      this.vTargetY,
      want,
      2 * Math.PI * f,
      dt
    );
    [this.y, this.vy] = spring(this.y, this.vy, this.targetY, 2 * Math.PI * 0.11, dt);

    // --- speed ------------------------------------------------------------
    // Perceived speed is optical flow rate, which is velocity divided by eye
    // height — so flying higher looks slower at the same velocity. Clearance
    // rises with relief, i.e. exactly when the music is biggest, so without
    // this the camera feels SLOWEST during the loudest passages. The 0.6
    // exponent cancels most of that; 1.0 would cancel all of it but demands a
    // threefold speed swing, and changing speed that hard is what makes
    // people ill.
    const heightGain = Math.pow(Math.max(this.y - ground, 20) / H_REF, 0.6);
    const wantSpeed =
      BASE_SPEED * shot.speed * heightGain * (0.88 + 0.24 * level) * (this.reduced ? 0.35 : 1);
    this.speed = lerp(this.speed, wantSpeed, smoothCoef(dt, 2.8));

    this.x += sinH * this.speed * dt;
    this.z -= cosH * this.speed * dt;
    camera.position.set(this.x, this.y, this.z);

    // --- aim --------------------------------------------------------------
    //
    // Pitched DOWN, hard enough to put the horizon above the top of the frame.
    //
    // That is not a compositional preference, it is what makes the score strip
    // invisible. Terrain past the write head has no music written into it yet,
    // so it reads the head's current row — which means the entire far field
    // changes amplitude together every time the head advances. With the
    // horizon in shot you watch the landscape being decided a kilometre away.
    // Aim below the horizon and the farthest ground in frame sits closer than
    // the head does, so every hill you can see was committed before you could
    // see it.
    //
    // It also suits what this is now. A framed vista with sky is a photograph
    // of a place; a ground plane running out of frame in both directions is a
    // surface, which is the thing being asked for.
    const aim = LOOK_AHEAD;
    const tx = this.x + sinH * aim;
    const tz = this.z - cosH * aim;
    const drop = aim * Math.tan(PITCH);
    // Still blended towards our own altitude rather than nailed to the ground,
    // so the pitch does not follow every hill. Chasing terrain height at this
    // range is what makes a flythrough pitch like a rollercoaster.
    const far = heightAt(this.strip, tx, tz) + clearance * 0.5;
    this.target.set(tx, lerp(this.y - drop, far, 0.22), tz);
    camera.lookAt(this.target);

    // --- bank -------------------------------------------------------------
    // The lead is the whole point. See the class comment.
    const yawLead = yawAt(this.t + BANK_LEAD) * calm;
    const wantRoll = -Math.atan((this.speed * yawLead) / G_VIS);
    [this.roll, this.vroll] = spring(this.roll, this.vroll, wantRoll, 2 * Math.PI * 0.5, dt);

    // --- field of view ----------------------------------------------------
    // Slewed, never jumped. A fast FOV change reads as a zoom — an effect the
    // viewer notices as an effect — and is itself a sickness contributor. At
    // under two degrees a second it is invisible as a change and only shows
    // up as the shot having a different character than it did a minute ago.
    if (camera.isCamera) {
      const next = slewFov(this.fov, shot.fov, dt);
      if (Math.abs(next - this.fov) > 1e-4) {
        this.fov = next;
        camera.fov = next;
        camera.updateProjectionMatrix();
      }
    }

    // --- the alive layer --------------------------------------------------
    // Sub-degree noise, on ORIENTATION only and never on position. Position
    // noise contradicts the optical flow the path implies and reads as drift;
    // orientation noise is what a real operator's hands and a bird's head
    // actually do. Three uncorrelated rates per axis, none of them shared, so
    // nothing ever lines up into a visible beat.
    const bob = (f2, seed) => snoise2(this.t * f2, seed);
    camera.rotateX((bob(0.31, 71) * 0.0045 + bob(1.13, 17) * 0.0016) * calm);
    camera.rotateY((bob(0.27, 33) * 0.0050 + bob(1.31, 53) * 0.0018) * calm);
    // Applied after lookAt, so it rolls about the view axis — a real bank,
    // with the horizon tilting into the turn.
    camera.rotateZ(this.roll + bob(0.19, 91) * 0.0075 * calm);

    return this;
  }

  /**
   * Where the write head goes — derived from the camera's geometry, not from
   * a duration.
   *
   * Terrain past the head has no music written into it yet and reads the
   * head's current row, so all of it shifts together every time the head
   * advances. The fix is not to make that gentler; it is to keep it off
   * screen. The topmost row of pixels looks down at (PITCH - halfFov) below
   * horizontal, which meets the ground at height / tan(that angle) — so put
   * the head beyond it and every hill in frame was committed before it came
   * into view.
   *
   * Deriving it also means it survives the shot regimes automatically: "soar"
   * flies twice as high and therefore sees twice as far, and the head moves
   * out to match without anyone having to remember to retune it.
   */
  headDistance(camera) {
    const halfFov = camera && camera.isCamera
      ? (camera.fov * Math.PI) / 360
      : (42 * Math.PI) / 360;
    const grazing = Math.max(PITCH - halfFov, 0.06);
    const horizonReach = (this.y - this.groundY) / Math.tan(grazing);
    // The 1.45 is margin for bank: a rolled frame lifts one top corner, which
    // sees further than the centre of the top edge does.
    return this.distance + clamp(horizonReach * 1.45, 320, 3600);
  }
}
