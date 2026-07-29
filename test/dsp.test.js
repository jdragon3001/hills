/**
 * Runnable check for the DSP layer: `npm test`.
 *
 * These are the bits where a sign error or an off-by-one is invisible on
 * screen (it just looks "a bit wrong"), so they get asserted rather than
 * eyeballed.
 */
import assert from 'node:assert/strict';
import {
  spectralFlux,
  spectralCentroid,
  spectralFlatness,
  spectralCrest,
  countSpectralPeaks,
  chroma,
  cosineDistance,
  median,
  smoothCoef,
  binToHz,
  hzToBin,
  bandEnergy,
  dbSpectrumToLinear,
  Envelope,
  AutoRange,
  OnsetDetector,
  TempoTracker,
} from '../src/audio/dsp.js';

const SR = 44100;
const FFT = 2048;
const NBINS = FFT / 2;
let passed = 0;
const check = (name, fn) => {
  fn();
  passed++;
  console.log(`  ok  ${name}`);
};

// ---------------------------------------------------------------- helpers

/** A magnitude spectrum with a tone at `hz` (plus optional harmonics). */
function tone(hz, { harmonics = 1, amp = 1, noise = 0 } = {}) {
  const m = new Float32Array(NBINS);
  if (noise > 0) for (let i = 0; i < NBINS; i++) m[i] = noise;
  for (let h = 1; h <= harmonics; h++) {
    const bin = hzToBin(hz * h, SR, FFT, NBINS);
    if (bin < NBINS) m[bin] += amp / h;
  }
  return m;
}

// ---------------------------------------------------------------- bins

check('binToHz / hzToBin round-trip', () => {
  assert.equal(binToHz(0, SR, FFT), 0);
  // Bin spacing is sampleRate/fftSize = 21.53Hz at 44.1k/2048.
  assert.ok(Math.abs(binToHz(1, SR, FFT) - SR / FFT) < 1e-9);
  const bin = hzToBin(1000, SR, FFT, NBINS);
  assert.ok(Math.abs(binToHz(bin, SR, FFT) - 1000) <= SR / FFT / 2 + 1e-6);
  // Clamped, never out of range.
  assert.equal(hzToBin(1e9, SR, FFT, NBINS), NBINS - 1);
  assert.equal(hzToBin(-5, SR, FFT, NBINS), 0);
});

check('dbSpectrumToLinear floors silence instead of producing NaN', () => {
  const db = new Float32Array([0, -6, -Infinity, -200, NaN]);
  const out = new Float32Array(5);
  dbSpectrumToLinear(db, out);
  assert.equal(out[0], 1);
  assert.ok(Math.abs(out[1] - 0.5011872) < 1e-5);
  assert.equal(out[2], 0);
  assert.equal(out[3], 0);
  assert.equal(out[4], 0);
  assert.ok(out.every(Number.isFinite));
});

check('bandEnergy averages over the band', () => {
  const m = new Float32Array([1, 2, 3, 4, 5]);
  assert.equal(bandEnergy(m, 1, 4), 3); // (2+3+4)/3
  assert.equal(bandEnergy(m, 2, 2), 0); // empty band, no divide-by-zero
});

// ---------------------------------------------------------------- features

check('spectralFlux is half-wave rectified', () => {
  const prev = new Float32Array([1, 1, 1, 1]);
  const rise = new Float32Array([2, 1, 1, 1]);
  const fall = new Float32Array([0, 1, 1, 1]);
  assert.ok(spectralFlux(rise, prev) > 0, 'energy appearing counts');
  assert.equal(spectralFlux(fall, prev), 0, 'energy disappearing does not');
  assert.equal(spectralFlux(prev, prev), 0, 'no change, no flux');
});

check('spectralCentroid tracks brightness', () => {
  const low = spectralCentroid(tone(200), SR, FFT);
  const high = spectralCentroid(tone(4000), SR, FFT);
  assert.ok(Math.abs(low - 200) < SR / FFT, `expected ~200Hz, got ${low}`);
  assert.ok(high > low * 5);
  assert.equal(spectralCentroid(new Float32Array(NBINS), SR, FFT), 0, 'silence is 0 not NaN');
});

check('spectralFlatness: noise -> ~1, tone -> ~0', () => {
  const noise = new Float32Array(NBINS).fill(1);
  const pure = tone(1000, { noise: 1e-6 });
  assert.ok(spectralFlatness(noise) > 0.99, 'flat spectrum is flat');
  assert.ok(spectralFlatness(pure) < 0.2, 'single peak is not flat');
});

check('spectralCrest: peaky > flat', () => {
  const flat = new Float32Array(NBINS).fill(1);
  const peaky = tone(1000, { noise: 0.01 });
  assert.ok(spectralCrest(peaky) > spectralCrest(flat) * 5);
  assert.ok(Math.abs(spectralCrest(flat) - 1) < 1e-3, 'flat spectrum crest is 1');
});

check('countSpectralPeaks scales with polyphony', () => {
  const solo = tone(220, { harmonics: 4, noise: 0.02 });
  const dense = new Float32Array(NBINS);
  for (const f of [110, 165, 220, 277, 330, 440, 550, 660]) {
    const t = tone(f, { harmonics: 4, noise: 0 });
    for (let i = 0; i < NBINS; i++) dense[i] += t[i];
  }
  for (let i = 0; i < NBINS; i++) dense[i] += 0.02;
  const nSolo = countSpectralPeaks(solo, 1, NBINS);
  const nDense = countSpectralPeaks(dense, 1, NBINS);
  assert.ok(nSolo > 0, 'a solo tone has peaks');
  assert.ok(nDense > nSolo, `dense (${nDense}) should out-peak solo (${nSolo})`);
});

check('chroma folds octaves onto the same pitch class', () => {
  const binHz = new Float32Array(NBINS);
  for (let i = 0; i < NBINS; i++) binHz[i] = binToHz(i, SR, FFT);
  const out = new Float32Array(12);
  // A2/A3/A4 are all pitch class 9.
  const m = new Float32Array(NBINS);
  for (const f of [220, 440, 880]) m[hzToBin(f, SR, FFT, NBINS)] += 1;
  chroma(m, binHz, out);
  const best = out.indexOf(Math.max(...out));
  assert.equal(best, 9, 'A should be pitch class 9');
  assert.equal(out[9], 1, 'chroma is peak-normalised');
});

check('cosineDistance: identical -> 0, orthogonal -> 1', () => {
  const a = [1, 0, 0];
  assert.ok(cosineDistance(a, [2, 0, 0]) < 1e-9, 'scale invariant');
  assert.ok(Math.abs(cosineDistance(a, [0, 1, 0]) - 1) < 1e-9);
  assert.equal(cosineDistance(a, [0, 0, 0]), 0, 'silence is not a change');
});

check('median handles odd, even, unsorted', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([]), 0);
  const src = [5, 1, 3];
  median(src);
  assert.deepEqual(src, [5, 1, 3], 'input is not mutated');
});

// ---------------------------------------------------------------- dynamics

check('smoothCoef is frame-rate independent', () => {
  const tau = 0.5;
  // 100 steps of 10ms must land in the same place as 10 steps of 100ms.
  let a = 0;
  for (let i = 0; i < 100; i++) a += (1 - a) * smoothCoef(0.01, tau);
  let b = 0;
  for (let i = 0; i < 10; i++) b += (1 - b) * smoothCoef(0.1, tau);
  assert.ok(Math.abs(a - b) < 1e-3, `${a} vs ${b}`);
  // After one time constant we should be ~63% of the way there.
  let c = 0;
  for (let i = 0; i < 500; i++) c += (1 - c) * smoothCoef(tau / 500, tau);
  assert.ok(Math.abs(c - 0.6321) < 1e-3, `1-1/e, got ${c}`);
});

check('Envelope attacks fast and releases slow', () => {
  const e = new Envelope(0.01, 1.0);
  for (let i = 0; i < 5; i++) e.push(1, 0.016);
  const afterAttack = e.value;
  assert.ok(afterAttack > 0.9, `fast attack, got ${afterAttack}`);
  for (let i = 0; i < 5; i++) e.push(0, 0.016);
  assert.ok(e.value > 0.8, `slow release, got ${e.value}`);
  assert.ok(e.value < afterAttack, 'but it does fall');
});

check('AutoRange maps any input scale onto 0..1', () => {
  for (const scale of [1e-4, 1, 1e5]) {
    const r = new AutoRange({ decay: 20 });
    let last = 0;
    for (let i = 0; i < 400; i++) {
      last = r.norm((Math.sin(i * 0.13) * 0.5 + 0.5) * scale, 0.016);
      assert.ok(last >= 0 && last <= 1, `out of range at scale ${scale}: ${last}`);
    }
    // A fresh maximum should read near the top of the range.
    const hi = r.norm(scale * 1.2, 0.016);
    assert.ok(hi > 0.9, `scale ${scale}: peak read ${hi}`);
  }
});

check('AutoRange survives NaN and a cold start', () => {
  const r = new AutoRange();
  assert.equal(r.norm(NaN, 0.016), 0);
  assert.equal(r.norm(5, 0.016), 0, 'first real sample has no range yet');
  assert.ok(Number.isFinite(r.norm(7, 0.016)));
});

// ---------------------------------------------------------------- onsets

check('OnsetDetector fires on spikes, not on steady state', () => {
  const d = new OnsetDetector({ window: 16, mult: 1.5, minInterval: 0.05 });
  const dt = 1 / 60;
  let fired = 0;
  // 3 seconds: a spike every 30 frames (0.5s) over a noisy floor.
  for (let i = 0; i < 180; i++) {
    const base = 0.05 + 0.01 * Math.sin(i * 0.7);
    const odf = i % 30 === 0 && i > 20 ? base + 1 : base;
    if (d.push(odf, dt) > 0) fired++;
  }
  assert.ok(fired >= 4 && fired <= 6, `expected ~5 onsets, got ${fired}`);
});

check('OnsetDetector respects the minimum inter-onset interval', () => {
  const d = new OnsetDetector({ window: 16, mult: 1.2, minInterval: 0.2 });
  const dt = 1 / 60;
  let fired = 0;
  for (let i = 0; i < 120; i++) {
    // Alternating spikes every other frame: physically 30 per second.
    const odf = i % 2 === 0 ? 1 : 0.05;
    if (d.push(odf, dt) > 0) fired++;
  }
  // 2s at a 0.2s floor can admit at most ~10.
  assert.ok(fired <= 11, `min-interval should cap this, got ${fired}`);
});

check('OnsetDetector stays quiet on silence', () => {
  const d = new OnsetDetector();
  let fired = 0;
  for (let i = 0; i < 300; i++) if (d.push(0, 1 / 60) > 0) fired++;
  assert.equal(fired, 0);
});

// ---------------------------------------------------------------- tempo

check('TempoTracker recovers a known BPM', () => {
  for (const bpm of [90, 120, 150]) {
    const t = new TempoTracker({ rate: 50, seconds: 6 });
    const dt = 1 / 100;
    const period = 60 / bpm;
    let clock = 0;
    // 12s of impulses so the 6s buffer is fully primed.
    for (let i = 0; i < 1200; i++) {
      clock += dt;
      const phase = (clock % period) / period;
      t.push(phase < 0.05 ? 1 : 0.02, dt);
    }
    t.estimate();
    const got = t.estimate();
    const err = Math.abs(got - bpm) / bpm;
    assert.ok(err < 0.06, `expected ~${bpm} BPM, got ${got.toFixed(1)}`);
  }
});

check('TempoTracker does not report garbage before it is primed', () => {
  const t = new TempoTracker({ rate: 50, seconds: 6 });
  t.push(1, 0.016);
  assert.equal(t.estimate(), 0, 'no estimate until the buffer fills');
});

console.log(`\n${passed} checks passed.`);
