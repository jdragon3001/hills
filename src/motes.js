import {
  Points,
  BufferGeometry,
  BufferAttribute,
  ShaderMaterial,
  AdditiveBlending,
  Vector3,
} from 'three';

/**
 * Airborne motes — pollen, dust, whatever the low sun is catching.
 *
 * They exist for two reasons, and the second one is the important one.
 *
 * 1. NEAR-FIELD PARALLAX. Flying two hundred metres above hills more than a
 *    kilometre across, every visible thing is far away, so the optical flow
 *    is nearly uniform across the frame — which the eye reads as a slow zoom
 *    rather than as flight. A few thousand specks passing within metres of
 *    the lens restore the speed cue that the landscape alone cannot give.
 *
 * 2. AN IMMEDIATE CHANNEL. The terrain is a beautiful instrument and a
 *    hopeless one for rhythm: it is written into the score strip several
 *    seconds ahead of the camera, so by the time you fly over the ground a
 *    snare made, the snare is long gone. Audio-visual desync is detectable at
 *    about 45 ms. Nothing routed through the terrain can ever be in time.
 *
 *    So these are wired straight to the frame: an onset brightens and swells
 *    them in the same frame it is detected. It is the only thing on screen
 *    that can actually land ON a beat, and it is what makes the scene feel
 *    like it is listening rather than merely reacting.
 *
 * The field is a box that travels with the camera, with each mote wrapped
 * modulo the box. Wrapping rather than respawning means density is exactly
 * uniform and no mote ever pops into existence in front of you.
 */

const COUNT = 2600;
/** Half-extents of the travelling box, in world units. */
const SPAN = new Vector3(900, 340, 900);

export function createMotes() {
  const pos = new Float32Array(COUNT * 3);
  const seed = new Float32Array(COUNT * 2);
  for (let i = 0; i < COUNT; i++) {
    pos[i * 3] = (Math.random() * 2 - 1) * SPAN.x;
    pos[i * 3 + 1] = (Math.random() * 2 - 1) * SPAN.y;
    pos[i * 3 + 2] = (Math.random() * 2 - 1) * SPAN.z;
    // Per-mote size and phase, so they neither pulse in unison nor drift as
    // a rigid block.
    seed[i * 2] = 0.45 + Math.random() * 1.5;
    seed[i * 2 + 1] = Math.random() * 6.283;
  }

  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(pos, 3));
  geo.setAttribute('aSeed', new BufferAttribute(seed, 2));
  geo.boundingSphere = null;

  const uniforms = {
    uCentre: { value: new Vector3() },
    uSpan: { value: SPAN.clone() },
    uTime: { value: 0 },
    uPulse: { value: 0 },
    uLevel: { value: 0.4 },
    uPixelRatio: { value: 1 },
  };

  const material = new ShaderMaterial({
    uniforms,
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    vertexShader: /* glsl */ `
attribute vec2 aSeed;
uniform vec3 uCentre;
uniform vec3 uSpan;
uniform float uTime;
uniform float uPulse;
uniform float uLevel;
uniform float uPixelRatio;
varying float vAlpha;

void main() {
  vec3 p = position;
  // Slow rise and a lazy horizontal sway, each mote on its own phase.
  p.y += uTime * 3.0;
  p.x += sin(uTime * 0.21 + aSeed.y) * 14.0;
  p.z += cos(uTime * 0.17 + aSeed.y * 1.7) * 14.0;

  // Wrap into the box centred on the camera. mod() of a negative number is
  // positive in GLSL, so this is branch-free and exact.
  vec3 rel = mod(p - uCentre + uSpan, uSpan * 2.0) - uSpan;
  vec3 world = uCentre + rel;

  vec4 mv = modelViewMatrix * vec4(world, 1.0);
  float dist = -mv.z;

  // Fade in from the near plane and out at the box edge, so nothing ever
  // appears or vanishes abruptly.
  float near = smoothstep(6.0, 55.0, dist);
  float far = 1.0 - smoothstep(uSpan.z * 0.55, uSpan.z, dist);
  vAlpha = near * far * (0.16 + 0.5 * uLevel) * (1.0 + 2.2 * uPulse);

  gl_Position = projectionMatrix * mv;
  gl_PointSize = aSeed.x * uPixelRatio * (1.0 + 0.6 * uPulse) * 260.0 / max(dist, 1.0);
}
`,
    fragmentShader: /* glsl */ `
precision mediump float;
varying float vAlpha;
void main() {
  // Soft round falloff. A square point is the single most obvious tell that
  // something is a particle system.
  vec2 d = gl_PointCoord - 0.5;
  float a = 1.0 - smoothstep(0.14, 0.5, length(d));
  if (a <= 0.0) discard;
  gl_FragColor = vec4(vec3(0.90, 0.90, 1.0), a * vAlpha);
}
`,
  });

  const points = new Points(geo, material);
  points.frustumCulled = false;
  points.renderOrder = 2;
  points.userData.uniforms = uniforms;

  /**
   * @param {number} dt
   * @param {Vector3} cameraPos
   * @param {number} pulse  0..1, an onset envelope with instant attack
   * @param {number} level  0..1, overall loudness
   */
  points.update = function update(dt, cameraPos, pulse, level, pixelRatio) {
    uniforms.uTime.value += dt;
    uniforms.uCentre.value.copy(cameraPos);
    uniforms.uPulse.value = pulse;
    uniforms.uLevel.value = level;
    uniforms.uPixelRatio.value = pixelRatio;
  };

  return points;
}
