import { DataUtils, DataTexture, RGBAFormat, HalfFloatType, LinearFilter, ClampToEdgeWrapping } from 'three';

/**
 * The "score strip" — a 1-D ring buffer of musical parameters indexed by
 * DISTANCE ALONG THE FLIGHT PATH, not by time.
 *
 * This is the whole architecture in one object. Terrain height is a fixed
 * function of world position whose only free parameters are read from this
 * strip. A row is written once, when the camera's write-head passes that
 * world Z, and then frozen forever. Consequences:
 *
 *   - Terrain never slides. We only ever animate per-octave *amplitudes*,
 *     never noise frequency. (Animating frequency makes the whole landscape
 *     appear to flow out of the noise origin — the faster the further away —
 *     because dh/dt picks up a factor of p. That artefact is called swimming
 *     and it is unfixable by tuning.)
 *   - Terrain you have already flown over never changes, so the world reads
 *     as a place rather than an effect.
 *   - The landscape literally *is* the arrangement: a quiet intro is a plain,
 *     a drop is a ridge you can see coming.
 *
 * Rows are advanced on distance travelled rather than on elapsed frames, so
 * the terrain's Z-scale doesn't depend on the frame rate.
 *
 * Channels:
 *   A = [w0, w1, w2, w3]   per-octave amplitude weights, coarse -> fine
 *   B = [variance, relief, tint, unused]
 */
const _target = new Float32Array(8);

export class ScoreStrip {
  /**
   * @param {number} size    number of rows in the ring
   * @param {number} dz      world units between rows
   * @param {number} smooth  length scale, in WORLD UNITS, over which the
   *                         parameters are allowed to change
   */
  constructor(size = 4096, dz = 1.2, smooth = 420) {
    this.size = size;
    this.dz = dz;
    this.smooth = smooth;
    this.head = 0; // index of the newest written row

    this.a = new Float32Array(size * 4);
    this.b = new Float32Array(size * 4);
    this._ah = new Uint16Array(size * 4);
    this._bh = new Uint16Array(size * 4);

    this.texA = this._makeTexture(this._ah);
    this.texB = this._makeTexture(this._bh);

    // Two cascaded one-pole filters, run per ROW (i.e. per `dz` of travel)
    // rather than per frame. This is the thing that makes the landscape read
    // as fluid.
    //
    // The parameters have to change over a length scale comparable to a hill.
    // Smoothing them in *time* can't guarantee that — the same time constant
    // is a different distance at a different speed or frame rate — and a
    // half-second of smoothing is only ~12 world units, so a single hill ends
    // up with a different amplitude at its near end than its far end. That is
    // what reads as sudden and rigid: the hill is visibly being deformed
    // along its own length instead of simply being a hill.
    //
    // Two stages, not one. A single pole tracks a step with a corner: it
    // starts moving at full rate immediately. Cascading two gives an S-curve
    // with zero initial slope, so the parameter track is smooth in its
    // derivative too — the difference between "eases" and "lurches then
    // settles".
    this._s1 = new Float32Array(8);
    this._s2 = new Float32Array(8);
    // Each stage gets half the total length so the pair lands on `smooth`.
    this._alpha = 1 - Math.exp(-dz / (smooth * 0.5));

    const calm = [1.0, 0.52, 0.2, 0.05, 0.08, 0.85, 0.4, 0];
    this._s1.set(calm);
    this._s2.set(calm);
    // Prime every row with a calm default so the very first frames show
    // gentle hills rather than a dead-flat plane.
    for (let i = 0; i < size; i++) this._storeRow(i, calm);
    this._dirty = true;
  }

  _makeTexture(data) {
    const t = new DataTexture(data, this.size, 1, RGBAFormat, HalfFloatType);
    t.minFilter = LinearFilter;
    t.magFilter = LinearFilter;
    t.wrapS = ClampToEdgeWrapping;
    t.wrapT = ClampToEdgeWrapping;
    t.generateMipmaps = false;
    t.needsUpdate = true;
    return t;
  }

  /** Write 8 channels straight into row `index`. `v` is [w0..w4, var, relief, tint]. */
  _storeRow(index, v) {
    const i = (((index % this.size) + this.size) % this.size) * 4;
    for (let c = 0; c < 4; c++) {
      this.a[i + c] = v[c];
      this.b[i + c] = v[c + 4];
      this._ah[i + c] = DataUtils.toHalfFloat(v[c]);
      this._bh[i + c] = DataUtils.toHalfFloat(v[c + 4]);
    }
  }

  /**
   * Advance the write head to `targetIndex`, easing towards `row` one step per
   * row of travel. Gaps are filled rather than skipped, so a frame hitch
   * leaves a smooth ramp instead of a hole — and because the filter steps per
   * row, the result depends only on distance travelled, never on frame rate.
   */
  advanceTo(targetIndex, row) {
    const target = Math.floor(targetIndex);
    if (target <= this.head) return 0;
    // If we somehow jumped more than the whole ring (tab was backgrounded),
    // don't spend the frame rewriting history nobody will see.
    const gap = Math.min(target - this.head, this.size);
    const t = _target;
    t[0] = row.w[0];
    t[1] = row.w[1];
    t[2] = row.w[2];
    t[3] = row.w[3];
    t[4] = row.variance;
    t[5] = row.relief;
    t[6] = row.tint;

    const a = this._alpha;
    const s1 = this._s1;
    const s2 = this._s2;
    for (let k = 0; k < gap; k++) {
      for (let c = 0; c < 8; c++) {
        s1[c] += (t[c] - s1[c]) * a;
        s2[c] += (s1[c] - s2[c]) * a;
      }
      this._storeRow(this.head + 1 + k, s2);
    }
    this.head = target;
    this._dirty = true;
    return gap;
  }

  /** Push the CPU arrays to the GPU. Cheap: 2 x 16KB. */
  flush() {
    if (!this._dirty) return;
    this.texA.needsUpdate = true;
    this.texB.needsUpdate = true;
    this._dirty = false;
  }

  /**
   * The index that world-Z maps to. Must match the shader exactly.
   * The camera flies towards -Z, so index grows as z decreases.
   */
  indexAt(z) {
    return -z / this.dz;
  }

  /**
   * Read the strip the way the shader does: clamped to the head (so terrain
   * ahead of the write head continues the present) and linearly interpolated.
   * `out` is an 8-element array [w0..w3, variance, relief, tint, _].
   */
  sample(index, out) {
    const oldest = this.head - (this.size - 2);
    let u = index;
    if (u > this.head) u = this.head;
    if (u < oldest) u = oldest;
    const i0 = Math.floor(u);
    const f = u - i0;
    const m0 = (((i0 % this.size) + this.size) % this.size) * 4;
    const m1 = ((((i0 + 1) % this.size) + this.size) % this.size) * 4;
    const A = this.a;
    const B = this.b;
    const lerp = (x, y) => x + (y - x) * f;
    out[0] = lerp(A[m0], A[m1]);
    out[1] = lerp(A[m0 + 1], A[m1 + 1]);
    out[2] = lerp(A[m0 + 2], A[m1 + 2]);
    out[3] = lerp(A[m0 + 3], A[m1 + 3]);
    out[4] = lerp(B[m0], B[m1]);
    out[5] = lerp(B[m0 + 1], B[m1 + 1]);
    out[6] = lerp(B[m0 + 2], B[m1 + 2]);
    out[7] = lerp(B[m0 + 3], B[m1 + 3]);
    return out;
  }

  dispose() {
    this.texA.dispose();
    this.texB.dispose();
  }
}
