/**
 * The camera has to feel like a bird, and "feels jerky" is not something you
 * can eyeball reliably from a screenshot — a single kink per hill is obvious
 * in motion and invisible in a still.
 *
 * So measure it. Jerk is the third derivative of position: it is exactly the
 * quantity that is zero for smooth motion and spikes at a corner. A hard
 * `Math.max` over ring samples produces a corner every time the peak sample
 * changes; a soft max plus a spring does not. These checks fail if that
 * regresses.
 */
import assert from 'node:assert/strict';
import { Vector3 } from 'three';
import { Flight, BASE_SPEED, MAX_HEADING, BANK_LEAD } from '../src/flight.js';
import { ScoreStrip } from '../src/terrain/strip.js';
import { softMaxHeightNear } from '../src/terrain/shape.js';
import { Mapper } from '../src/mapping.js';

let passed = 0;
const check = (name, fn) => {
  fn();
  passed++;
  console.log(`  ok  ${name}`);
};

/** Just enough of a THREE.Camera for Flight.update. */
function fakeCamera() {
  return {
    position: new Vector3(),
    _look: new Vector3(),
    _roll: 0,
    lookAt(v) {
      this._look.copy(v);
    },
    rotateX() {},
    rotateY() {},
    rotateZ(r) {
      this._roll = r;
    },
  };
}

/**
 * A seeded PRNG, so the shot director makes the same choices on every run.
 * Tests that depend on Math.random are tests that fail one morning for no
 * reason anybody can reproduce.
 */
function seeded(seed = 12345) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Fly for `secs` at `fps`, returning the per-frame trace. */
function fly(secs, fps = 60, density = 0.35) {
  const strip = new ScoreStrip();
  const flight = new Flight(strip, seeded());
  const mapper = new Mapper();
  const cam = fakeCamera();
  const dt = 1 / fps;
  const a = {
    density,
    bands: [0.7, 0.6, 0.5, 0.35, 0.2],
    roughness: 0.5,
    level: 0.7,
    brightness: 0.5,
    tonality: 0.4,
    novelty: 0,
    onset: 0,
  };
  const trace = [];
  for (let i = 0; i * dt < secs; i++) {
    const row = mapper.update(a, dt);
    flight.update(dt, cam, a.level, row.relief);
    strip.advanceTo(flight.headDistance() / strip.dz, row);
    trace.push({
      t: i * dt,
      x: flight.x,
      y: flight.y,
      z: flight.z,
      roll: flight.roll,
      heading: flight.heading,
      pitchY: cam._look.y - flight.y,
      ground: flight.targetY,
    });
  }
  return { trace, dt, flight, strip };
}

/** nth finite difference of a series, scaled to per-second units. */
function derivative(values, dt) {
  const d = new Float64Array(values.length - 1);
  for (let i = 0; i < d.length; i++) d[i] = (values[i + 1] - values[i]) / dt;
  return d;
}
const maxAbs = (a) => a.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
const rms = (a) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);

// Skip the first seconds: the camera starts high over flat ground and its
// initial descent is a legitimate transient, not jerk.
const { trace, dt } = fly(90);
const settled = trace.filter((r) => r.t > 2);
const ys = settled.map((r) => r.y);
const vy = derivative(ys, dt);
const ay = derivative(vy, dt);
const jy = derivative(ay, dt);

console.log(
  `vertical: |v|max ${maxAbs(vy).toFixed(2)} u/s   |a|max ${maxAbs(ay).toFixed(
    2
  )} u/s^2   |jerk|max ${maxAbs(jy).toFixed(1)} u/s^3   jerk rms ${rms(jy).toFixed(1)}`
);
console.log(
  `heading swing ${Math.min(...settled.map((r) => r.heading)).toFixed(3)} .. ${Math.max(
    ...settled.map((r) => r.heading)
  ).toFixed(3)} rad   roll +/-${maxAbs(settled.map((r) => r.roll)).toFixed(3)} rad\n`
);

check('vertical motion is gentle', () => {
  // Expressed against the flight speed rather than in world units, so this
  // keeps its meaning if the world is rescaled again. vy / speed is the
  // tangent of the climb angle; 0.30 is about 17 degrees, steep for a glide
  // and far short of an elevator.
  // Peak and typical, because they say different things. The peak is bounded
  // from below by the terrain: these hills reach ~40 degrees of slope, so a
  // camera holding a fixed clearance over them physically cannot climb more
  // gently than the ground does. What is controllable is how often it is
  // doing that, which is what the rms measures.
  const climbAngle = maxAbs(vy) / BASE_SPEED;
  const typical = rms(vy) / BASE_SPEED;
  console.log(
    `    climb: peak ${(Math.atan(climbAngle) * 57.3).toFixed(1)} deg, ` +
      `typical ${(Math.atan(typical) * 57.3).toFixed(1)} deg`
  );
  assert.ok(climbAngle < 0.38, `peak climb ${(Math.atan(climbAngle) * 57.3).toFixed(1)} deg`);
  assert.ok(typical < 0.14, `typical climb ${(Math.atan(typical) * 57.3).toFixed(1)} deg`);
  // Vertical acceleration in g, reading a world unit as a metre — which the
  // scale supports: the hills are 1.4 km across and the camera does 95 m/s.
  // A brief 1.5 g over a ridge crest is what an aircraft actually pulls; what
  // must stay small is the SUSTAINED figure, since that is the one an inner
  // ear integrates.
  console.log(
    `    vertical accel: peak ${(maxAbs(ay) / 9.81).toFixed(2)} g, ` +
      `rms ${(rms(ay) / 9.81).toFixed(3)} g`
  );
  assert.ok(maxAbs(ay) / 9.81 < 1.7, `peak vertical accel ${(maxAbs(ay) / 9.81).toFixed(2)} g`);
  assert.ok(rms(ay) / 9.81 < 0.45, `sustained vertical accel ${(rms(ay) / 9.81).toFixed(3)} g`);

  // The number above is only meaningful alongside the FREQUENCY, and this is
  // the assertion that actually protects comfort. Motion sickness from
  // vertical oscillation peaks around 0.2 Hz and falls away steeply below it;
  // ISO 2631's weighting curve is built on exactly that. Holding a hundred
  // metres over hills 1.4 km apart at 95 m/s means moving 340 m vertically
  // every fifteen seconds — there is no camera that clears the ridges and
  // doesn't — but at 0.07 Hz that is a swell, not a bob. Let the motion creep
  // up towards 0.2 Hz and the same acceleration becomes nausea.
  let crossings = 0;
  for (let i = 1; i < vy.length; i++) if (vy[i - 1] < 0 !== vy[i] < 0) crossings++;
  const hz = crossings / 2 / (vy.length * dt);
  console.log(`    vertical oscillation ${hz.toFixed(3)} Hz`);
  assert.ok(hz < 0.16, `vertical motion at ${hz.toFixed(3)} Hz is into the sickness band`);
});

check('the ground estimate itself is smooth along the flight path', () => {
  // This is the real test, and the one the springs can hide. Sample the
  // altitude target directly along a straight line and look at its curvature.
  // A hard `Math.max` over ring samples has a corner every time the peak
  // sample changes hands; those show up as isolated spikes in the second
  // difference that are many times the typical value. A soft max does not.
  const strip = new ScoreStrip();
  const mapper = new Mapper();
  const a = { density: 0.4, bands: [0.7, 0.6, 0.5, 0.35, 0.2], roughness: 0.5, level: 0.7, brightness: 0.5, tonality: 0.4, novelty: 0, onset: 0 };
  for (let i = 0; i < 3000; i++) strip.advanceTo(i, mapper.update(a, 1 / 60));

  const STEP = 1.0; // world units
  const hs = [];
  // Same ring parameters flight.js uses, or this measures a different thing
  // from the one the camera actually rides.
  for (let i = 0; i < 6000; i++) hs.push(softMaxHeightNear(strip, 40, -100 - i * STEP, 110, 6, 26));
  const d1 = derivative(hs, STEP);
  const d2 = derivative(d1, STEP);
  const ratio = maxAbs(d2) / Math.max(1e-9, rms(d2));
  console.log(`    ground curvature: peak ${maxAbs(d2).toExponential(2)}, rms ${rms(d2).toExponential(2)}, ratio ${ratio.toFixed(1)}`);
  assert.ok(ratio < 12, `curvature spikes at ${ratio.toFixed(1)}x rms — the estimate has corners`);
});

check('no jerk spikes — the motion has no corners', () => {
  // The tell-tale of a discontinuous target is isolated jerk samples orders of
  // magnitude above the typical one. Bound the ratio, not the absolute value,
  // so this stays meaningful if the speed or terrain scale is retuned.
  const ratio = maxAbs(jy) / Math.max(1e-6, rms(jy));
  assert.ok(ratio < 8, `worst jerk is ${ratio.toFixed(1)}x the rms — that's a corner`);
});

check('terrain parameters change gradually in SPACE, not in a step', () => {
  // Slam the music from silent to maximally busy in one frame and watch what
  // the strip actually writes into the ground. The rise has to be spread over
  // a distance comparable to a hill, or a single hill gets a different
  // amplitude at its near end than its far end — which is what reads as
  // sudden and rigid.
  const strip = new ScoreStrip();
  const quiet = { w: [1.0, 0.5, 0.18, 0.04], variance: 0.05, relief: 0.4, tint: 0.3 };
  const loud = { w: [0.5, 0.9, 1.3, 1.1], variance: 0.6, relief: 1.05, tint: 0.8 };
  // Long enough for the quiet value to actually SETTLE. Too short and the
  // measurement picks up the tail of the priming transient and reports it as
  // slope at the step.
  for (let i = 1; i <= 3000; i++) strip.advanceTo(i, quiet);
  const stepAt = strip.head;
  for (let i = stepAt + 1; i <= stepAt + 2400; i++) strip.advanceTo(i, loud);

  const out = new Float32Array(8);
  const relief = [];
  for (let i = stepAt - 100; i < stepAt + 900; i++) {
    strip.sample(i, out);
    relief.push(out[5]);
  }
  const lo = relief[0];
  const hi = relief[relief.length - 1];
  const at = (frac) => relief.findIndex((v) => v >= lo + (hi - lo) * frac);
  const riseRows = at(0.9) - at(0.1);
  const riseUnits = riseRows * strip.dz;
  console.log(`    10-90% rise takes ${riseUnits.toFixed(0)} world units`);
  // Must be a decent fraction of the coarse octave's 1400-unit wavelength.
  assert.ok(riseUnits > 300, `parameters snap over only ${riseUnits.toFixed(0)} units`);

  // A single one-pole leaves a corner at the step: its very first sample moves
  // by alpha * (target - start). Two cascaded poles start with zero slope.
  const d1 = derivative(relief, strip.dz);
  const firstSlope = Math.abs(d1[100]); // index 100 == the step itself
  assert.ok(
    firstSlope < maxAbs(d1) * 0.15,
    `the ramp starts at ${((firstSlope / maxAbs(d1)) * 100).toFixed(0)}% of full slope — that's a corner`
  );

  // Deliberately NOT asserting anything about the second derivative here. Two
  // cascaded poles are C1, not C2, so a true step in the target does leave a
  // jump in curvature — but the target is never a true step in practice, it is
  // an already-smoothed musical parameter. Testing that would be testing this
  // test's synthetic input, not the product.
});

check('the strip advances by distance, not by frame rate', () => {
  // Same distance travelled at two very different frame rates must produce the
  // same ground, or the terrain's shape depends on the user's monitor.
  const build = (rowsPerCall) => {
    const s = new ScoreStrip();
    const row = { w: [0.7, 0.8, 0.9, 0.6], variance: 0.4, relief: 0.9, tint: 0.5 };
    for (let i = rowsPerCall; i <= 1200; i += rowsPerCall) s.advanceTo(i, row);
    const out = new Float32Array(8);
    s.sample(1000, out);
    return Array.from(out);
  };
  const slow = build(4); // ~15fps
  const fast = build(1); // ~60fps
  for (let c = 0; c < 7; c++) {
    assert.ok(
      Math.abs(slow[c] - fast[c]) < 1e-6,
      `channel ${c} differs by frame rate: ${slow[c]} vs ${fast[c]}`
    );
  }
});

check('the camera never touches the ground', () => {
  const worst = Math.min(...settled.map((r) => r.y - r.ground));
  // targetY already includes the clearance, so y should track it closely.
  assert.ok(worst > -50, `camera fell ${(-worst).toFixed(1)} units below its target`);
});

check('the path actually curves, and stays pointed down the track', () => {
  const hs = settled.map((r) => r.heading);
  const swing = Math.max(...hs) - Math.min(...hs);
  assert.ok(swing > 0.2, `heading barely moved (${swing.toFixed(3)} rad) — not a bird`);
  assert.ok(Math.max(...hs.map(Math.abs)) <= MAX_HEADING + 1e-6, 'heading escaped its clamp');
  // Turning must be gradual: no snap changes of direction.
  const yawAccel = derivative(derivative(hs, dt), dt);
  assert.ok(maxAbs(yawAccel) < 0.6, `yaw accel ${maxAbs(yawAccel).toFixed(3)} rad/s^2`);
});

check('it banks into the turn, not away from it', () => {
  // Roll should oppose the sign of the yaw rate: turning left drops the left
  // wing. Check the correlation over the whole flight rather than one frame.
  const yaw = derivative(settled.map((r) => r.heading), dt);
  const roll = settled.slice(0, yaw.length).map((r) => r.roll);
  let dot = 0;
  for (let i = 0; i < yaw.length; i++) dot += yaw[i] * roll[i];
  assert.ok(dot < 0, `roll does not oppose yaw (dot ${dot.toFixed(3)})`);
  assert.ok(maxAbs(roll) > 0.05, 'there is no bank at all');
  // 0.55 rad is 31 degrees — a committed turn, still short of aerobatic.
  assert.ok(maxAbs(roll) <= 0.55, `bank of ${maxAbs(roll).toFixed(3)} rad is too steep`);
});

check('the bank LEADS the turn', () => {
  // The whole point of the rewrite. Cross-correlate roll against yaw rate at
  // a range of time shifts and find where the match is strongest. If roll
  // lags, the best shift is negative and the turn reads as a reaction; if it
  // leads, the best shift is positive and the turn reads as intended.
  const yaw = derivative(settled.map((r) => r.heading), dt);
  const roll = settled.map((r) => r.roll);
  const norm = (a2) => {
    const m = a2.reduce((s2, v) => s2 + v, 0) / a2.length;
    return a2.map((v) => v - m);
  };
  const y = norm(Array.from(yaw));
  const rl = norm(roll);
  let best = 0;
  let bestShift = 0;
  for (let shift = -180; shift <= 180; shift += 3) {
    let dot2 = 0;
    let n = 0;
    for (let i = 200; i < y.length - 200; i++) {
      // Positive shift: compare roll NOW against yaw LATER.
      dot2 += -rl[i] * y[i + shift];
      n++;
    }
    const v = dot2 / n;
    if (v > best) {
      best = v;
      bestShift = shift;
    }
  }
  const leadSeconds = bestShift * dt;
  console.log(`    roll leads yaw by ${leadSeconds.toFixed(2)} s (want > 0)`);
  assert.ok(leadSeconds > 0.08, `roll leads by only ${leadSeconds.toFixed(2)} s`);
  assert.ok(leadSeconds < BANK_LEAD + 0.4, `roll leads by ${leadSeconds.toFixed(2)} s — too far ahead`);
});

check('the horizon barely moves', () => {
  // Pitch is what makes a flythrough feel like a rollercoaster. What matters
  // is the VARIATION, not the offset: the camera is deliberately aimed a long
  // way below horizontal (see PITCH in flight.js), so the aim point sits
  // several hundred units under the camera by design. Measure the swing about
  // that, or this just re-measures the constant.
  const pitch = settled.map((r) => r.pitchY);
  const mean = pitch.reduce((a2, v) => a2 + v, 0) / pitch.length;
  const swing = maxAbs(pitch.map((v) => v - mean));
  assert.ok(swing < 170, `aim point swung ${swing.toFixed(1)} units about its mean`);
  const dPitch = derivative(pitch, dt);
  assert.ok(rms(dPitch) < 55, `pitch rate rms ${rms(dPitch).toFixed(1)}`);
});

check('the flight path is frame-rate independent', () => {
  // Same wall-clock, three refresh rates. Springs integrated with an explicit
  // method would drift apart here; the implicit one does not.
  const at = (fps) => {
    const { trace: tr } = fly(40, fps);
    return tr[tr.length - 1];
  };
  const a = at(30);
  const b = at(60);
  const c = at(144);
  for (const [name, p, q] of [
    ['30 vs 60', a, b],
    ['60 vs 144', b, c],
  ]) {
    assert.ok(Math.abs(p.z - q.z) < 25, `${name}: z drifted ${Math.abs(p.z - q.z).toFixed(2)}`);
    assert.ok(Math.abs(p.y - q.y) < 25, `${name}: y drifted ${Math.abs(p.y - q.y).toFixed(2)}`);
    assert.ok(
      Math.abs(p.heading - q.heading) < 0.05,
      `${name}: heading drifted ${Math.abs(p.heading - q.heading).toFixed(4)}`
    );
  }
});

check('a dropped frame does not launch the camera', () => {
  const strip = new ScoreStrip();
  const flight = new Flight(strip, seeded());
  const mapper = new Mapper();
  const cam = fakeCamera();
  const a = { density: 0.4, bands: [0.7, 0.6, 0.5, 0.3, 0.2], roughness: 0.5, level: 0.7, brightness: 0.5, tonality: 0.4, novelty: 0, onset: 0 };
  for (let i = 0; i < 600; i++) {
    const row = mapper.update(a, 1 / 60);
    flight.update(1 / 60, cam, 0.7, row.relief);
    strip.advanceTo(flight.headDistance() / strip.dz, row);
  }
  const before = flight.y;
  // main.js clamps dt to 0.05; feed it the worst case repeatedly.
  for (let i = 0; i < 20; i++) {
    const row = mapper.update(a, 0.05);
    flight.update(0.05, cam, 0.7, row.relief);
    strip.advanceTo(flight.headDistance() / strip.dz, row);
  }
  assert.ok(Number.isFinite(flight.y), 'altitude went non-finite');
  assert.ok(Math.abs(flight.y - before) < 380, `altitude jumped ${(flight.y - before).toFixed(1)}`);
});

console.log(`\n${passed} checks passed.`);
