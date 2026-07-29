/**
 * Audio input plumbing.
 *
 * Four ways in, all of which end up as a single AudioNode fed into the
 * analyser:
 *
 *   1. system   — getDisplayMedia with audio. On macOS Chrome this captures a
 *                 *Chrome tab's* audio (pick a tab and tick "Share tab audio").
 *                 Windows/Chrome can also share whole-system audio.
 *   2. device   — getUserMedia on a chosen input device. This is how you get
 *                 the Spotify *desktop* app on macOS: route it through a
 *                 virtual audio device (BlackHole) and select it here.
 *   3. file     — a local file via <input> or drag & drop.
 *   4. mic      — the default microphone.
 *
 * Only file playback goes to the speakers. Live captures deliberately do NOT
 * connect to destination: the sound is already coming out of your speakers,
 * and re-routing it would double it (or, with a mic, howl).
 */

export const InputKind = {
  SYSTEM: 'system',
  DEVICE: 'device',
  FILE: 'file',
  MIC: 'mic',
};

export class AudioSource {
  constructor() {
    this.ctx = null;
    this.analyser = null;
    this.gain = null;
    this.kind = null;
    this.label = '';
    this.el = null; // HTMLAudioElement, file mode only
    this.stream = null;
    this._node = null;
    this._elNode = null; // createMediaElementSource can only be called once per element
    this.onended = null;
  }

  /**
   * Lazily create the context. Must happen inside a user gesture or the
   * context starts 'suspended' and every analyser read returns silence.
   */
  ensureContext() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      // Pin the rate so every tuned constant (bin indices, onset windows,
      // tempo lags) stops depending on whether the user is on a 44.1k
      // interface or a 48k Bluetooth headset.
      try {
        this.ctx = new AC({ latencyHint: 'interactive', sampleRate: 44100 });
      } catch {
        this.ctx = new AC({ latencyHint: 'interactive' });
      }
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 2048;
      // OFF, deliberately. AnalyserNode's built-in smoothing is a one-pole
      // filter with equal attack and release applied per read, so its time
      // constant silently scales with frame rate — and it low-passes exactly
      // the transients the onset detector exists to find. All smoothing
      // happens downstream, where attack and release are separate and stated
      // in seconds.
      this.analyser.smoothingTimeConstant = 0;
      this.analyser.minDecibels = -100;
      this.analyser.maxDecibels = -12;
      this.gain = this.ctx.createGain();
      this.gain.gain.value = 1;
      this.gain.connect(this.analyser);
      // macOS suspends the context when the output device changes (plugging in
      // headphones, waking from sleep). Without this the visualizer silently
      // freezes into a flat plain and never comes back.
      this.ctx.addEventListener('statechange', () => {
        if (this.ctx?.state === 'suspended' && this.isLive) this.ctx.resume();
        this.onstate?.(this.ctx?.state);
      });
    }
    if (this.ctx.state === 'suspended') this.ctx.resume();
    return this.ctx;
  }

  get sampleRate() {
    return this.ctx ? this.ctx.sampleRate : 48000;
  }

  /** Tear down whatever is currently connected, leaving the context alive. */
  _disconnect() {
    if (this._node) {
      try {
        this._node.disconnect();
      } catch {
        /* already gone */
      }
      this._node = null;
    }
    if (this.stream) {
      for (const t of this.stream.getTracks()) t.stop();
      this.stream = null;
    }
    if (this.el && this.kind === InputKind.FILE) {
      this.el.pause();
      if (this.el.src.startsWith('blob:')) URL.revokeObjectURL(this.el.src);
    }
    this.kind = null;
  }

  /** Capture a Chrome tab / screen with audio. Resolves false if declined. */
  async useSystemAudio() {
    this.ensureContext();
    let stream;
    try {
      // Chrome requires video:true to offer the audio checkbox at all.
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { width: 1, height: 1, frameRate: 1 },
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
    } catch (err) {
      if (err && err.name === 'NotAllowedError') return false;
      throw err;
    }
    if (stream.getAudioTracks().length === 0) {
      for (const t of stream.getTracks()) t.stop();
      throw new Error(
        'No audio track. Re-pick the source and tick "Also share tab audio".'
      );
    }
    // The video track exists only to make Chrome offer audio; drop it so we
    // aren't paying to encode a screen capture we never look at.
    for (const t of stream.getVideoTracks()) {
      t.stop();
      stream.removeTrack(t);
    }
    this._attachStream(stream, InputKind.SYSTEM, 'System / tab audio');
    return true;
  }

  /**
   * List selectable audio inputs. Labels are only populated after the user
   * has granted mic permission once, so call this after a getUserMedia.
   */
  async listInputs() {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const all = await navigator.mediaDevices.enumerateDevices();
    return all
      .filter((d) => d.kind === 'audioinput')
      .map((d, i) => ({
        deviceId: d.deviceId,
        label: d.label || `Input ${i + 1}`,
      }));
  }

  /** Open a specific input device (this is the BlackHole / Loopback path). */
  async useDevice(deviceId, label = 'Input device') {
    this.ensureContext();
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        // All three of these are speech-tuned and will chew up music.
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 2,
      },
    });
    this._attachStream(
      stream,
      deviceId ? InputKind.DEVICE : InputKind.MIC,
      label
    );
    return true;
  }

  _attachStream(stream, kind, label) {
    this._disconnect();
    this.stream = stream;
    this.kind = kind;
    this.label = label;
    this._node = this.ctx.createMediaStreamSource(stream);
    // Live capture: analyse only. Do not connect to destination.
    this._node.connect(this.gain);
    const track = stream.getAudioTracks()[0];
    if (track) track.addEventListener('ended', () => this.onended?.());
  }

  /** Play a local File/Blob. This one *does* go to the speakers. */
  async useFile(file) {
    this.ensureContext();
    this._disconnect();
    if (!this.el) {
      this.el = new Audio();
      this.el.crossOrigin = 'anonymous';
      this.el.preload = 'auto';
      this.el.addEventListener('ended', () => this.onended?.());
    }
    this.el.src = URL.createObjectURL(file);
    this.kind = InputKind.FILE;
    this.label = file.name || 'Audio file';
    // createMediaElementSource permanently re-routes the element, and may
    // only be called once for it, so cache the node across track changes.
    if (!this._elNode) this._elNode = this.ctx.createMediaElementSource(this.el);
    this._node = this._elNode;
    this._node.connect(this.gain);
    // createMediaElementSource re-routes the element away from the speakers,
    // so this connection is the only thing that makes the file audible.
    this.gain.connect(this.ctx.destination);
    // Autoplay may still be refused. That's not a setup failure — the graph is
    // built and the transport can start it — so don't let it reject.
    try {
      await this.el.play();
    } catch {
      /* stays paused; the play button works */
    }
    return true;
  }

  get isLive() {
    return this.kind === InputKind.SYSTEM || this.kind === InputKind.DEVICE || this.kind === InputKind.MIC;
  }

  get playing() {
    if (this.kind === InputKind.FILE) return this.el && !this.el.paused;
    return !!this.stream;
  }

  async togglePlay() {
    if (this.kind !== InputKind.FILE || !this.el) return;
    if (this.el.paused) {
      await this.ctx.resume();
      await this.el.play();
    } else {
      this.el.pause();
    }
  }

  seek(fraction) {
    if (this.kind === InputKind.FILE && this.el && Number.isFinite(this.el.duration)) {
      this.el.currentTime = fraction * this.el.duration;
    }
  }

  dispose() {
    this._disconnect();
    if (this.ctx) this.ctx.close();
    this.ctx = null;
  }
}
