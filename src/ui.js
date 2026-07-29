import { BANDS } from './audio/analysis.js';

/** Everything DOM. Kept away from the render loop so main.js stays readable. */

const $ = (id) => document.getElementById(id);

const METERS = [
  ['level', (a) => a.level],
  ['density', (a) => a.density],
  ['onset', (a) => a.onset],
  ['bright', (a) => a.brightness],
  ['rough', (a) => a.roughness],
  ['novelty', (a) => a.novelty],
  ...BANDS.map((b, i) => [b.name, (a) => a.bands[i]]),
];

const fmtTime = (s) => {
  if (!Number.isFinite(s)) return '0:00';
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};

export function buildUI(handlers) {
  const dropzone = $('dropzone');
  const hud = $('hud');
  const uiRoot = $('ui');
  const tip = $('tip');
  const err = $('err');
  const devices = $('devices');
  const fileInput = $('file');
  const scrub = $('scrub');
  const scrubFill = $('scrub-fill');
  const timeEl = $('time');
  const titleEl = $('title');
  const metersEl = $('meters');

  let mediaEl = null;
  let isFile = false;
  let showMeters = false;
  let hidden = false;

  // ------------------------------------------------------------- helpers

  const fail = (e) => {
    err.hidden = false;
    err.textContent = typeof e === 'string' ? e : e?.message || String(e);
  };
  const clearErr = () => {
    err.hidden = true;
    err.textContent = '';
  };
  const guard = (fn) => async (...args) => {
    clearErr();
    try {
      await fn(...args);
    } catch (e) {
      fail(e);
      console.error(e);
    }
  };

  // ------------------------------------------------------------- sources

  $('btn-system').addEventListener(
    'click',
    guard(async () => {
      if (!navigator.mediaDevices?.getDisplayMedia) {
        fail('This browser cannot capture system audio. Use Chrome, or pick an input device.');
        return;
      }
      const ok = await handlers.onSystem();
      if (!ok) fail('Share cancelled. Pick the tab playing music and tick "Also share tab audio".');
    })
  );

  $('btn-file').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener(
    'change',
    guard(async () => {
      if (fileInput.files?.[0]) await handlers.onFile(fileInput.files[0]);
    })
  );

  $('btn-mic').addEventListener('click', guard(() => handlers.onMic()));

  $('btn-device').addEventListener(
    'click',
    guard(async () => {
      // Device labels stay blank until the page has been granted mic access
      // once, so ask first and then enumerate.
      let list = await handlers.listInputs();
      if (list.every((d) => !d.label)) {
        try {
          const s = await navigator.mediaDevices.getUserMedia({ audio: true });
          for (const t of s.getTracks()) t.stop();
          list = await handlers.listInputs();
        } catch {
          /* user said no; show whatever we have */
        }
      }
      devices.hidden = false;
      devices.innerHTML = '';
      if (!list.length) {
        devices.textContent = 'No audio inputs found.';
        return;
      }
      for (const d of list) {
        const b = document.createElement('button');
        b.className = 'btn tiny';
        b.textContent = d.label;
        b.addEventListener('click', guard(() => handlers.onDevice(d.deviceId, d.label)));
        devices.appendChild(b);
      }
      const note = document.createElement('p');
      note.className = 'hint';
      note.innerHTML =
        'For the Spotify <b>desktop app</b> on macOS, install a loopback device ' +
        '(<code>brew install --cask blackhole-2ch</code>), send your output to it ' +
        'via a Multi-Output Device, then pick it here.';
      devices.appendChild(note);
    })
  );

  // drag & drop anywhere
  const stop = (e) => {
    e.preventDefault();
    e.stopPropagation();
  };
  window.addEventListener('dragover', (e) => {
    stop(e);
    document.body.classList.add('dragging');
  });
  window.addEventListener('dragleave', (e) => {
    stop(e);
    document.body.classList.remove('dragging');
  });
  window.addEventListener(
    'drop',
    guard(async (e) => {
      stop(e);
      document.body.classList.remove('dragging');
      const f = e.dataTransfer?.files?.[0];
      if (f) await handlers.onFile(f);
    })
  );

  // ----------------------------------------------------------- transport

  $('playpause').addEventListener('click', guard(() => handlers.onToggle()));
  $('full').addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen?.();
  });

  const seekFrom = (e) => {
    const r = scrub.getBoundingClientRect();
    handlers.onSeek(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)));
  };
  scrub.addEventListener('pointerdown', (e) => {
    if (!isFile) return;
    scrub.setPointerCapture(e.pointerId);
    seekFrom(e);
  });
  scrub.addEventListener('pointermove', (e) => {
    if (isFile && scrub.hasPointerCapture?.(e.pointerId)) seekFrom(e);
  });

  // ----------------------------------------------------------- keyboard

  const setHidden = (v) => {
    hidden = v;
    uiRoot.classList.toggle('hidden', hidden);
  };

  window.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement) return;
    const k = e.key.toLowerCase();
    if (k === 'h') setHidden(!hidden);
    else if (k === 'f') $('full').click();
    else if (k === 'd') {
      showMeters = !showMeters;
      metersEl.hidden = !showMeters;
    } else if (k === ' ' && isFile) {
      e.preventDefault();
      handlers.onToggle();
    }
  });

  // Auto-hide the chrome once you stop touching it, like every good player.
  let idleTimer = null;
  const wake = () => {
    if (hidden) setHidden(false);
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (hud.hidden === false) setHidden(true);
    }, 4000);
  };
  window.addEventListener('pointermove', wake);

  // ------------------------------------------------------------- meters

  const rows = METERS.map(([name]) => {
    const row = document.createElement('div');
    row.className = 'mrow';
    row.innerHTML = `<span class="mname">${name}</span><span class="mbar"><i></i></span><span class="mval">0</span>`;
    metersEl.appendChild(row);
    return { bar: row.querySelector('i'), val: row.querySelector('.mval') };
  });
  const extra = document.createElement('div');
  extra.className = 'mextra';
  metersEl.appendChild(extra);

  // -------------------------------------------------------------- public

  let lastTime = -1;

  return {
    started(label, fileMode, el) {
      clearErr();
      isFile = fileMode;
      mediaEl = el || null;
      dropzone.classList.add('gone');
      hud.hidden = false;
      titleEl.textContent = label;
      // A live capture has no timeline to scrub or count.
      scrub.style.visibility = fileMode ? 'visible' : 'hidden';
      timeEl.style.display = fileMode ? '' : 'none';
      $('playpause').style.visibility = fileMode ? 'visible' : 'hidden';
      document.body.classList.add('playing');
      setTimeout(() => tip.classList.add('fade'), 7000);
      wake();
    },

    ended() {
      document.body.classList.remove('playing');
    },

    tick(analysis, live, fps) {
      document.body.classList.toggle('playing', !!live);

      if (isFile && mediaEl) {
        const t = mediaEl.currentTime || 0;
        if (Math.abs(t - lastTime) > 0.2) {
          lastTime = t;
          timeEl.textContent = fmtTime(t);
          const d = mediaEl.duration;
          scrubFill.style.width = Number.isFinite(d) && d > 0 ? `${(t / d) * 100}%` : '0%';
        }
      }

      if (!showMeters || !analysis) return;
      for (let i = 0; i < METERS.length; i++) {
        const v = Math.max(0, Math.min(1, METERS[i][1](analysis) || 0));
        rows[i].bar.style.width = `${(v * 100).toFixed(1)}%`;
        rows[i].val.textContent = v.toFixed(2);
      }
      extra.textContent =
        `fps ${fps.toFixed(0)}  bpm ${analysis.bpm.toFixed(0)} (${analysis.beatConfidence.toFixed(2)})\n` +
        `onsets/s ${analysis.onsetRate.toFixed(1)}`;
    },
  };
}
