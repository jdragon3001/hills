import {
  Mesh,
  Group,
  BufferGeometry,
  BufferAttribute,
  ShaderMaterial,
  Color,
  Vector2,
} from 'three';
import { GLSL_SIMPLEX2D } from './noise.glsl.js';
import { GLSL_SHAPE, HEIGHT_SCALE } from './shape.js';
import { GLSL_ATMOSPHERE } from '../atmosphere.js';

/**
 * The ground, as a geometry clipmap.
 *
 * A single uniform plane cannot give you a landscape. To resolve a 40-unit
 * bump under your feet AND a ridgeline three kilometres away, uniform spacing
 * needs ~1.6M cells. A clipmap gets both from ~100k: nested square levels,
 * each with the same grid resolution but twice the cell size of the one
 * inside it, so triangle size stays roughly constant in SCREEN space.
 *
 * Level 0 is solid; every level above it is a ring with a hole exactly the
 * size of the level inside.
 *
 *     L0  cell  2.5  half-extent  200
 *     L1  cell  5.0  half-extent  400
 *     L2  cell 10.0  half-extent  800
 *     L3  cell 20.0  half-extent 1600
 *     L4  cell 40.0  half-extent 3200
 *
 * Two details make it seamless:
 *
 *  - EVERY level snaps to the COARSEST cell size. Snap each level to its own
 *    lattice and the holes stop lining up with the levels inside them, and
 *    you are into the usual clipmap business of L-shaped filler strips. Snap
 *    them all to 40 and every boundary coincides by construction. The finest
 *    level then only jumps in 40-unit steps, which is invisible: terrain is a
 *    function of world position, so moving the mesh changes which triangles
 *    draw the ground, never where the ground is.
 *
 *  - Along a level's outer boundary, every second vertex is not present on
 *    the coarser lattice outside it. Left alone that is a T-junction, and a
 *    T-junction on a silhouette is a hairline crack of sky. Those vertices
 *    instead take the MEAN of their two neighbours along the seam (aMorph),
 *    which makes the fine edge exactly collinear with the coarse edge. Cracks
 *    become impossible rather than merely unlikely.
 */

/** Cell size of level 0, in world units. Also the finest detail we resolve. */
export const CELL = 2.5;
/** Cells per side, per level. Even, so boundary parity works out. */
export const GRID = 160;
export const LEVELS = 5;
/** Every level snaps to this. It is the coarsest level's cell size. */
export const SNAP = CELL * 2 ** (LEVELS - 1);
/** How far the clipmap reaches. */
export const REACH = (GRID / 2) * CELL * 2 ** (LEVELS - 1);
/**
 * The clipmap is centred ahead of the camera rather than on it. We only ever
 * fly forwards, so spending half the far ring on terrain behind us is waste.
 */
export const AHEAD = SNAP * 8; // 320

/**
 * One level: a (GRID+1)^2 lattice of cell size cell, with the middle
 * hole x hole cells left un-indexed.
 *
 * position.y carries the cell size (position.y is unused — the vertex
 * shader overwrites it with the terrain height — so it is a free per-level
 * constant that costs no extra attribute and no extra material).
 */
function buildLevel(cell, hole, stitch) {
  const n = GRID;
  const verts = (n + 1) * (n + 1);
  const pos = new Float32Array(verts * 3);
  const morph = new Float32Array(verts);
  const half = (n / 2) * cell;

  for (let j = 0; j <= n; j++) {
    for (let i = 0; i <= n; i++) {
      const v = j * (n + 1) + i;
      pos[v * 3] = i * cell - half;
      pos[v * 3 + 1] = cell;
      pos[v * 3 + 2] = j * cell - half;

      if (!stitch) continue;
      // On the outer boundary, odd vertices have no counterpart on the
      // coarser lattice. 1 = average along x, 2 = average along z.
      const edgeX = i === 0 || i === n;
      const edgeZ = j === 0 || j === n;
      if (edgeX && j % 2 === 1) morph[v] = 2;
      else if (edgeZ && i % 2 === 1) morph[v] = 1;
    }
  }

  const lo = (n - hole) / 2;
  const hi = (n + hole) / 2;
  const quads = n * n - hole * hole;
  const idx = new Uint32Array(quads * 6);
  let k = 0;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      if (i >= lo && i < hi && j >= lo && j < hi) continue;
      const a = j * (n + 1) + i;
      const b = a + 1;
      const c = a + (n + 1);
      const d = c + 1;
      idx[k++] = a; idx[k++] = c; idx[k++] = b;
      idx[k++] = b; idx[k++] = c; idx[k++] = d;
    }
  }

  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(pos, 3));
  geo.setAttribute('aMorph', new BufferAttribute(morph, 1));
  geo.setIndex(new BufferAttribute(idx, 1));
  return geo;
}

/**
 * Sun occlusion and cloud shadow, both evaluated per vertex.
 *
 * Per vertex, not per pixel, and unapologetically: both quantities are soft
 * and low-frequency by nature, so interpolating them across a triangle is not
 * an approximation of the right answer, it IS the right answer — and a
 * per-pixel version would cost twenty times as much for a blur we would then
 * have to add back.
 */
const GLSL_SHADE = /* glsl */ `
uniform float uCloudScale;
uniform float uCloudStrength;
uniform float uCloudPlane;
uniform vec2 uCloudDrift;

// Soft shadow by sphere tracing the height field towards the sun. res tracks
// the smallest clearance-over-distance seen so far, which is the standard
// cheap penumbra: a ridge far away casts a soft edge, one nearby a hard one.
float hillsSunShade(vec3 wp, vec4 A, vec4 B) {
  float res = 1.0;
  float t = 90.0;
  for (int i = 0; i < 7; i++) {
    vec3 p = wp + uSunDir * t;
    float d = p.y - hillsHeightCoarse(p.xz, A, B);
    res = min(res, 7.0 * d / t);
    if (res < 0.02) break;
    t *= 2.05;
  }
  return clamp(res, 0.0, 1.0);
}

// Cloud shadows: the cheapest large win available in a scene like this. They
// break up an otherwise uniform field of green, they give the eye something
// to measure distance against, and because they drift they keep the landscape
// alive even while the camera is flying dead straight.
//
// The shade point is projected UP THE SUN VECTOR to the cloud deck before
// sampling, rather than sampling the noise at the ground position. That is
// what makes the patches lie across the terrain at the angle the light is
// coming from, and stretch out as the sun gets low — sample at ground XZ
// instead and the shadows sit under nothing, like a stain in the grass.
float hillsClouds(vec3 wp) {
  float t = (uCloudPlane - wp.y) / max(uSunDir.y, 0.15);
  vec2 q = (wp.xz + uSunDir.xz * t) * uCloudScale + uCloudDrift;
  // Three octaves, not one. A single octave thresholded gives round blobs
  // that read as holes in the ground rather than as weather; the detail
  // octaves are what put ragged edges and thin necks between the patches.
  float n = snoise2(q) * 0.54;
  n += snoise2(q * 2.1 + vec2(31.7, -8.4)) * 0.29;
  n += snoise2(q * 4.3 + vec2(-11.2, 5.9)) * 0.17;
  // Wide edges. A cloud is not an occluder with a boundary, it is a density,
  // and its shadow has a penumbra hundreds of metres across.
  return 1.0 - uCloudStrength * smoothstep(-0.04, 0.46, n);
}
`;

/**
 * The lighting rig, and the reason this is a ShaderMaterial rather than a
 * patched MeshPhysicalMaterial.
 *
 * PBR is built to answer "what would this surface do under measured light".
 * That is the wrong question for a hillside of grass seen from 200 metres:
 * the GGX lobe puts a specular sheen along every crest, which is exactly the
 * plastic look, and the cost is paid per pixel for a highlight that should
 * not be there. What a landscape needs instead is four terms — key, sky,
 * bounce, and a small ambient — each with its own colour, and each occluded
 * by the right thing.
 *
 * The two details that matter most:
 *
 *  - SHADOWS MULTIPLY THE KEY ONLY. Ambient occlusion multiplies the FILLS
 *    only. Getting these the wrong way round is why outdoor renders end up
 *    looking like a studio: a shadow on a clear day is not an absence of
 *    light, it is a surface lit by the entire blue dome instead of by the
 *    sun, and it should go blue, not black.
 *
 *  - THE PENUMBRA IS COLOURED: pow(shadow, vec3(1.0, 1.2, 1.5)). Blue
 *    survives further into shadow than red, so shadow edges pick up the sky.
 *    It is one instruction and it is the difference between shade that reads
 *    as air and shade that reads as paint.
 *
 * The diffuse is wrapped rather than clamped Lambert. Grass is deep and
 * translucent; light that enters near the terminator scatters and comes back
 * out, so the terminator is soft and sits past 90 degrees. Hard Lambert on a
 * smooth hill draws a crisp line across it that nothing outdoors has.
 */
const GLSL_LIGHTING = /* glsl */ `
uniform vec3 uKeyLight;
uniform vec3 uSkyLight;
uniform vec3 uBounceLight;
uniform vec3 uAmbient;
uniform float uWrap;

vec3 hillsLight(vec3 nor, float shadow, float occ) {
  // Wrapped diffuse, energy-normalised so widening the wrap brightens the
  // terminator without brightening the whole hill. The wrap is narrow now:
  // it was widened for grass, which is deep and translucent, and this
  // surface is neither.
  float key = clamp((dot(nor, uSunDir) + uWrap) / (1.0 + uWrap), 0.0, 1.0);

  // Irradiance from the sky dome, which for a hemisphere is just how much of
  // it the normal can see.
  float sky = clamp(0.5 + 0.5 * nor.y, 0.0, 1.0);

  // One bounce off the ground opposite the sun. Warm, weak, and the reason
  // shaded flanks have any form at all.
  vec3 bounceDir = normalize(vec3(-uSunDir.x, 0.0, -uSunDir.z));
  float ind = clamp(dot(nor, bounceDir), 0.0, 1.0);

  vec3 lin = key * uKeyLight * pow(vec3(shadow), vec3(1.0, 1.2, 1.5));
  lin += sky * uSkyLight * occ;
  lin += ind * uBounceLight * occ;
  lin += uAmbient * occ;
  return lin;
}
`;

export function createTerrain(strip, atmos) {
  const uniforms = {
    uStripA: { value: strip.texA },
    uStripB: { value: strip.texB },
    uHead: { value: 0 },
    uStripSize: { value: strip.size },
    uStripDz: { value: strip.dz },
    uHeightScale: { value: HEIGHT_SCALE },
    uOrigin: { value: new Vector2(0, 0) },
    uCamXZ: { value: new Vector2(0, 0) },
    uAoScale: { value: 0.006 },
    uAoStrength: { value: 0.55 },

    // Albedo: pale cool greys leaning violet, and almost no chroma at all.
    //
    // High key on purpose. The dark version of this palette read as murk —
    // looking down at a landscape, most of the frame is shadow side, and a
    // dark albedo under a low sun leaves nothing but a bruise. A pale matte
    // surface takes the same raking light and turns it into drawing. Think
    // plaster model rather than hillside; "outdoors" is exactly the thing
    // this is no longer trying to be.
    uColLow: { value: new Color(0.088, 0.086, 0.118) },
    uColMid: { value: new Color(0.215, 0.212, 0.256) },
    uColHigh: { value: new Color(0.355, 0.350, 0.392) },
    uTintAmount: { value: 0.12 },

    uKeyLight: { value: new Color(2.95, 2.88, 3.15) },
    uSkyLight: { value: new Color(0.17, 0.18, 0.31) },
    uBounceLight: { value: new Color(0.16, 0.155, 0.225) },
    uAmbient: { value: new Color(0.030, 0.030, 0.044) },
    uWrap: { value: 0.14 },

    uCloudScale: { value: 0.0019 },
    uCloudStrength: { value: 0.44 },
    uCloudPlane: { value: 430 },
    uCloudDrift: { value: new Vector2(0, 0) },
    // A cloud shadow is never black: the sky dome still lights it. Zero here
    // is one of the most recognisable tells of a hand-rolled renderer.
    uShadowFloor: { value: 0.26 },
    uExposure: { value: 1.0 },
    // 0 = normal. 1 = show vShade (sun occlusion x cloud shadow) as greyscale.
    // Kept in the shipped shader on purpose: this is the one quantity in the
    // scene you cannot infer from the final image, and every time it has
    // silently returned 1.0 the picture just looked a bit flat.
    uDebugShade: { value: 0 },
    ...atmos,
  };

  const material = new ShaderMaterial({
    uniforms,
    vertexShader: /* glsl */ `
uniform vec2 uOrigin;
uniform vec2 uCamXZ;
uniform float uAoScale;
attribute float aMorph;

varying float vH;
varying float vAo;
varying float vTint;
varying float vSlope;
varying float vShade;
varying vec3 vNormal;
varying vec3 vWorld;

${GLSL_SIMPLEX2D}
${GLSL_ATMOSPHERE}
${GLSL_SHAPE}
${GLSL_SHADE}

void main() {
  vec2 hillsP = position.xz + uOrigin;
  // position.y carries this level's cell size (see buildLevel).
  float cell = position.y;

  // The finite-difference step for normals must be CONTINUOUS across the
  // whole clipmap. Tie it to the level's cell size and every level boundary
  // becomes a visible crease, because the two sides measure the slope over
  // different distances and disagree. Tie it to camera distance instead and
  // it still tracks cell size closely — each level roughly doubles at each
  // doubling of range — but changes smoothly, so the seams disappear.
  float camDist = length(position.xz - uCamXZ);
  float e = clamp(camDist * 0.0075, 2.0, 34.0);
  float detail = hillsDetailFade(camDist);

  vec4 A, B;
  hillsRow(hillsP.y, A, B);

  float h;
  if (aMorph > 0.5) {
    // Seam vertex: sit on the chord between the two neighbours the coarser
    // level outside us actually has, so the two edges coincide exactly.
    vec2 mo = aMorph < 1.5 ? vec2(cell, 0.0) : vec2(0.0, cell);
    // Same A, B, and the SAME detail fade as the neighbours. Take the fade
    // from anywhere else and the stitched edge no longer lies on the chord
    // its neighbours define, which is a crack of sky along every seam.
    h = 0.5 * (hillsHeightRow(hillsP + mo, A, B, detail)
             + hillsHeightRow(hillsP - mo, A, B, detail));
  } else {
    h = hillsHeightRow(hillsP, A, B, detail);
  }

  float c  = hillsHeightRow(hillsP, A, B, detail);
  float xp = hillsHeightRow(hillsP + vec2(e, 0.0), A, B, detail);
  float xm = hillsHeightRow(hillsP - vec2(e, 0.0), A, B, detail);
  float zp = hillsHeightRow(hillsP + vec2(0.0, e), A, B, detail);
  float zm = hillsHeightRow(hillsP - vec2(0.0, e), A, B, detail);

  // Analytic-ish normal of a height field: n ~ (-dh/dx, 1, -dh/dz), central
  // differences. Computed here rather than with dFdx in the fragment shader,
  // which is what keeps the surface reading as smooth instead of faceted.
  vec3 nor = normalize(vec3(xm - xp, 2.0 * e, zm - zp));
  vNormal = nor;
  vSlope = clamp(1.0 - nor.y, 0.0, 1.0);

  // Discrete Laplacian: positive in a bowl, negative on a crest. A free,
  // stable stand-in for ambient occlusion because the four samples are
  // already in hand. The estimate scales as e^2, so divide that out or every
  // clipmap level reads a different amount of curvature for the same ground.
  float lap = (xp + xm + zp + zm) * 0.25 - c;
  vAo = clamp(lap / (e * e * uAoScale), -1.0, 1.0);

  vH = h / (uHeightScale * 1.6);
  vTint = B.z;
  vWorld = vec3(hillsP.x, h, hillsP.y);

  // Lift the ray start off the surface: starting exactly on it makes every
  // vertex shadow itself out of floating-point noise.
  vShade = hillsSunShade(vWorld + vec3(0.0, 8.0, 0.0), A, B) * hillsClouds(vWorld);

  gl_Position = projectionMatrix * modelViewMatrix * vec4(position.x, h, position.z, 1.0);
}
`,
    fragmentShader: /* glsl */ `
precision highp float;

uniform float uAoStrength;
uniform float uTintAmount;
uniform float uShadowFloor;
uniform float uExposure;
uniform float uDebugShade;
uniform vec3 uColLow;
uniform vec3 uColMid;
uniform vec3 uColHigh;

varying float vH;
varying float vAo;
varying float vTint;
varying float vSlope;
varying float vShade;
varying vec3 vNormal;
varying vec3 vWorld;

${GLSL_ATMOSPHERE}
${GLSL_LIGHTING}

void main() {
  vec3 nor = normalize(vNormal);
  float sunDot = dot(nor, uSunDir);

  vec3 albedo = mix(uColLow, uColMid, smoothstep(-0.45, 0.12, vH));
  albedo = mix(albedo, uColHigh, smoothstep(0.14, 0.85, vH));

  // Crests and flats stay bright, flanks fall away a little.
  albedo *= 1.0 - 0.20 * smoothstep(0.05, 0.55, vSlope);

  // A slight hue split across the terminator, so the surface is not one flat
  // tint under a lamp. Kept narrow and kept COOL on both sides: the sunward
  // faces lean a touch warmer grey, the away faces towards violet. Nothing
  // here is allowed to become a colour.
  albedo *= mix(vec3(0.93, 0.92, 1.06), vec3(1.05, 1.03, 0.96),
                smoothstep(-0.3, 0.7, sunDot));

  // The music's brightness slides the grey along a violet<->cyan axis rather
  // than warm<->cold. Deliberately small: a visualizer that changes hue with
  // every hi-hat is exhausting.
  vec3 warm = albedo * vec3(1.08, 0.96, 1.14);
  vec3 cool = albedo * vec3(0.90, 1.04, 1.06);
  albedo = mix(albedo, mix(cool, warm, vTint), uTintAmount);

  // Cavity occlusion darkens the FILLS only (see GLSL_LIGHTING), with a
  // small lift on the crowns so hilltops catch a little extra sky.
  float occ = 1.0 - uAoStrength * max(vAo, 0.0);
  occ *= 1.0 + 0.10 * max(-vAo, 0.0);

  float shadow = mix(uShadowFloor, 1.0, vShade);
  vec3 col = albedo * hillsLight(nor, shadow, occ);

  vec3 toCam = vWorld - cameraPosition;
  float dist = length(toCam);
  col = hillsAerial(col, toCam / dist, dist, cameraPosition.y);

  gl_FragColor = vec4(mix(col * uExposure, vec3(vShade), uDebugShade), 1.0);
  // Tone mapping and the sRGB encode are compiled out by three whenever this
  // renders into a target rather than the screen, which is exactly what
  // happens under the post chain — so these two lines are the direct-render
  // fallback, and the composer path gets untouched linear HDR. See post.js.
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`,
  });

  const group = new Group();
  for (let i = 0; i < LEVELS; i++) {
    const geo = buildLevel(CELL * 2 ** i, i === 0 ? 0 : GRID / 2, i < LEVELS - 1);
    const mesh = new Mesh(geo, material);
    // Flat in object space but displaced on the GPU, so three's bounds are
    // meaningless here.
    mesh.frustumCulled = false;
    group.add(mesh);
  }
  group.userData.uniforms = uniforms;

  /**
   * Keep the clipmap under (and ahead of) the camera, snapped to the coarsest
   * lattice so every level's boundaries stay aligned.
   */
  group.follow = function follow(camX, camZ) {
    const ox = Math.round(camX / SNAP) * SNAP;
    const oz = Math.round((camZ - AHEAD) / SNAP) * SNAP;
    group.position.set(ox, 0, oz);
    uniforms.uOrigin.value.set(ox, oz);
    // Object-space camera position, for the distance-graded normal epsilon.
    uniforms.uCamXZ.value.set(camX - ox, camZ - oz);
    return uniforms.uOrigin.value;
  };

  group.setHead = function setHead(head) {
    uniforms.uHead.value = head;
  };

  /** Drift the cloud deck. Clouds are weather, not terrain: they may move. */
  group.drift = function drift(dt) {
    uniforms.uCloudDrift.value.x += dt * 0.0021;
    uniforms.uCloudDrift.value.y -= dt * 0.0009;
  };

  return group;
}
