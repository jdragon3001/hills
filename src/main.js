import { Plate } from './plate.js';
import { AudioSource, InputKind } from './audio/source.js';
import { Analysis, BANDS } from './audio/analysis.js';
import { buildUI } from './ui.js';

const TAU = Math.PI * 2;
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

const plate = new Plate(document.getElementById('stage'));
const source = new AudioSource();

/** @type {Analysis|null} */
let analysis = null;

const ui = buildUI({
  onFile: async (file) => {
    await source.useFile(file);
    ready(file.name);
  },
  onSystem: async () => {
    const ok = await source.useSystemAudio();
    if (ok) ready('System / tab audio');
    return ok;
  },
  onDevice: async (id, label) => {
    await source.useDevice(id, label);
    ready(label);
  },
  onMic: async () => {
    await source.useDevice(null, 'Microphone');
    ready('Microphone');
  },
  onToggle: () => source.togglePlay(),
  onSeek: (f) => source.seek(f),
  listInputs: () => source.listInputs(),
  source,
});

function ready(label) {
  analysis = new Analysis(source.analyser);
  ui.started(label, source.kind === InputKind.FILE, source.el);
}

source.onended = () => ui.ended();

// ------------------------------------------------------------------ colour

/**
 * Hue from the chroma vector, read around the circle of fifths rather than
 * the chromatic circle: neighbouring hues then mean neighbouring keys, so a
 * ii–V–I shifts the colour a little and a key change shifts it a lot.
 *
 * Saturation is the length of the resultant — how much of the energy agrees
 * on a tonal centre. A chord is coloured; a cymbal wash is white salt.
 */
const FIFTHS = new Float32Array(24);
for (let pc = 0; pc < 12; pc++) {
  const ang = (((pc * 7) % 12) / 12) * TAU;
  FIFTHS[pc * 2] = Math.cos(ang);
  FIFTHS[pc * 2 + 1] = Math.sin(ang);
}
/** Where C lands. Amber, because the plate is brass. */
const HUE_C = 42;

function chromaColour(chroma, out) {
  let sx = 0;
  let sy = 0;
  let tot = 0;
  for (let pc = 0; pc < 12; pc++) {
    const w = chroma[pc];
    sx += w * FIFTHS[pc * 2];
    sy += w * FIFTHS[pc * 2 + 1];
    tot += w;
  }
  if (tot < 1e-9) return;
  let h = Math.atan2(sy, sx) / TAU;
  if (h < 0) h += 1;
  out.hue = (h * 360 + HUE_C) % 360;
  out.sat = clamp((Math.hypot(sx, sy) / tot) * 1.9, 0, 1);
}

// ------------------------------------------------------------------- drive

const drive = {
  level: 0,
  hit: 0,
  bands: new Float32Array(4),
  brightness: 0.4,
  roughness: 0.3,
  tonality: 0.4,
  density: 0.3,
  hue: HUE_C,
  sat: 0.22,
};

let prevOnset = 0;
let idleT = 0;
let idleNext = 1.4;

function readAudio(a) {
  drive.level = a.level;
  drive.hit = a.onset;
  drive.bands.set(a.bands);
  drive.brightness = a.brightness;
  drive.roughness = a.roughness;
  drive.tonality = a.tonality;
  drive.density = a.density;
  chromaColour(a.chromaNow, drive);

  // Rising edge of the onset envelope, which Analysis snaps to 1 and then
  // lets fall. Weighted by the bass so a kick lands heavier than a hi-hat.
  if (a.onset > prevOnset + 0.05) {
    plate.strike(a.onset * (0.35 + 0.75 * a.bands[0]));
  }
  prevOnset = a.onset;
}

/** No audio yet: keep the plate breathing so the opening screen is alive. */
function readIdle(dt) {
  idleT += dt;
  const s = Math.sin(idleT * 0.21);
  drive.level = 0.16 + 0.06 * s;
  drive.hit *= Math.exp(-dt / 0.3);
  drive.bands[0] = 0.3 + 0.16 * Math.sin(idleT * 0.17);
  drive.bands[1] = 0.24 + 0.1 * Math.sin(idleT * 0.13 + 2);
  drive.bands[2] = 0.2 + 0.09 * Math.sin(idleT * 0.11 + 4);
  drive.bands[3] = 0.16 + 0.08 * Math.sin(idleT * 0.19 + 1);
  drive.brightness = 0.36;
  drive.roughness = 0.2;
  drive.density = 0.22;
  drive.hue = HUE_C + 14 * s;
  drive.sat = 0.3;

  if (idleT > idleNext) {
    idleNext = idleT + 3.2 + Math.random() * 2.6;
    drive.hit = 0.4;
    plate.strike(0.32);
  }
}

// --------------------------------------------------------------- main loop

let last = performance.now();
let acc = 0;
let frames = 0;
let fps = 60;
let slowFor = 0;

function adaptQuality(dt) {
  if (fps >= 45 || plate.n <= 4000) {
    slowFor = 0;
    return;
  }
  slowFor += dt;
  if (slowFor > 2.5) {
    slowFor = 0;
    plate.setCount(plate.n * 0.72);
    console.info(`salt: down to ${plate.n} grains to hold frame rate`);
  }
}

function step(dt) {
  const live = analysis && source.playing;
  if (live) {
    analysis.update(dt);
    readAudio(analysis);
  } else {
    readIdle(dt);
  }
  plate.update(dt, drive);
  plate.render();
  ui.tick(analysis, live, fps);
}

function frame(now) {
  requestAnimationFrame(frame);
  // A backgrounded tab hands back a multi-second delta; uncapped it would
  // integrate every grain straight off the plate.
  const dt = Math.min((now - last) / 1000, 0.05);
  last = now;

  frames++;
  acc += dt;
  if (acc > 0.5) {
    fps = frames / acc;
    frames = 0;
    acc = 0;
  }

  adaptQuality(dt);
  step(dt);
}

requestAnimationFrame(frame);

// Console handle for tuning.
window.salt = {
  plate,
  field: plate.field,
  source,
  drive,
  BANDS,
  step,
  get analysis() {
    return analysis;
  },
};
