/**
 * The plate.
 *
 * Ernst Chladni, 1787: draw a bow across the edge of a metal plate sprinkled
 * with sand and the grains crawl away from the parts that are moving and pile
 * up along the lines that stand still. The figure you get is the shape of the
 * sound.
 *
 * The standing-wave field of a square plate is
 *
 *     f(u,v) = cos(aπu)cos(bπv) − cos(bπu)cos(aπv)
 *
 * and the grains settle on f = 0. Two things make it usable as a visualizer:
 *
 *  - a and b do not have to be integers. Fractional modes are not physical,
 *    but they let one figure MORPH into the next instead of cutting, which is
 *    the whole difference between watching something and watching a slideshow.
 *
 *  - the form is separable. Every frame needs four cosine tables of grid width
 *    plus a multiply-add per cell, not a transcendental per cell. That is what
 *    buys a 160×90 field and fifteen thousand grains at 60fps on a laptop.
 *
 * A slow phase offset on each cosine keeps the figure breathing while a and b
 * hold still, so silence looks alive rather than frozen.
 */

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/** Grid cell target, in CSS pixels. Finer than a grain is wasted work. */
const CELL = 9;

/** How far a grain will be told to travel in one step, in pixels. Newton's
 *  step blows up on the flat tops between nodal lines, where the gradient
 *  vanishes; without this the field occasionally fires a grain into orbit. */
const MAX_STEP = 46;

export class Field {
  constructor() {
    this.w = 1;
    this.h = 1;
    this.cols = 2;
    this.rows = 2;
    this.a = 3;
    this.b = 5;
    this.phase = 0;
    // Preallocated so `sample` never allocates inside the particle loop.
    this.out = { f: 0, dx: 0, dy: 0, gx: 0, gy: 0 };
  }

  resize(w, h) {
    this.w = Math.max(1, w);
    this.h = Math.max(1, h);
    this.cols = Math.max(8, Math.round(this.w / CELL) + 1);
    this.rows = Math.max(8, Math.round(this.h / CELL) + 1);
    const n = this.cols * this.rows;
    this.f = new Float32Array(n);
    this.gx = new Float32Array(n);
    this.gy = new Float32Array(n);
    this.cau = new Float32Array(this.cols);
    this.cbu = new Float32Array(this.cols);
    this.cav = new Float32Array(this.rows);
    this.cbv = new Float32Array(this.rows);
    // Grid step in pixels — the gradient is wanted per pixel, not per cell,
    // so a grain's step is the same distance on any screen.
    this.dxp = this.w / (this.cols - 1);
    this.dyp = this.h / (this.rows - 1);
  }

  /**
   * Rebuild the field. `a` and `b` are the two mode numbers; `phase` is the
   * drift clock in radians.
   */
  build(a, b, phase) {
    this.a = a;
    this.b = b;
    this.phase = phase;
    const { cols, rows, cau, cbu, cav, cbv, f, gx, gy } = this;

    // Square cells: both axes are measured in half-short-sides, so the figure
    // never stretches on a wide window — it just continues past the edge.
    const s = 2 / Math.min(this.w, this.h);
    const ax = a * Math.PI;
    const bx = b * Math.PI;
    // Bounded, not accumulating. A phase that runs away translates the whole
    // figure off its own symmetry axis and the iconic forms never appear; a
    // shallow oscillation lets it breathe around them instead. Four mutually
    // irrational rates, so the cosines never re-align into a visible thump.
    const p1 = 0.34 * Math.sin(phase * 0.29);
    const p2 = 0.30 * Math.sin(phase * -0.19);
    const p3 = 0.34 * Math.sin(phase * 0.23);
    const p4 = 0.30 * Math.sin(phase * 0.37);

    for (let i = 0; i < cols; i++) {
      const u = ((i / (cols - 1)) * this.w - this.w * 0.5) * s;
      cau[i] = Math.cos(ax * u + p1);
      cbu[i] = Math.cos(bx * u + p3);
    }
    for (let j = 0; j < rows; j++) {
      const v = ((j / (rows - 1)) * this.h - this.h * 0.5) * s;
      cav[j] = Math.cos(ax * v + p4);
      cbv[j] = Math.cos(bx * v + p2);
    }

    for (let j = 0, k = 0; j < rows; j++) {
      const A = cav[j];
      const B = cbv[j];
      for (let i = 0; i < cols; i++, k++) f[k] = cau[i] * B - cbu[i] * A;
    }

    // Central differences, one-sided at the border.
    const invx = 1 / (2 * this.dxp);
    const invy = 1 / (2 * this.dyp);
    for (let j = 0; j < rows; j++) {
      const r = j * cols;
      for (let i = 0; i < cols; i++) {
        const k = r + i;
        const xl = i > 0 ? f[k - 1] : f[k];
        const xr = i < cols - 1 ? f[k + 1] : f[k];
        const yl = j > 0 ? f[k - cols] : f[k];
        const yr = j < rows - 1 ? f[k + cols] : f[k];
        gx[k] = (xr - xl) * (i > 0 && i < cols - 1 ? invx : 2 * invx);
        gy[k] = (yr - yl) * (j > 0 && j < rows - 1 ? invy : 2 * invy);
      }
    }
  }

  /**
   * Bilinear sample at a pixel position, plus the Newton step `-f∇f/|∇f|²`,
   * which points at the nearest nodal line and whose length is roughly the
   * distance to it. Result lands in the shared `out` object.
   */
  sample(px, py) {
    const { cols, rows, f, gx, gy, out } = this;
    const fx = clamp((px / this.w) * (cols - 1), 0, cols - 1.001);
    const fy = clamp((py / this.h) * (rows - 1), 0, rows - 1.001);
    const i = fx | 0;
    const j = fy | 0;
    const tx = fx - i;
    const ty = fy - j;
    const k = j * cols + i;
    const w00 = (1 - tx) * (1 - ty);
    const w10 = tx * (1 - ty);
    const w01 = (1 - tx) * ty;
    const w11 = tx * ty;

    const fv = f[k] * w00 + f[k + 1] * w10 + f[k + cols] * w01 + f[k + cols + 1] * w11;
    const gxv = gx[k] * w00 + gx[k + 1] * w10 + gx[k + cols] * w01 + gx[k + cols + 1] * w11;
    const gyv = gy[k] * w00 + gy[k + 1] * w10 + gy[k + cols] * w01 + gy[k + cols + 1] * w11;

    const g2 = gxv * gxv + gyv * gyv;
    let dx = 0;
    let dy = 0;
    if (g2 > 1e-12) {
      const t = -fv / g2;
      dx = gxv * t;
      dy = gyv * t;
      const d = Math.hypot(dx, dy);
      if (d > MAX_STEP) {
        dx *= MAX_STEP / d;
        dy *= MAX_STEP / d;
      }
    }
    out.f = fv;
    out.dx = dx;
    out.dy = dy;
    out.gx = gxv;
    out.gy = gyv;
    return out;
  }
}

export { MAX_STEP };
