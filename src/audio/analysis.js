/**
 * Turns an AnalyserNode into a small bundle of musical parameters the
 * terrain can be driven from.
 *
 * The design goal is not "show me the spectrum" — it's to answer three
 * questions every frame:
 *
 *   - How LOUD is it?                       -> level
 *   - How MUCH is going on?                 -> density
 *   - WHICH parts of the spectrum are busy? -> bands[]
 *
 * plus the punctuation (onsets, beat) and a slow "has the song changed
 * character" signal (novelty).
 */

import {
  clamp,
  lerp,
  dbSpectrumToLinear,
  binToHz,
  hzToBin,
  bandEnergy,
  spectralFlux,
  spectralCentroid,
  spectralFlatness,
  spectralCrest,
  countSpectralPeaks,
  chroma,
  cosineDistance,
  smoothCoef,
  Envelope,
  AutoRange,
  OnsetDetector,
  TempoTracker,
} from './dsp.js';

/**
 * Four bands, each of which drives one octave of terrain detail.
 * Low band -> big slow hills, high band -> fine bumps. The edges are
 * roughly one and a half octaves apart, which keeps them perceptually
 * distinct without leaving gaps.
 */
export const BANDS = [
  { name: 'bass', lo: 30, hi: 120 },
  { name: 'lowmid', lo: 120, hi: 450 },
  { name: 'mid', lo: 450, hi: 1600 },
  { name: 'high', lo: 1600, hi: 14000 },
];

export const N_BANDS = BANDS.length;

/**
 * Absolute scales for the two density inputs that have a real-world meaning.
 * Measured on the fixture: a solo line sits around 3-4 spectral peaks, a full
 * mix with drums, bass, chords and a top line runs 20-40.
 */
const PEAKS_FLOOR = 3;
const PEAKS_FULL = 26;
/** Onsets per second at which the music counts as maximally busy. */
const RATE_FULL = 6;

export class Analysis {
  constructor(analyser) {
    this.analyser = analyser;
    const n = analyser.frequencyBinCount;
    this.n = n;

    this.db = new Float32Array(n);
    this.mag = new Float32Array(n);
    this.prevMag = new Float32Array(n);
    this.binHz = new Float32Array(n);
    this.chromaNow = new Float32Array(12);
    this.chromaRef = new Float32Array(12);

    this.bandBins = [];
    this.bands = new Float32Array(N_BANDS);
    this.bandEnv = [];
    this.bandRange = [];
    for (let i = 0; i < N_BANDS; i++) {
      // Higher bands are quieter and spikier; give them a touch more release
      // so cymbals don't strobe.
      this.bandEnv.push(new Envelope(0.02, 0.16 + i * 0.05));
      this.bandRange.push(new AutoRange({ decay: 14 }));
    }

    // --- scalar features -------------------------------------------------
    this.level = 0;
    this.density = 0;
    this.brightness = 0;
    this.roughness = 0;
    this.tonality = 0;
    this.onset = 0;
    this.onsetRate = 0;
    this.novelty = 0;
    this._novelty = 0;
    this.bpm = 0;
    this.beatConfidence = 0;
    this.flux = 0;
    this.silent = true;

    this.levelEnv = new Envelope(0.02, 0.35);
    this.onsetEnv = new Envelope(0.005, 0.22);
    this.fluxEnv = new Envelope(0.01, 0.09);
    this.densitySmooth = 0;
    this.brightSmooth = 0;
    this.roughSmooth = 0;

    this.levelRange = new AutoRange({ decay: 20 });
    this.fluxRange = new AutoRange({ decay: 10 });
    this.centroidRange = new AutoRange({ decay: 22 });

    this.onsets = new OnsetDetector({
      window: 30,
      mult: 1.55,
      delta: 2e-4,
      minInterval: 0.055,
    });
    this.tempo = new TempoTracker({ rate: 50, seconds: 6 });

    this._onsetTimes = [];
    this._tempoClock = 0;
    this._chromaClock = 0;
    this._configure();
  }

  /** (Re)compute bin lookups. Call if the sample rate or fftSize changes. */
  _configure() {
    const sr = this.analyser.context.sampleRate;
    const fft = this.analyser.fftSize;
    this.sampleRate = sr;
    this.fftSize = fft;
    for (let i = 0; i < this.n; i++) this.binHz[i] = binToHz(i, sr, fft);
    this.bandBins = BANDS.map((b) => [
      hzToBin(b.lo, sr, fft, this.n),
      Math.max(hzToBin(b.lo, sr, fft, this.n) + 1, hzToBin(b.hi, sr, fft, this.n)),
    ]);
    // Flux is computed over 60Hz..10kHz. Below that is rumble/DC, above it is
    // mostly hiss, and both add noise to the onset function.
    this.fluxLo = hzToBin(60, sr, fft, this.n);
    this.fluxHi = hzToBin(10000, sr, fft, this.n);
  }

  /** Pull one frame of spectrum and update every feature. `dt` in seconds. */
  update(dt) {
    if (this.analyser.fftSize !== this.fftSize) this._configure();
    const a = this.analyser;
    a.getFloatFrequencyData(this.db);
    const mag = this.mag;
    dbSpectrumToLinear(this.db, mag, a.minDecibels);

    // --- level -----------------------------------------------------------
    let sum = 0;
    for (let i = 1; i < this.n; i++) sum += mag[i];
    const rawLevel = sum / this.n;
    this.silent = rawLevel < 1e-5;

    // --- spectral flux / onsets -----------------------------------------
    const flux = spectralFlux(mag, this.prevMag, this.fluxLo, this.fluxHi);
    this.prevMag.set(mag);
    const fluxN = this.fluxRange.norm(flux, dt);
    this.flux = this.fluxEnv.push(fluxN, dt);

    const strength = this.silent ? 0 : this.onsets.push(flux, dt);
    if (strength > 0) {
      this._onsetTimes.push(0);
      this.onsetEnv.value = 1;
    }
    // Age the onset log and drop anything older than 2s.
    for (let i = 0; i < this._onsetTimes.length; i++) this._onsetTimes[i] += dt;
    while (this._onsetTimes.length && this._onsetTimes[0] > 2) this._onsetTimes.shift();
    this.onset = this.onsetEnv.push(0, dt);
    const rate = this._onsetTimes.length / 2; // onsets per second over 2s
    this.onsetRate = lerp(this.onsetRate, rate, smoothCoef(dt, 0.5));

    // --- tempo -----------------------------------------------------------
    this.tempo.push(this.flux, dt);
    this._tempoClock += dt;
    if (this._tempoClock > 0.5) {
      this._tempoClock = 0;
      this.bpm = this.tempo.estimate();
      this.beatConfidence = this.tempo.confidence;
    }

    // --- bands -----------------------------------------------------------
    for (let i = 0; i < N_BANDS; i++) {
      const [lo, hi] = this.bandBins[i];
      const raw = bandEnergy(mag, lo, hi);
      // Normalise per band *before* the envelope: bands differ by 40dB+ in a
      // typical mix, so a shared scale would leave the top two bands flat.
      const norm = this.bandRange[i].norm(Math.sqrt(raw), dt);
      this.bands[i] = this.bandEnv[i].push(this.silent ? 0 : norm, dt);
    }

    // --- timbre ----------------------------------------------------------
    const centroid = spectralCentroid(mag, this.sampleRate, this.fftSize);
    const flat = spectralFlatness(mag, 2, this.n);
    const crest = spectralCrest(mag, 2, this.n);
    const peaks = countSpectralPeaks(mag, this.fluxLo, this.fluxHi, 1.7, 6);

    const centroidN = this.centroidRange.norm(Math.log2(1 + centroid), dt);
    // Onset rate and peak count are deliberately NOT adaptively normalised.
    // Both have an absolute musical meaning — "events per second" and "how
    // many partials are sounding" — so a fixed scale is the honest one. Run
    // them through the adaptive normaliser instead and a sparse intro
    // immediately rescales itself to look maximally busy, which is exactly the
    // AGC failure that makes every song look the same.
    const peaksN = clamp((peaks - PEAKS_FLOOR) / (PEAKS_FULL - PEAKS_FLOOR), 0, 1);
    const rateN = clamp(this.onsetRate / RATE_FULL, 0, 1);

    this.brightSmooth = lerp(this.brightSmooth, centroidN, smoothCoef(dt, 0.30));
    this.roughSmooth = lerp(this.roughSmooth, clamp(flat * 3, 0, 1), smoothCoef(dt, 0.45));
    this.brightness = this.brightSmooth;
    this.roughness = this.roughSmooth;
    // Crest is high when a few partials dominate — a clear, exposed note.
    this.tonality = clamp(Math.log2(1 + crest) / 6, 0, 1);

    // --- density: "how many things are going on" -------------------------
    // Three independent views of busy-ness, so no single one can dominate:
    //   how often events happen, how many partials are sounding, and how
    //   much of the spectrum is occupied at once.
    let occupied = 0;
    for (let i = 0; i < N_BANDS; i++) if (this.bands[i] > 0.25) occupied++;
    const spread = occupied / N_BANDS;
    const rawDensity = 0.44 * rateN + 0.36 * peaksN + 0.20 * spread;
    // Deliberately slow: the hill count should follow the *section*, not the
    // bar. Rising is quicker than falling so a drop reads as a real change.
    // Modest, because the score strip now does the heavy smoothing in SPACE
    // rather than in time. Smoothing hard here as well would just stack into a
    // multi-second lag between what you hear and what the ground does.
    const tau = rawDensity > this.densitySmooth ? 0.7 : 1.3;
    this.densitySmooth = lerp(this.densitySmooth, rawDensity, smoothCoef(dt, tau));
    this.density = this.silent ? lerp(this.density, 0, smoothCoef(dt, 2)) : this.densitySmooth;

    // --- level (after density, so silence can zero it) -------------------
    const levelN = this.levelRange.norm(Math.sqrt(rawLevel), dt);
    this.level = this.levelEnv.push(this.silent ? 0 : levelN, dt);

    // --- novelty: has the song changed character? ------------------------
    this._chromaClock += dt;
    if (this._chromaClock >= 0.1) {
      this._chromaClock = 0;
      chroma(mag, this.binHz, this.chromaNow);
      const d = cosineDistance(this.chromaNow, this.chromaRef);
      // The reference drifts slowly, so novelty measures change against the
      // last ~8 seconds rather than against the previous frame.
      const k = smoothCoef(0.1, 8);
      for (let i = 0; i < 12; i++) {
        this.chromaRef[i] = lerp(this.chromaRef[i], this.chromaNow[i], k);
      }
      this._novelty = d;
    }
    this.novelty = lerp(this.novelty, this._novelty, smoothCoef(dt, 1.2));

    return this;
  }
}
