/**
 * The plate's only non-obvious claim: `sample()` hands a grain a step that
 * lands it closer to a nodal line. Everything the visualizer looks like
 * depends on that being true, and it is pure math, so it is checkable without
 * a browser.
 *
 * Run: node test/field.test.js
 */
import assert from 'node:assert/strict';
import { Field } from '../src/field.js';

let passed = 0;
const check = (name, fn) => {
  fn();
  passed++;
  console.log(`  ok  ${name}`);
};

const f = new Field();
f.resize(400, 400);
f.build(2, 4, 0);

check('the diagonal is a nodal line for any (a, b)', () => {
  // f = cos(aπu)cos(bπv) − cos(bπu)cos(aπv) is antisymmetric under u<->v, so
  // it vanishes on u = v. On a square canvas that is the pixel diagonal, and
  // it passes exactly through grid nodes.
  for (let i = 1; i < f.cols - 1; i++) {
    const s = f.sample(i * f.dxp, i * f.dyp);
    assert.ok(Math.abs(s.f) < 1e-5, `f = ${s.f} at node ${i} on the diagonal`);
  }
});

check('a grain that takes the step ends up nearer a node', () => {
  f.build(3.4, 5.7, 1.3);
  let better = 0;
  let before = 0;
  let after = 0;
  const N = 400;
  for (let i = 0; i < N; i++) {
    // Deterministic spread, so a failure is reproducible.
    const x = ((i * 97) % 383) + 8;
    const y = ((i * 61) % 383) + 8;
    const s = f.sample(x, y);
    const f0 = Math.abs(s.f);
    const s2 = f.sample(x + s.dx, y + s.dy);
    const f1 = Math.abs(s2.f);
    before += f0;
    after += f1;
    if (f1 <= f0 + 1e-6) better++;
  }
  // Not every point improves: Newton's step overshoots near the flat maxima
  // between lines, which is exactly why grains need damping rather than
  // teleporting. The bulk must still move the right way.
  assert.ok(better / N > 0.8, `only ${((better / N) * 100).toFixed(0)}% of steps improved`);
  assert.ok(after < before * 0.4, `mean |f| ${(before / N).toFixed(3)} -> ${(after / N).toFixed(3)}`);
});

check('nothing goes NaN, on any aspect ratio or mode', () => {
  for (const [w, h] of [[400, 400], [1920, 1080], [390, 844], [64, 2000]]) {
    f.resize(w, h);
    for (const [a, b] of [[1, 1], [1.4, 9.8], [8.3, 2.1], [0.2, 0.2]]) {
      f.build(a, b, 12.7);
      for (let i = 0; i < 50; i++) {
        const s = f.sample((i / 49) * w, ((i * 7) % 50 / 49) * h);
        for (const k of ['f', 'dx', 'dy', 'gx', 'gy']) {
          assert.ok(Number.isFinite(s[k]), `${k} = ${s[k]} at ${w}x${h} modes ${a},${b}`);
        }
        assert.ok(Math.hypot(s.dx, s.dy) <= 46.001, `step of ${Math.hypot(s.dx, s.dy)} exceeded the clamp`);
      }
    }
  }
});

console.log(`\n${passed} checks passed.`);
