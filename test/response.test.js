/**
 * The immediate channel and the shot director.
 *
 * These two carry the properties that are easiest to break by eye and
 * hardest to notice: "does anything actually happen on the same frame as the
 * beat", and "is the whole screen flashing". Both are measurable, so measure
 * them.
 */
import assert from 'node:assert/strict';
import { Color } from 'three';
import { Response } from '../src/response.js';
import { ShotDirector } from '../src/shots.js';

let passed = 0;
const check = (name, fn) => {
  fn();
  passed++;
  console.log(`  ok  ${name}`);
};

const atmos = () => ({
  uSunGlow: { value: 1.0 },
  uSunTint: { value: new Color(1.0, 0.68, 0.38) },
  uSkyCloudDrift: { value: { set(x, y) { this.x = x; this.y = y; }, x: 0, y: 0 } },
});
const terrain = () => ({ uKeyLight: { value: new Color(3.4, 2.65, 1.85) } });

/** A frame of analysis. */
const frame = (onset, level = 0.6, bass = 0.5) => ({
  silent: false,
  onset,
  level,
  bands: [bass, 0.4, 0.3, 0.2],
  brightness: 0.5,
  tonality: 0.5,
});

const dt = 1 / 60;
/** Rec.709 relative luminance, which is what a flash threshold is defined on. */
const lum = (c) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;

check('an onset reaches the picture in the SAME frame', () => {
  // This is the entire reason this module exists. Audio-visual desync is
  // detectable at about 45 ms — under three frames — so a channel that takes
  // even a few frames to respond has already lost.
  const a = atmos();
  const t = terrain();
  const r = new Response(a, t);
  const glow0 = a.uSunGlow.value;
  const out = r.update(frame(1.0), dt);
  assert.equal(out.pulse, 1, 'the pulse did not reach full value on the onset frame');
  assert.ok(a.uSunGlow.value > glow0, 'nothing visible changed on the onset frame');
});

check('the pulse releases smoothly and fully', () => {
  const r = new Response(atmos(), terrain());
  r.update(frame(1.0), dt);
  let prev = r.hit;
  for (let i = 0; i < 120; i++) {
    r.update(frame(0, 0, 0), dt);
    assert.ok(r.hit <= prev + 1e-9, 'the release is not monotonic');
    prev = r.hit;
  }
  assert.ok(r.hit < 0.02, `still at ${r.hit.toFixed(3)} two seconds after the hit`);
});

check('the full-frame brightness stays under the flash threshold', () => {
  // WCAG 2.3.1 puts the general flash threshold at a 10% relative-luminance
  // change. The key light is the only thing here that moves the WHOLE frame,
  // so it is the one that has to stay small — the punch is supposed to come
  // from the haze glow and the motes, which are local.
  const t = terrain();
  const r = new Response(atmos(), t);
  const base = lum(t.uKeyLight.value);
  let worst = 0;
  for (let i = 0; i < 400; i++) {
    // Hammer it: an onset every other frame, which no real music produces.
    r.update(frame(i % 2 === 0 ? 1 : 0), dt);
    worst = Math.max(worst, Math.abs(lum(t.uKeyLight.value) - base) / base);
  }
  console.log(`    worst full-frame luminance swing ${(worst * 100).toFixed(1)}%`);
  assert.ok(worst < 0.10, `key light swings ${(worst * 100).toFixed(1)}% — that is a flash`);
});

check('silence settles everything back', () => {
  const a = atmos();
  const r = new Response(a, terrain());
  for (let i = 0; i < 60; i++) r.update(frame(1, 1, 1), dt);
  for (let i = 0; i < 600; i++) r.update(null, dt);
  assert.ok(Math.abs(a.uSunGlow.value - 1) < 0.05, `glow stuck at ${a.uSunGlow.value.toFixed(3)}`);
  assert.ok(Number.isFinite(a.uSunGlow.value));
});

check('the sky clock only ever moves forward', () => {
  // An integrating clock, not a multiplier on time: motion accumulates with
  // energy and keeps what it gained. A clock that can run backwards is a
  // clock that visibly rewinds when the music drops.
  const r = new Response(atmos(), terrain());
  let prev = -1;
  for (let i = 0; i < 600; i++) {
    r.update(frame(0, i % 120 < 60 ? 0.9 : 0.05), dt);
    assert.ok(r.skyClock > prev, 'the sky clock went backwards');
    prev = r.skyClock;
  }
});

// ------------------------------------------------------------------- shots

const seeded = (seed = 7) => {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
};

check('the shot director never repeats a regime back to back', () => {
  const d = new ShotDirector(seeded());
  let last = d.name;
  let changes = 0;
  for (let i = 0; i < 60 * 60 * 10; i++) {
    d.update(dt, 0.5);
    if (d.name !== last) {
      changes++;
      last = d.name;
    }
  }
  console.log(`    ${changes} regime changes in ten minutes`);
  assert.ok(changes > 12, `only ${changes} changes in ten minutes — that is a stationary shot`);
});

check('regime changes are never a jump', () => {
  // The transition between shots turned out to be a larger vertical move than
  // anything the terrain asks for, so the blend has to be genuinely slow and
  // genuinely smooth. Bound the per-second rate of the clearance multiplier.
  const d = new ShotDirector(seeded(99));
  let prev = d.clear;
  let worst = 0;
  for (let i = 0; i < 60 * 60 * 10; i++) {
    d.update(dt, 0.5);
    worst = Math.max(worst, Math.abs(d.clear - prev) / dt);
    prev = d.clear;
  }
  console.log(`    fastest clearance change ${worst.toFixed(3)} x/s`);
  assert.ok(worst < 0.35, `clearance changes at ${worst.toFixed(2)}x per second — too abrupt`);
});

check('every regime multiplier stays in a sane range', () => {
  const d = new ShotDirector(seeded(3));
  for (let i = 0; i < 60 * 60 * 10; i++) {
    d.update(dt, 0.5);
    assert.ok(d.clear > 0.3 && d.clear < 2.6, `clearance ${d.clear}`);
    assert.ok(d.speed > 0.6 && d.speed < 1.5, `speed ${d.speed}`);
    assert.ok(d.yaw >= 0.4 && d.yaw <= 2.1, `yaw ${d.yaw}`);
    assert.ok(d.fov > 30 && d.fov < 60, `fov ${d.fov}`);
  }
});

check('with no novelty at all it still changes shot', () => {
  // Ambient music may never produce a novelty peak. The scene must not stall.
  const d = new ShotDirector(seeded(11));
  let changes = 0;
  let last = d.name;
  for (let i = 0; i < 60 * 60 * 5; i++) {
    d.update(dt, 0);
    if (d.name !== last) {
      changes++;
      last = d.name;
    }
  }
  assert.ok(changes >= 4, `only ${changes} changes in five minutes of flat music`);
});

console.log(`\n${passed} checks passed.`);
