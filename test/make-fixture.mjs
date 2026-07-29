/**
 * Writes public/fixture.wav — a 36-second synthetic track whose musical
 * density is known in advance, so the analysis chain can be checked against
 * ground truth instead of vibes.
 *
 *   0- 9s  sparse    one slow sine melody, no drums
 *   9-15s  building  add a bass line and a kick
 *  15-27s  dense     kick + snare + 16th hats + chords + a busy top line
 *  27-36s  sparse    back to the lone melody, fading
 *
 * Run: node test/make-fixture.mjs
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SR = 44100;
const DUR = 36;
const N = SR * DUR;
const out = new Float32Array(N);

const t = (i) => i / SR;
const env = (x, a, d) => Math.min(1, x / a) * Math.exp(-Math.max(0, x - a) / d);
let seed = 12345;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;

/** Add a decaying sine partial stack — stands in for a pitched instrument. */
function note(startS, durS, freq, amp, partials = 3) {
  const s0 = Math.floor(startS * SR);
  const s1 = Math.min(N, Math.floor((startS + durS) * SR));
  for (let i = s0; i < s1; i++) {
    const x = (i - s0) / SR;
    const e = env(x, 0.012, durS * 0.45);
    let v = 0;
    for (let p = 1; p <= partials; p++) v += Math.sin(2 * Math.PI * freq * p * x) / p;
    out[i] += v * amp * e;
  }
}

function kick(startS) {
  const s0 = Math.floor(startS * SR);
  for (let i = s0; i < Math.min(N, s0 + SR * 0.35); i++) {
    const x = (i - s0) / SR;
    // Pitch sweep 110 -> 45 Hz, the classic.
    const f = 45 + 65 * Math.exp(-x * 28);
    out[i] += Math.sin(2 * Math.PI * f * x) * 0.85 * Math.exp(-x * 9);
  }
}

function snare(startS) {
  const s0 = Math.floor(startS * SR);
  for (let i = s0; i < Math.min(N, s0 + SR * 0.22); i++) {
    const x = (i - s0) / SR;
    const e = Math.exp(-x * 22);
    out[i] += (rnd() * 0.5 + Math.sin(2 * Math.PI * 190 * x) * 0.25) * e * 0.75;
  }
}

function hat(startS, amp = 0.22) {
  const s0 = Math.floor(startS * SR);
  for (let i = s0; i < Math.min(N, s0 + SR * 0.06); i++) {
    const x = (i - s0) / SR;
    // Crude high-pass: difference of successive noise samples.
    out[i] += (rnd() - rnd()) * amp * Math.exp(-x * 90);
  }
}

const BPM = 124;
const beat = 60 / BPM;
const A = 220;
const semi = (n) => A * Math.pow(2, n / 12);
const SCALE = [0, 3, 5, 7, 10]; // minor pentatonic — always sounds intentional

// --- 0-9s and 27-36s: the lone melody -------------------------------------
for (let b = 0; b < DUR / beat; b++) {
  const s = b * beat;
  const sparse = s < 9 || s >= 27;
  if (!sparse || b % 2) continue;
  const deg = SCALE[(b * 3) % SCALE.length];
  const fade = s >= 27 ? Math.max(0, 1 - (s - 27) / 9) : 1;
  note(s, beat * 1.8, semi(deg), 0.30 * fade, 4);
}

// --- 9-15s: building ------------------------------------------------------
for (let b = Math.ceil(9 / beat); b * beat < 15; b++) {
  const s = b * beat;
  kick(s);
  note(s, beat * 0.9, semi(SCALE[(b * 2) % SCALE.length]) / 2, 0.34, 2);
  if (b % 2 === 0) note(s, beat * 1.4, semi(SCALE[(b * 3) % SCALE.length]), 0.22, 4);
}

// --- 15-27s: dense --------------------------------------------------------
for (let b = Math.ceil(15 / beat); b * beat < 27; b++) {
  const s = b * beat;
  kick(s);
  if (b % 2 === 1) snare(s);
  for (let k = 0; k < 4; k++) hat(s + (k * beat) / 4, k % 2 ? 0.13 : 0.24);
  // bass
  note(s, beat * 0.85, semi(SCALE[(b * 2) % SCALE.length]) / 2, 0.36, 2);
  // chord: three voices at once — this is what pushes the peak count up
  const root = SCALE[(b * 5) % SCALE.length];
  for (const iv of [0, 3, 7]) note(s, beat * 1.2, semi(root + iv), 0.13, 3);
  // busy top line in 8ths
  for (let k = 0; k < 2; k++) {
    note(s + (k * beat) / 2, beat * 0.35, semi(SCALE[(b * 7 + k) % SCALE.length] + 12), 0.15, 3);
  }
}

// --- normalise and write --------------------------------------------------
let peak = 0;
for (let i = 0; i < N; i++) peak = Math.max(peak, Math.abs(out[i]));
const gain = 0.89 / peak;

const bytes = 44 + N * 2;
const buf = Buffer.alloc(bytes);
buf.write('RIFF', 0);
buf.writeUInt32LE(bytes - 8, 4);
buf.write('WAVE', 8);
buf.write('fmt ', 12);
buf.writeUInt32LE(16, 16);
buf.writeUInt16LE(1, 20); // PCM
buf.writeUInt16LE(1, 22); // mono
buf.writeUInt32LE(SR, 24);
buf.writeUInt32LE(SR * 2, 28);
buf.writeUInt16LE(2, 32);
buf.writeUInt16LE(16, 34);
buf.write('data', 36);
buf.writeUInt32LE(N * 2, 40);
for (let i = 0; i < N; i++) {
  const v = Math.max(-1, Math.min(1, out[i] * gain));
  buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
}

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 'fixture.wav'), buf);
console.log(`wrote public/fixture.wav — ${DUR}s, ${(bytes / 1e6).toFixed(2)} MB, peak ${peak.toFixed(2)}`);
