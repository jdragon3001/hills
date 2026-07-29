/**
 * Minimal radix-2 FFT + a stand-in for AnalyserNode, so the analysis chain can
 * be exercised in Node against a known signal.
 *
 * It reproduces the spec'd AnalyserNode pipeline: Blackman window, 1/N-scaled
 * DFT, one-pole temporal smoothing on the linear magnitude, then 20*log10.
 * Getting this right matters — if the fake and the browser disagree, the test
 * validates nothing.
 */

/** In-place iterative Cooley-Tukey. `re`/`im` length must be a power of two. */
export function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k];
        const ui = im[i + k];
        const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr;
        im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr;
        im[i + k + len / 2] = ui - vi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

/** Blackman window, exactly as the Web Audio spec defines it (alpha = 0.16). */
export function blackman(n) {
  const w = new Float64Array(n);
  const a0 = 0.42;
  const a1 = 0.5;
  const a2 = 0.08;
  for (let i = 0; i < n; i++) {
    w[i] = a0 - a1 * Math.cos((2 * Math.PI * i) / n) + a2 * Math.cos((4 * Math.PI * i) / n);
  }
  return w;
}

/**
 * Enough of an AnalyserNode for src/audio/analysis.js. Reads from a mono
 * Float32Array of samples; `seek(seconds)` positions the analysis window.
 */
export class FakeAnalyser {
  constructor(samples, sampleRate, fftSize = 2048, smoothingTimeConstant = 0) {
    this.samples = samples;
    this.fftSize = fftSize;
    this.frequencyBinCount = fftSize / 2;
    this.context = { sampleRate };
    this.minDecibels = -100;
    this.maxDecibels = -12;
    this.smoothingTimeConstant = smoothingTimeConstant;
    this._win = blackman(fftSize);
    this._re = new Float64Array(fftSize);
    this._im = new Float64Array(fftSize);
    this._smooth = new Float64Array(fftSize / 2);
    this._pos = 0;
  }

  seek(seconds) {
    this._pos = Math.max(0, Math.round(seconds * this.context.sampleRate) - this.fftSize);
  }

  getFloatFrequencyData(out) {
    const n = this.fftSize;
    const s = this.samples;
    for (let i = 0; i < n; i++) {
      const idx = this._pos + i;
      this._re[i] = (idx < s.length ? s[idx] : 0) * this._win[i];
      this._im[i] = 0;
    }
    fft(this._re, this._im);
    const tau = this.smoothingTimeConstant;
    for (let k = 0; k < n / 2; k++) {
      // The spec's DFT carries a 1/N factor.
      const mag = Math.hypot(this._re[k], this._im[k]) / n;
      this._smooth[k] = tau * this._smooth[k] + (1 - tau) * mag;
      out[k] = this._smooth[k] > 0 ? 20 * Math.log10(this._smooth[k]) : -Infinity;
    }
  }
}

/** Read a 16-bit mono PCM WAV into a Float32Array. */
export function readWav(buf) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('not a RIFF/WAVE file');
  }
  let off = 12;
  let fmt = null;
  let data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      fmt = {
        channels: buf.readUInt16LE(off + 10),
        sampleRate: buf.readUInt32LE(off + 12),
        bits: buf.readUInt16LE(off + 22),
      };
    } else if (id === 'data') {
      data = { off: off + 8, size };
    }
    off += 8 + size + (size % 2);
  }
  if (!fmt || !data) throw new Error('missing fmt or data chunk');
  if (fmt.bits !== 16) throw new Error(`expected 16-bit, got ${fmt.bits}`);
  const frames = Math.floor(data.size / 2 / fmt.channels);
  const outArr = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    // Down-mix to mono, which is what AnalyserNode does anyway.
    let acc = 0;
    for (let c = 0; c < fmt.channels; c++) {
      acc += buf.readInt16LE(data.off + (i * fmt.channels + c) * 2) / 32768;
    }
    outArr[i] = acc / fmt.channels;
  }
  return { samples: outArr, sampleRate: fmt.sampleRate };
}
