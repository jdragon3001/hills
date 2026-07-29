/**
 * Pure, side-effect-free DSP helpers.
 *
 * Everything here takes plain arrays/typed arrays and returns numbers, so it
 * runs identically in Node (see test/dsp.test.js) and in the browser.
 *
 * Convention: `mag` is a linear magnitude spectrum (Float32Array, bin 0 = DC).
 * `db` is a decibel spectrum as produced by AnalyserNode.getFloatFrequencyData.
 */

export const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
export const lerp = (a, b, t) => a + (b - a) * t;
export const smoothstep = (e0, e1, x) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};

/**
 * Frame-rate independent exponential smoothing.
 *
 * The naive `a = lerp(a, b, 0.1)` converges at a speed that depends on how
 * often you call it, so the same code feels different at 60fps and 144fps.
 * Using `1 - exp(-dt/tau)` makes `tau` a real time constant in seconds: after
 * `tau` seconds the value has covered ~63% of the distance to the target.
 */
export const smoothCoef = (dt, tau) => (tau <= 0 ? 1 : 1 - Math.exp(-dt / tau));

/** dB -> linear amplitude. AnalyserNode hands us dBFS. */
export const dbToLin = (db) => Math.pow(10, db / 20);

/**
 * Convert a dB spectrum into linear magnitudes, flooring at `floorDb` so that
 * digital silence (-Infinity) doesn't poison the arithmetic.
 */
export function dbSpectrumToLinear(db, out, floorDb = -100) {
  for (let i = 0; i < db.length; i++) {
    const v = db[i];
    out[i] = v <= floorDb || !Number.isFinite(v) ? 0 : dbToLin(v);
  }
  return out;
}

/** Hz of the centre of FFT bin `i`. */
export const binToHz = (i, sampleRate, fftSize) => (i * sampleRate) / fftSize;
/** Nearest bin index for a frequency, clamped into range. */
export const hzToBin = (hz, sampleRate, fftSize, nBins) =>
  clamp(Math.round((hz * fftSize) / sampleRate), 0, nBins - 1) | 0;

/** Sum of magnitudes over [loBin, hiBin). Returns mean, so band width doesn't bias it. */
export function bandEnergy(mag, loBin, hiBin) {
  let sum = 0;
  const n = Math.max(1, hiBin - loBin);
  for (let i = loBin; i < hiBin; i++) sum += mag[i];
  return sum / n;
}

/**
 * Spectral flux: the standard onset detection function.
 *
 * Half-wave rectified (only *increases* in energy count, because an onset is
 * energy appearing, not disappearing) and L1-summed. Computed on magnitudes
 * rather than power because L1-on-magnitude is empirically the better ODF
 * (Dixon 2006, "Onset Detection Revisited").
 */
export function spectralFlux(mag, prevMag, loBin = 0, hiBin = mag.length) {
  let flux = 0;
  for (let i = loBin; i < hiBin; i++) {
    const d = mag[i] - prevMag[i];
    if (d > 0) flux += d;
  }
  return flux / Math.max(1, hiBin - loBin);
}

/**
 * Spectral centroid in Hz — the "brightness" / centre of mass of the spectrum.
 * Returns 0 for a silent frame instead of NaN.
 */
export function spectralCentroid(mag, sampleRate, fftSize) {
  let num = 0;
  let den = 0;
  for (let i = 0; i < mag.length; i++) {
    num += i * mag[i];
    den += mag[i];
  }
  if (den <= 1e-9) return 0;
  return ((num / den) * sampleRate) / fftSize;
}

/**
 * Spectral flatness (Wiener entropy): geometric mean / arithmetic mean.
 * ~1 for white noise (cymbals, distortion, breath), ~0 for a pure tone.
 * Computed in the log domain to avoid the geometric-mean underflowing to 0.
 */
export function spectralFlatness(mag, loBin = 1, hiBin = mag.length) {
  const n = Math.max(1, hiBin - loBin);
  let logSum = 0;
  let sum = 0;
  const eps = 1e-10;
  for (let i = loBin; i < hiBin; i++) {
    const v = mag[i] + eps;
    logSum += Math.log(v);
    sum += v;
  }
  const geo = Math.exp(logSum / n);
  const arith = sum / n;
  return arith <= 0 ? 0 : clamp(geo / arith, 0, 1);
}

/**
 * Spectral crest: peak / mean. High when a few bins dominate (a clear pitched
 * note), low when energy is spread out (a dense wall of sound).
 */
export function spectralCrest(mag, loBin = 1, hiBin = mag.length) {
  let peak = 0;
  let sum = 0;
  const n = Math.max(1, hiBin - loBin);
  for (let i = loBin; i < hiBin; i++) {
    if (mag[i] > peak) peak = mag[i];
    sum += mag[i];
  }
  const mean = sum / n;
  return mean <= 1e-9 ? 0 : peak / mean;
}

/**
 * Count of spectral peaks above a local threshold — a cheap proxy for "how
 * many distinct things are sounding at once". A solo voice gives a handful of
 * harmonic peaks; a full mix gives many.
 *
 * A bin is a peak if it exceeds both neighbours and sits `ratio`x above the
 * local mean of a +/-`half` window.
 */
export function countSpectralPeaks(mag, loBin, hiBin, ratio = 1.6, half = 6) {
  let count = 0;
  const end = Math.min(hiBin, mag.length - 1);
  for (let i = Math.max(1, loBin); i < end; i++) {
    const v = mag[i];
    if (v <= mag[i - 1] || v < mag[i + 1]) continue;
    let sum = 0;
    let n = 0;
    const a = Math.max(0, i - half);
    const b = Math.min(mag.length, i + half + 1);
    for (let j = a; j < b; j++) {
      sum += mag[j];
      n++;
    }
    const local = sum / n;
    if (local > 1e-9 && v > local * ratio) count++;
  }
  return count;
}

/**
 * Chroma / pitch-class profile: fold the spectrum onto the 12 semitones.
 * `binHz` is precomputed per-bin frequency. Bins below ~55Hz and above ~5kHz
 * are ignored — outside that range the mapping is unreliable.
 */
export function chroma(mag, binHz, out, loHz = 55, hiHz = 5000) {
  out.fill(0);
  for (let i = 1; i < mag.length; i++) {
    const f = binHz[i];
    if (f < loHz || f > hiHz) continue;
    // MIDI note number; 69 = A4 = 440Hz.
    const midi = 69 + 12 * Math.log2(f / 440);
    const pc = ((Math.round(midi) % 12) + 12) % 12;
    out[pc] += mag[i];
  }
  let max = 0;
  for (let i = 0; i < 12; i++) if (out[i] > max) max = out[i];
  if (max > 1e-9) for (let i = 0; i < 12; i++) out[i] /= max;
  return out;
}

/**
 * Cosine distance between two vectors, in [0, 1]. Used on chroma / band
 * vectors to detect "the music changed character" (structural novelty).
 */
export function cosineDistance(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na <= 1e-12 || nb <= 1e-12) return 0;
  return clamp(1 - dot / (Math.sqrt(na) * Math.sqrt(nb)), 0, 1);
}

/** Median of a numeric array. Copies, so the input is untouched. */
export function median(values) {
  if (values.length === 0) return 0;
  const s = Float64Array.from(values).sort();
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) * 0.5;
}

/**
 * An attack/release envelope follower.
 *
 * Fast attack + slow release is what makes audio-reactive visuals feel
 * punchy: the value snaps up on a transient and eases back down, so the eye
 * catches the hit and then sees it decay.
 */
export class Envelope {
  constructor(attack = 0.01, release = 0.25, value = 0) {
    this.attack = attack;
    this.release = release;
    this.value = value;
  }
  push(target, dt) {
    const tau = target > this.value ? this.attack : this.release;
    this.value += (target - this.value) * smoothCoef(dt, tau);
    return this.value;
  }
}

/**
 * Adaptive normaliser.
 *
 * Tracks a slowly-decaying running floor and ceiling so that a quiet acoustic
 * track and a brickwalled loud one both end up using the full 0..1 range.
 * The bounds decay towards each other so a single loud transient doesn't
 * permanently squash everything after it.
 */
export class AutoRange {
  constructor({ decay = 8, minSpan = 1e-4, lo = Infinity, hi = -Infinity } = {}) {
    this.decay = decay; // seconds for the bounds to relax
    this.minSpan = minSpan;
    this.lo = lo;
    this.hi = hi;
  }
  norm(x, dt) {
    if (!Number.isFinite(x)) return 0;
    if (!Number.isFinite(this.lo) || !Number.isFinite(this.hi)) {
      this.lo = x;
      this.hi = x + this.minSpan;
      return 0;
    }
    if (x < this.lo) this.lo = x;
    if (x > this.hi) this.hi = x;
    // Relax the envelope inwards so old extremes fade out.
    const k = smoothCoef(dt, this.decay);
    const mid = (this.lo + this.hi) * 0.5;
    this.lo = lerp(this.lo, mid, k);
    this.hi = lerp(this.hi, mid, k);
    const span = Math.max(this.minSpan, this.hi - this.lo);
    return clamp((x - this.lo) / span, 0, 1);
  }
}

/**
 * Onset detector over an onset-detection-function stream.
 *
 * Peak-picking with an adaptive threshold: an ODF sample is an onset if it is
 * a local maximum AND exceeds `median(window) * mult + delta`. The median is
 * robust to the ODF's own spikes in a way a mean isn't. A minimum
 * inter-onset interval suppresses the double-triggers you get on a single
 * drum hit's decay.
 */
export class OnsetDetector {
  constructor({ window = 24, mult = 1.6, delta = 1e-4, minInterval = 0.06 } = {}) {
    this.hist = new Float64Array(window);
    this.n = 0;
    this.mult = mult;
    this.delta = delta;
    this.minInterval = minInterval;
    this.sinceLast = Infinity;
    this.prev = 0;
    this.prev2 = 0;
    this.threshold = 0;
  }
  /** Returns the strength of the onset (>0) or 0 if this frame isn't one. */
  push(odf, dt) {
    this.sinceLast += dt;
    const w = this.hist;
    w[this.n % w.length] = odf;
    this.n++;
    const filled = Math.min(this.n, w.length);
    const med = median(w.subarray(0, filled));
    this.threshold = med * this.mult + this.delta;

    // Test the previous sample so we can require a true local maximum.
    const isPeak = this.prev > this.prev2 && this.prev >= odf;
    const hit =
      filled >= 4 &&
      isPeak &&
      this.prev > this.threshold &&
      this.sinceLast >= this.minInterval;

    const strength = hit ? this.prev - this.threshold : 0;
    if (hit) this.sinceLast = 0;

    this.prev2 = this.prev;
    this.prev = odf;
    return strength;
  }
}

/**
 * Tempo estimate by autocorrelating a resampled onset envelope.
 *
 * Cheap enough to run a few times a second. Searches 60..180 BPM, which is
 * where the vast majority of popular music lives, and folds octave errors
 * (a 70 BPM track often autocorrelates strongest at 140).
 */
export class TempoTracker {
  constructor({ rate = 50, seconds = 6, minBpm = 60, maxBpm = 180 } = {}) {
    this.rate = rate;
    this.size = Math.round(rate * seconds);
    this.buf = new Float64Array(this.size);
    this.w = 0;
    this.filled = 0;
    this.minLag = Math.floor((60 / maxBpm) * rate);
    this.maxLag = Math.ceil((60 / minBpm) * rate);
    this.bpm = 0;
    this.confidence = 0;
    this._acc = 0;
    this._peak = 0;
  }
  /** Feed the (already smoothed) onset function at an arbitrary rate. */
  push(odf, dt) {
    this._peak = Math.max(this._peak, odf);
    this._acc += dt;
    const step = 1 / this.rate;
    while (this._acc >= step) {
      this._acc -= step;
      this.buf[this.w % this.size] = this._peak;
      this.w++;
      this.filled = Math.min(this.filled, this.size);
      if (this.filled < this.size) this.filled++;
      this._peak = 0;
    }
  }
  /** Recompute the estimate. Call at ~2Hz, not per frame. */
  estimate() {
    if (this.filled < this.size) return this.bpm;
    // Linearise the ring buffer, oldest first.
    const n = this.size;
    const x = new Float64Array(n);
    for (let i = 0; i < n; i++) x[i] = this.buf[(this.w + i) % n];
    let mean = 0;
    for (let i = 0; i < n; i++) mean += x[i];
    mean /= n;
    for (let i = 0; i < n; i++) x[i] -= mean;

    let energy = 0;
    for (let i = 0; i < n; i++) energy += x[i] * x[i];
    if (energy <= 1e-12) return this.bpm;

    // Biased autocorrelation (divide by n, not by the overlap length). The
    // biased estimator tapers with lag, which is what we want: it stops the
    // sparse tail of long lags from looking artificially strong.
    const acf = new Float64Array(this.maxLag + 1);
    let best = 0;
    let bestLag = 0;
    for (let lag = this.minLag; lag <= this.maxLag; lag++) {
      let sum = 0;
      for (let i = lag; i < n; i++) sum += x[i] * x[i - lag];
      const r = sum / n;
      acf[lag] = r;
      if (r > best) {
        best = r;
        bestLag = lag;
      }
    }
    if (bestLag === 0 || best <= 0) return this.bpm;

    // Octave correction. A 120 BPM track correlates strongly at both 0.5s and
    // 1.0s; without this we'd happily report 60. Prefer the faster reading
    // whenever the sub-multiple's peak is nearly as strong.
    for (const k of [3, 2]) {
      const lag = Math.round(bestLag / k);
      if (lag < this.minLag) continue;
      // Peak-pick over +/-1 bin, since bestLag/k rarely lands exactly.
      let sub = 0;
      for (let d = -1; d <= 1; d++) {
        const l = lag + d;
        if (l >= this.minLag && l <= this.maxLag && acf[l] > sub) sub = acf[l];
      }
      if (sub > best * 0.72) {
        bestLag = lag;
        best = sub;
        break;
      }
    }

    const bpm = (60 * this.rate) / bestLag;
    this.confidence = clamp(best / (energy / n), 0, 1);
    // Smooth so the number doesn't jitter between adjacent lags.
    this.bpm = this.bpm > 0 ? lerp(this.bpm, bpm, 0.35) : bpm;
    return this.bpm;
  }
}
