/**
 * End-to-end check of the claim the visualizer rests on:
 *
 *   busier, brighter music -> higher `density` -> higher mode numbers
 *                          -> a more finely cut Chladni figure
 *
 * Runs the real Analysis over public/fixture.wav, whose structure is known by
 * construction (see test/make-fixture.mjs):
 *
 *    0- 9s sparse | 9-15s building | 15-27s dense | 27-36s sparse again
 *
 * Run: node test/analysis.test.js   (after node test/make-fixture.mjs)
 */
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readWav, FakeAnalyser } from './fft.js';
import { Analysis } from '../src/audio/analysis.js';
import { modesFor } from '../src/plate.js';

const here = dirname(fileURLToPath(import.meta.url));
const wavPath = join(here, '..', 'public', 'fixture.wav');
if (!existsSync(wavPath)) {
  console.error('missing public/fixture.wav — run: node test/make-fixture.mjs');
  process.exit(1);
}

const { samples, sampleRate } = readWav(readFileSync(wavPath));
const analyser = new FakeAnalyser(samples, sampleRate, 2048, 0);
const analysis = new Analysis(analyser);

const DT = 1 / 60;
const total = samples.length / sampleRate;
const log = [];

// The real mapping, imported rather than restated, so a retune of the figure
// has to face this test instead of quietly invalidating it.
const modes = (a) => modesFor(a.bands, a.density, a.brightness);

for (let i = 0; i * DT < total; i++) {
  const t = i * DT;
  analyser.seek(t);
  analysis.update(DT);
  const m = modes(analysis);
  log.push({
    t,
    density: analysis.density,
    level: analysis.level,
    onsetRate: analysis.onsetRate,
    bpm: analysis.bpm,
    modeA: m.a,
    modeB: m.b,
    cells: m.a * m.b,
  });
}

const between = (a, b) => log.filter((r) => r.t >= a && r.t < b);
const mean = (rows, key) => rows.reduce((s, r) => s + r[key], 0) / Math.max(1, rows.length);

// Skip the first few seconds of each section: the adaptive normalisers and the
// deliberately slow density smoother need time to settle, and measuring during
// the transition would be measuring the smoother, not the music.
const sparseA = between(4, 9);
const dense = between(19, 27);
const sparseB = between(31, 36);

const report = (name, rows) => ({
  name,
  density: mean(rows, 'density'),
  onsetRate: mean(rows, 'onsetRate'),
  modeA: mean(rows, 'modeA'),
  modeB: mean(rows, 'modeB'),
  cells: mean(rows, 'cells'),
});

const R = [report('sparse (4-9s)', sparseA), report('dense (19-27s)', dense), report('sparse (31-36s)', sparseB)];

console.log('section          density  onsets/s   mode a  mode b    cells');
for (const r of R) {
  console.log(
    `${r.name.padEnd(16)} ${r.density.toFixed(3).padStart(7)} ${r.onsetRate
      .toFixed(2)
      .padStart(9)} ${r.modeA.toFixed(2).padStart(8)} ${r.modeB.toFixed(2).padStart(7)} ${r.cells
      .toFixed(1)
      .padStart(8)}`
  );
}
console.log(`\nbpm estimate over 20-27s: ${mean(between(20, 27), 'bpm').toFixed(1)} (fixture is 124)`);

let passed = 0;
const check = (name, fn) => {
  fn();
  passed++;
  console.log(`  ok  ${name}`);
};
console.log('');

const [A, D, B] = R;

check('density rises in the dense section', () => {
  assert.ok(
    D.density > A.density + 0.15,
    `dense ${D.density.toFixed(3)} should clearly exceed sparse ${A.density.toFixed(3)}`
  );
});

check('density falls again when the music thins out', () => {
  assert.ok(
    B.density < D.density - 0.1,
    `outro ${B.density.toFixed(3)} should fall back from dense ${D.density.toFixed(3)}`
  );
});

check('onset rate tracks the drums', () => {
  assert.ok(
    D.onsetRate > A.onsetRate * 1.8,
    `dense ${D.onsetRate.toFixed(2)}/s vs sparse ${A.onsetRate.toFixed(2)}/s`
  );
});

check('busier music cuts a finer figure', () => {
  // a*b is roughly the cell count of the Chladni figure — the direct visual
  // quantity. A relative bar, so retuning the mapping cannot quietly pass.
  assert.ok(D.cells > A.cells * 1.25, `cells ${A.cells.toFixed(1)} -> ${D.cells.toFixed(1)}`);
});

check('the figure coarsens again in the outro', () => {
  assert.ok(B.cells < D.cells * 0.9, `cells ${D.cells.toFixed(1)} -> ${B.cells.toFixed(1)}`);
});

check('tempo lands near the fixture BPM', () => {
  const got = mean(between(20, 27), 'bpm');
  assert.ok(Math.abs(got - 124) / 124 < 0.12, `expected ~124 BPM, got ${got.toFixed(1)}`);
});

check('nothing ever goes NaN or out of range', () => {
  for (const r of log) {
    for (const [k, v] of Object.entries(r)) {
      assert.ok(Number.isFinite(v), `${k} was ${v} at t=${r.t.toFixed(2)}`);
    }
    assert.ok(r.density >= 0 && r.density <= 1, `density ${r.density} at t=${r.t.toFixed(2)}`);
    assert.ok(r.modeA > 1 && r.modeA < 12, `mode a ${r.modeA} at t=${r.t.toFixed(2)}`);
    assert.ok(r.modeB > r.modeA && r.modeB <= 11, `mode b ${r.modeB} at t=${r.t.toFixed(2)}`);
  }
});

console.log(`\n${passed} checks passed.`);
