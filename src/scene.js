import {
  Scene,
  PerspectiveCamera,
  WebGLRenderer,
  Color,
  SphereGeometry,
  ShaderMaterial,
  Mesh,
  BackSide,
  NeutralToneMapping,
  SRGBColorSpace,
} from 'three';
import { GLSL_ATMOSPHERE, GLSL_SKY_CLOUDS, createAtmosphere } from './atmosphere.js';
import { GLSL_SIMPLEX2D } from './terrain/noise.glsl.js';

/**
 * Look: a pale, cool, sterile surface under a low raking light. Grey leaning
 * violet, no warmth anywhere, and the horizon kept out of frame — this is
 * meant to read as a material rather than as a place.
 *
 * There are no Light objects in this scene. The terrain carries its own
 * four-term outdoor rig (key / sky / bounce / ambient) and the sky is a
 * closed-form gradient, so three's lighting uniforms would only be dead
 * weight. Nor are there shadow maps: a shadow map spanning three kilometres
 * has no useful resolution, and it would need a custom depth material to
 * survive the vertex displacement. The terrain marches the height field
 * towards the sun instead.
 */

export const SKY_RADIUS = 9000;

function createSky(atmos) {
  const geo = new SphereGeometry(SKY_RADIUS, 64, 32);
  const mat = new ShaderMaterial({
    side: BackSide,
    depthWrite: false,
    fog: false,
    uniforms: atmos,
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      ${GLSL_SIMPLEX2D}
      ${GLSL_ATMOSPHERE}
      ${GLSL_SKY_CLOUDS}
      varying vec3 vDir;
      void main() {
        vec3 rd = normalize(vDir);
        vec3 col = hillsSky(rd);
        col = hillsSkyClouds(rd, col);

        // The disc itself, well above 1.0 so it survives tone mapping as a
        // hard white core with the glow falling off around it. The real sun
        // is 0.53 degrees across; this is drawn a little wide with a soft
        // edge, which is what every sky model does — a mathematically exact
        // disc aliases into a flickering dot at this distance.
        float mu = dot(rd, uSunDir);
        col += uSunTint * 14.0 * smoothstep(0.99986, 0.99998, mu);

        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });
  const sky = new Mesh(geo, mat);
  sky.frustumCulled = false;
  sky.renderOrder = -1;
  return sky;
}

export function createScene(canvas) {
  const renderer = new WebGLRenderer({
    canvas,
    antialias: true,
    powerPreference: 'high-performance',
    stencil: false,
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.outputColorSpace = SRGBColorSpace;
  // Khronos PBR Neutral. ACES and AgX both roll saturated greens towards
  // grey, and this palette is almost entirely saturated green — tried both,
  // and the landscape went the colour of a wet pavement. Neutral holds hue
  // and only compresses luminance, which is all that is wanted here.
  renderer.toneMapping = NeutralToneMapping;
  renderer.toneMappingExposure = 1.0;

  const atmos = createAtmosphere();

  const scene = new Scene();
  scene.background = new Color(0.66, 0.652, 0.722);

  // 42 degrees vertical, not the 50-75 a WebGL demo usually reaches for.
  // three's fov is VERTICAL, so 50 is already a 24mm-equivalent wide angle
  // and 75 is a 13mm — both of which flatten hills into ripples and stretch
  // the frame edges. Aerial cinematography lives around 35mm; 42 vertical is
  // close to that, and the compression is what gives the receding ridges
  // their stacked, layered look.
  const camera = new PerspectiveCamera(42, 1, 2, 13000);
  camera.position.set(0, 220, 0);

  const sky = createSky(atmos);
  scene.add(sky);

  const onResize = [];
  function resize() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    for (const fn of onResize) fn(w, h, renderer.getPixelRatio());
  }
  resize();
  window.addEventListener('resize', resize);

  return { renderer, scene, camera, sky, atmos, resize, onResize };
}
