import { Field } from './field.js';

/**
 * The salt, and the plate it sits on.
 *
 * Ten to twenty thousand grains, each a damped mass pulled onto the nearest
 * nodal line of field.js, with a slow tangential drift along it so a settled
 * figure still circulates instead of sitting dead.
 *
 * The plate is a bounded square, not the whole window. That is a composition
 * decision as much as a physical one: run the same field edge to edge and the
 * figure tiles into wallpaper — pretty, but nothing to look AT. Bounded, it
 * becomes an object with a centre, a rim and dark air around it, and every
 * mode change reads as that one object changing shape.
 *
 * Three rules do the rest:
 *
 *  - GRAINS ARE LIT BY MOTION. Colour is a function of speed and of how
 *    recently a grain was struck, so brightness is earned by movement and
 *    nothing on screen has to flash for the picture to answer the music.
 *
 *  - A HIT THROWS THE SALT. An onset is a bow stroke: grains jump, glow, and
 *    fall back onto whatever figure the field has morphed into by the time
 *    they land. Scatter and re-form IS the visualizer.
 *
 *  - COLOUR COMES FROM PITCH. Hue is the circle of fifths weighted by the
 *    chroma vector; saturation is how tonal the moment is. A clear chord is
 *    coloured, a wash of noise is white salt.
 *
 * Drawing is two canvases: grains accumulate additively into a layer that
 * fades a little each frame (motion trails, free), and the visible canvas
 * composites that over the plate plus a downsample-upsample bloom.
 */

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const lerp = (a, b, t) => a + (b - a) * t;
/** Frame-rate independent approach: fraction of the remaining gap to close. */
const approach = (dt, tau) => 1 - Math.exp(-dt / Math.max(1e-4, tau));

/**
 * Mode numbers from the spectrum. Low end sets how coarsely the plate is
 * divided, the top of the spectrum how finely it is cut.
 *
 * Exported because the end-to-end audio test asserts against it: this is the
 * one line where "what the music is doing" becomes "what the picture is", and
 * it should not be possible to retune it without a test noticing.
 */
export function modesFor(bands, density, brightness) {
  const a = 1.2 + 4.2 * (0.62 * bands[0] + 0.38 * bands[1]) + 0.9 * density;
  // b is a GAP above a, never an independent number. The field is the
  // difference of two products, so as a and b converge it cancels itself out
  // and the figure collapses into featureless diagonal ribbons. Keeping them
  // apart is what makes it a Chladni figure rather than a moiré.
  const gap = 1.3 + 3.4 * (0.45 * bands[2] + 0.55 * bands[3]) + 1.2 * brightness;
  return { a, b: Math.min(a + gap, 11) };
}

/**
 * Pull a mode number toward the nearest whole number without ever stopping on
 * it. Only integer modes are symmetric, and the symmetric figures are the ones
 * worth looking at — a plate held at 3.5 is a brick wall. This spends most of
 * its range near an integer and slides quickly through the space between, so
 * the plate reads as locking onto a mode, holding it, then breaking to the
 * next. Continuous the whole way, so nothing ever cuts.
 */
const K = 4.5;
const TANH_K = Math.tanh(K / 2);
function eigen(v) {
  const i = Math.floor(v);
  return i + 0.5 + (0.5 * Math.tanh((v - i - 0.5) * K)) / TANH_K;
}

/** Brightness bands the grains are drawn in. Six reads as a continuous ramp
 *  and costs six fills instead of fifteen thousand. */
const BUCKETS = 6;

/** Grains per million square pixels of plate. */
const DENSITY = 46000;
const MAX_GRAINS = 30000;

/** Plate side as a fraction of the short window edge. */
const PLATE = 0.84;

export class Plate {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.field = new Field();

    this.layer = document.createElement('canvas');
    this.lctx = this.layer.getContext('2d');
    this.small = document.createElement('canvas');
    this.sctx = this.small.getContext('2d');

    const n = MAX_GRAINS;
    this.x = new Float32Array(n);
    this.y = new Float32Array(n);
    this.vx = new Float32Array(n);
    this.vy = new Float32Array(n);
    this.hot = new Float32Array(n);
    this.spin = new Float32Array(n); // ±1: which way this grain runs the line
    this.bucket = new Uint8Array(n);
    this.n = 0;

    this.a = 2.4;
    this.b = 3.1;
    this.phase = 0;
    this.hue = 42;
    this.sat = 0.25;
    this.level = 0;

    // Where the bow meets the plate. Drifts on two incommensurable sines so
    // it never retraces the same path.
    this.bowT = 0;
    this.bowX = 0;
    this.bowY = 0;

    this.rings = [];
    this.reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

    this.resize();
    window.addEventListener('resize', () => this.resize());
  }

  resize() {
    const w = (this.w = window.innerWidth);
    const h = (this.h = window.innerHeight);
    // Trails are a full-screen fill every frame; past 1.5x the extra pixels
    // buy nothing a grain-sized mark can show.
    const dpr = (this.dpr = Math.min(window.devicePixelRatio || 1, 1.5));

    const s = (this.s = Math.round(Math.min(w, h) * PLATE));
    this.ox = Math.round((w - s) / 2);
    this.oy = Math.round((h - s) / 2);

    for (const [c, ctx] of [[this.canvas, this.ctx], [this.layer, this.lctx]]) {
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    this.canvas.style.width = this.layer.style.width = `${w}px`;
    this.canvas.style.height = this.layer.style.height = `${h}px`;

    this.small.width = Math.max(2, Math.round((w * dpr) / 5));
    this.small.height = Math.max(2, Math.round((h * dpr) / 5));

    this.field.resize(s, s);
    this.setCount((s * s * DENSITY) / 1e6);
    this.paintPlate();
  }

  /** Grow or shrink the live grain count, seeding new grains on the plate. */
  setCount(n) {
    n = clamp(Math.round(n), 2500, MAX_GRAINS);
    for (let i = this.n; i < n; i++) {
      this.x[i] = Math.random() * this.s;
      this.y[i] = Math.random() * this.s;
      this.vx[i] = this.vy[i] = this.hot[i] = 0;
      this.spin[i] = Math.random() < 0.5 ? -1 : 1;
    }
    this.n = n;
  }

  /** The plate itself: a dark metal face with one off-centre specular, so it
   *  reads as a surface catching a light rather than a black rectangle. */
  paintPlate() {
    const { s } = this;
    const g = this.ctx.createRadialGradient(s * 0.34, s * 0.26, 0, s * 0.5, s * 0.5, s * 0.95);
    g.addColorStop(0, '#1b202b');
    g.addColorStop(0.55, '#11141c');
    g.addColorStop(1, '#080a0f');
    this.faceFill = g;
  }

  /** A bow stroke. `power` 0..1. */
  strike(power) {
    const p = clamp(power, 0, 1);
    if (p < 0.04) return;
    const sx = this.bowX;
    const sy = this.bowY;
    const kick = 170 + 560 * p;
    const reach = this.s * (0.18 + 0.5 * p);

    for (let i = 0; i < this.n; i++) {
      const dx = this.x[i] - sx;
      const dy = this.y[i] - sy;
      const d = Math.hypot(dx, dy) + 1;
      // 1/(1+d/reach), not an inverse square: the latter puts the whole
      // impulse into the twenty grains nearest the bow and leaves the rest of
      // the plate visibly untouched.
      const f = kick / (1 + d / reach);
      this.vx[i] += (dx / d) * f;
      this.vy[i] += (dy / d) * f;
      this.hot[i] = Math.min(1, this.hot[i] + p * (0.3 + 0.9 / (1 + d / reach)));
    }

    if (p > 0.3 && this.rings.length < 4) {
      this.rings.push({ x: sx, y: sy, r: 4, v: 520 + 800 * p, a: 0.4 * p });
    }
  }

  /**
   * @param {number} dt seconds
   * @param {object} d drive — level, hit, bands[4], brightness, roughness,
   *                   density, hue (deg), sat (0..1)
   */
  update(dt, d) {
    const slow = this.reduced ? 0.35 : 1;

    // --- modes ----------------------------------------------------------
    // Rising is faster than falling, so a drop reads as a real event and its
    // aftermath is a slow re-gather rather than a snap.
    const m = modesFor(d.bands, d.density, d.brightness);
    this.a = lerp(this.a, m.a, approach(dt, m.a > this.a ? 0.45 : 1.1));
    this.b = lerp(this.b, m.b, approach(dt, m.b > this.b ? 0.4 : 1.0));

    // Drift accumulates with energy instead of scaling with it, so the figure
    // keeps the ground it gained when the music drops rather than snapping.
    this.phase += dt * (0.5 + 3.4 * d.level) * slow;
    this.field.build(eigen(this.a), eigen(this.b), this.phase);

    // Shortest way round the wheel, or B major would take the scenic route
    // through green every time it followed C.
    const dh = ((d.hue - this.hue + 540) % 360) - 180;
    this.hue = (this.hue + dh * approach(dt, 2.2) + 360) % 360;
    this.sat = lerp(this.sat, d.sat, approach(dt, 1.6));

    // --- bow position ---------------------------------------------------
    this.bowT += dt * (0.14 + 0.5 * d.level);
    this.bowX = this.s * (0.5 + 0.36 * Math.sin(this.bowT * 0.83));
    this.bowY = this.s * (0.5 + 0.34 * Math.sin(this.bowT * 1.27 + 1.1));

    // --- grains ---------------------------------------------------------
    // Stiff and heavily overdamped. A soft pull looks like fog: grains hover
    // in a band either side of the line instead of piling onto it and the
    // figure never resolves. The line has to be a trap.
    // ζ = (1/tau) / 2√stiff. Below 1 the grains ring across the line instead
    // of stopping on it, and every nodal curve grows a perpendicular comb of
    // overshoot streaks. Keep tau under 1/(2√stiff) ≈ 0.034 and the figure
    // resolves; let it rise a little with level so loud passages stay loose.
    const damp = Math.exp(-dt / (0.03 + 0.03 * d.level));
    const cool = Math.exp(-dt / 0.42);
    const stiff = 150 + 70 * (1 - d.level); // quiet music settles harder
    const flow = (10 + 90 * d.level + 70 * d.density) * slow;
    const jitter = (2 + 300 * d.hit + 70 * d.roughness) * slow;
    const f = this.field;
    const { x, y, vx, vy, hot, spin, bucket, s } = this;

    for (let i = 0; i < this.n; i++) {
      const p = f.sample(x[i], y[i]);

      // Toward the nodal line.
      vx[i] += p.dx * stiff * dt;
      vy[i] += p.dy * stiff * dt;

      // Along it. Perpendicular to the gradient, direction fixed per grain,
      // which makes a settled line look like it is running rather than dead.
      const gl = Math.hypot(p.gx, p.gy);
      if (gl > 1e-6) {
        const k = (spin[i] * flow * dt * 20) / gl;
        vx[i] += -p.gy * k;
        vy[i] += p.gx * k;
      }

      const j = jitter * (1 + 3 * hot[i]) * dt;
      vx[i] += (Math.random() - 0.5) * j;
      vy[i] += (Math.random() - 0.5) * j;

      vx[i] *= damp;
      vy[i] *= damp;
      x[i] += vx[i] * dt;
      y[i] += vy[i] * dt;

      // The rim. Grains that leave never come back on their own.
      if (x[i] < 0) { x[i] = 0; vx[i] = -vx[i] * 0.3; }
      else if (x[i] > s) { x[i] = s; vx[i] = -vx[i] * 0.3; }
      if (y[i] < 0) { y[i] = 0; vy[i] = -vy[i] * 0.3; }
      else if (y[i] > s) { y[i] = s; vy[i] = -vy[i] * 0.3; }

      hot[i] *= cool;

      const speed = Math.abs(vx[i]) + Math.abs(vy[i]);
      const e = clamp(hot[i] * 0.75 + speed * 0.0026, 0, 0.999);
      bucket[i] = (e * BUCKETS) | 0;
    }

    for (let i = this.rings.length - 1; i >= 0; i--) {
      const r = this.rings[i];
      r.r += r.v * dt;
      r.v *= Math.exp(-dt / 0.34);
      r.a *= Math.exp(-dt / 0.3);
      if (r.a < 0.006) this.rings.splice(i, 1);
    }

    this.level = d.level;
  }

  render() {
    const l = this.lctx;
    const lvl = this.level;

    // Trails: louder holds longer, so a busy passage smears into ribbons and
    // a quiet one stays crisp.
    l.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    l.globalCompositeOperation = 'destination-out';
    l.fillStyle = `rgba(0,0,0,${(0.2 - 0.11 * lvl).toFixed(4)})`;
    l.fillRect(0, 0, this.w, this.h);

    l.globalCompositeOperation = 'lighter';
    l.translate(this.ox, this.oy);

    for (const r of this.rings) {
      l.strokeStyle = `hsla(${this.hue.toFixed(0)},${(this.sat * 60 + 20) | 0}%,74%,${r.a.toFixed(3)})`;
      l.lineWidth = 1.2;
      l.beginPath();
      l.arc(r.x, r.y, r.r, 0, Math.PI * 2);
      l.stroke();
    }

    const { x, y, bucket, n } = this;
    const sat = 25 + this.sat * 70;
    for (let b = 0; b < BUCKETS; b++) {
      const t = b / (BUCKETS - 1);
      // Hot grains desaturate toward white — struck salt catches the light,
      // it does not change colour. Settled grains are deliberately faint: a
      // bright line is meant to be earned by a thousand of them landing on
      // the same pixel, not by each one shouting.
      l.fillStyle = `hsla(${this.hue.toFixed(0)},${(sat * (1 - 0.7 * t)) | 0}%,${(58 + 40 * t) | 0}%,${(0.38 + 0.62 * t * t).toFixed(3)})`;
      const size = b >= BUCKETS - 1 ? 2 : b >= BUCKETS - 3 ? 1.4 : 1;
      l.beginPath();
      for (let i = 0; i < n; i++) {
        if (bucket[i] !== b) continue;
        l.rect(x[i], y[i], size, size);
      }
      l.fill();
    }

    // --- composite -------------------------------------------------------
    const c = this.ctx;
    c.globalCompositeOperation = 'source-over';
    c.globalAlpha = 1;
    c.fillStyle = '#05060a';
    c.fillRect(0, 0, this.w, this.h);

    c.save();
    c.translate(this.ox, this.oy);
    c.fillStyle = this.faceFill;
    c.fillRect(0, 0, this.s, this.s);

    // A wash of the current pitch colour where the bow is working, and a
    // brass hairline for the rim. Between them the plate stays a lit object
    // even in the seconds when the salt is thin.
    if (lvl > 0.02) {
      const g = c.createRadialGradient(this.bowX, this.bowY, 0, this.bowX, this.bowY, this.s * 0.6);
      g.addColorStop(0, `hsla(${this.hue.toFixed(0)},70%,52%,${(0.13 * lvl).toFixed(3)})`);
      g.addColorStop(1, 'hsla(0,0%,0%,0)');
      c.fillStyle = g;
      c.fillRect(0, 0, this.s, this.s);
    }

    c.strokeStyle = `hsla(${this.hue.toFixed(0)},${(30 + this.sat * 45) | 0}%,58%,${(0.14 + 0.2 * lvl).toFixed(3)})`;
    c.lineWidth = 1;
    c.strokeRect(0.5, 0.5, this.s - 1, this.s - 1);
    c.restore();

    c.drawImage(this.layer, 0, 0, this.w, this.h);

    // Bloom on the cheap: downsample the grain layer and add it back big. Two
    // drawImage calls buy the glow a blur pass would charge for.
    const sc = this.sctx;
    sc.globalCompositeOperation = 'copy';
    sc.drawImage(this.layer, 0, 0, this.small.width, this.small.height);
    c.globalCompositeOperation = 'lighter';
    c.globalAlpha = 0.4 + 0.25 * lvl;
    c.drawImage(this.small, 0, 0, this.w, this.h);
    c.globalAlpha = 1;
    c.globalCompositeOperation = 'source-over';
  }
}
