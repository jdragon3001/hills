import { Vector2, Vector3, Color } from 'three';

/**
 * One sky, shared by the sky dome and by the terrain's aerial perspective.
 *
 * Two ideas carry the whole look.
 *
 * 1. THE FOG COLOUR IS THE SKY COLOUR IN THE SAME DIRECTION. Not a constant,
 *    not "the horizon colour" — the actual value the sky dome would draw if
 *    the hill weren't in the way. The horizon then dissolves perfectly,
 *    because a ridge fading out is fading into exactly what is behind it, and
 *    the haze brightens towards the sun for free because the sky does. That
 *    gradient across a row of receding ridges is what reads as air; without
 *    it, distance is just grey paint.
 *
 * 2. EXTINCTION IS PER CHANNEL. Real air scatters blue several times harder
 *    than red, so a distant hill does not merely fade — it fades towards
 *    blue, losing its red first. One scalar lerp cannot do that, and its
 *    absence is the most common reason a render has depth on paper and none
 *    on screen.
 *
 *    Here the ratio is deliberately RUN BACKWARDS, red extinguishing fastest,
 *    because this palette is a cool one: distance should drain towards the
 *    pale violet of the sky rather than towards a blue that would read as
 *    daylight haze. It is the same mechanism used for a different end.
 *
 * The density is height-based and integrated analytically along the view ray.
 * Uniform distance fog puts the same veil on a hilltop as in a valley; real
 * air pools low, so valleys fill with haze while crests stay clear, which is
 * most of what makes a landscape read as big.
 */

export const GLSL_ATMOSPHERE = /* glsl */ `
uniform vec3 uSunDir;      // normalised, pointing TOWARDS the sun
uniform vec3 uSunTint;     // colour of the scattered sunlight
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform float uFogDensity; // density at y = 0
uniform float uFogHeight;  // scale height of the haze, world units
uniform float uSunGlow;
uniform vec3 uExtinction;  // per-channel extinction ratio

vec3 hillsSky(vec3 rd) {
  float up = clamp(rd.y, -1.0, 1.0);

  // Zenith -> horizon. The low exponent keeps the pale band tight to the
  // horizon instead of washing out the whole upper sky.
  vec3 c = mix(uHorizon, uZenith, pow(clamp(up, 0.0, 1.0), 0.45));
  // Below the horizon, settle into the haze rather than continuing the ramp.
  c = mix(uHorizon * 0.92, c, smoothstep(-0.18, 0.015, up));

  float mu = dot(rd, uSunDir);
  float m = max(mu, 0.0);
  // Three lobes: tight glare, a broad warm wash over the whole sun side, and
  // a weak counter-glow so the anti-sun side is not dead flat. The broad lobe
  // is what stops the glow from looking like a sticker pasted on the sky.
  c += uSunTint * pow(m, 42.0) * uSunGlow * 1.4;
  c += uSunTint * pow(m, 5.0) * uSunGlow * 0.20;
  c += uSunTint * pow(m, 1.4) * uSunGlow * 0.055;
  c += uSunTint * 0.02 * pow(max(-mu, 0.0), 2.0);
  return c;
}


// Optical depth between the eye and a surface: the integral of
// rho0 * exp(-y / H) along the ray. Returned raw rather than as a 0..1 blend
// so the caller can apply it per channel. The branch is for near-horizontal
// rays, where the closed form divides by dirY.
float hillsFogOptical(float dist, float camY, float dirY) {
  float base = uFogDensity * exp(-max(camY, 0.0) / uFogHeight);
  if (abs(dirY) > 1e-4) {
    return max(base * uFogHeight * (1.0 - exp(-dirY * dist / uFogHeight)) / dirY, 0.0);
  }
  return base * dist;
}

// Apply aerial perspective to a surface colour. All linear, pre-tone-map.
vec3 hillsAerial(vec3 col, vec3 rd, float dist, float camY) {
  float od = hillsFogOptical(dist, camY, rd.y);
  vec3 ext = exp(-od * uExtinction);
  col = col * ext + (1.0 - ext) * hillsSky(rd);
  // Extra forward-scattered sunlight picked up along the path. Additive, and
  // growing with distance, so looking towards the sun down a long valley
  // genuinely glows instead of merely being pale.
  float m = max(dot(rd, uSunDir), 0.0);
  col += uSunTint * uSunGlow * 0.22 * pow(m, 7.0) * (1.0 - exp(-od * 1.6));
  return col;
}
`;

/**
 * A cloud deck, drawn as a flat plane the view ray is intersected with.
 *
 * Not volumetric, and it does not need to be. From a camera that never
 * climbs above a few hundred metres, a cloud layer at four thousand is seen
 * almost edge-on: what you actually perceive is the pattern on its underside
 * and the way it crowds together towards the horizon. A plane intersection
 * reproduces exactly that, including the perspective crowding, for the cost
 * of one divide.
 *
 * The two things that make it read as sky rather than as wallpaper:
 *
 *  - Coverage FADES OUT near the horizon. Without it the plane's texture
 *    compresses into an infinitely dense band of aliasing at rd.y = 0.
 *  - Cloud brightness comes from the same fbm value as coverage, so the
 *    thick middle of a cloud is dark and its edges are bright. That single
 *    correlation is most of what distinguishes cloud from grey paint.
 */

/**
 * A hash-based triangular-PDF dither, applied AFTER the sRGB encode.
 *
 * Eight-bit gradients band, and a sky gradient is the worst case there is: a
 * large, smooth, low-contrast ramp is exactly where quantisation steps become
 * visible contour lines. One LSB of noise in the right place removes them
 * completely and costs nothing.
 *
 * Triangular rather than uniform: two hashes summed and biased into [-1, 1)
 * gives noise whose variance does not depend on where the signal sits between
 * two code values, so the grain does not pulse as a gradient drifts past a
 * step.
 */
export const GLSL_SKY_CLOUDS = /* glsl */ `
uniform float uSkyCloudScale;
uniform float uSkyCloudAmount;
uniform float uSkyCloudHeight;
uniform vec2 uSkyCloudDrift;
uniform vec3 uCloudLit;
uniform vec3 uCloudDark;

vec3 hillsSkyClouds(vec3 rd, vec3 base) {
  if (rd.y < 0.006) return base;
  // A FLATTENED dome, not a flat plane.
  //
  // The exact plane intersection is uSkyCloudHeight / rd.y, which grows
  // without bound as the view approaches horizontal — and since this camera
  // never looks far above the horizon, that unbounded region is the entire
  // visible sky. Every cloud came out as a horizontal streak. Adding a
  // constant to the denominator caps the stretch at 1/k (about 4.5x here),
  // which keeps the perspective crowding that makes a deck read as a deck
  // while letting the clouds keep their shape.
  float t = uSkyCloudHeight / (rd.y + 0.22);
  vec2 p = rd.xz * t * uSkyCloudScale + uSkyCloudDrift;

  float n = snoise2(p) * 0.60;
  n += snoise2(p * 2.2 + vec2(17.1, -5.3)) * 0.27;
  n += snoise2(p * 4.7 + vec2(-9.7, 22.4)) * 0.13;

  // A narrow coverage window gives separated cumulus with clear sky between;
  // a wide one gives an overcast smear. Cumulus is what has form.
  float cov = smoothstep(0.10, 0.34, n);
  // Crowd out towards the horizon rather than aliasing into a hard band.
  // The plane's texture compresses without limit as rd.y goes to zero, so
  // this fade is not a stylistic choice — it is the only thing standing
  // between the horizon and a shimmering moire.
  cov *= smoothstep(0.012, 0.20, rd.y);

  // Bright edges, dark cores: the same value drives both, so thin cloud is
  // lit through and thick cloud is not.
  vec3 col = mix(uCloudLit, uCloudDark, smoothstep(0.10, 0.52, n));
  // Silver lining towards the sun.
  col += uSunTint * 0.5 * pow(max(dot(rd, uSunDir), 0.0), 6.0) * (1.0 - cov * 0.6);
  return mix(base, col, cov * uSkyCloudAmount);
}
`;

export const GLSL_DITHER = /* glsl */ `
float hillsHash(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
vec3 hillsDither(vec3 c, vec2 frag) {
  return c + (hillsHash(frag) + hillsHash(frag + 137.0) - 1.0) / 255.0;
}
`;

/**
 * Shared uniform objects. The same object identities are handed to the sky
 * material and to the terrain material, so tuning one tunes both and they
 * cannot drift apart.
 */
export function createAtmosphere() {
  // VERY low, and ahead-left.
  //
  // Elevation matters more here than it did when the horizon was in frame.
  // Looking down at a landscape, most of what fills the picture is the gently
  // sloping tops of things — every one of them with almost the same normal —
  // so a high sun lights them all identically and the image goes flat grey
  // whatever the palette. At nine degrees the same ground is raked: shadows
  // run for hundreds of units, and the shape comes from where the light
  // ISN'T. On a surface seen from above, the shadows are the drawing.
  const sunDir = new Vector3(-0.52, 0.26, -0.81).normalize();
  return {
    uSunDir: { value: sunDir },
    uSunTint: { value: new Color(0.78, 0.70, 0.98) },
    uZenith: { value: new Color(0.205, 0.212, 0.315) },
    uHorizon: { value: new Color(0.660, 0.652, 0.722) },
    uFogDensity: { value: 0.000085 },
    uFogHeight: { value: 700 },
    uSunGlow: { value: 1.0 },
    uExtinction: { value: new Vector3(1.22, 1.14, 1.0) },
    uSkyCloudScale: { value: 0.00030 },
    uSkyCloudAmount: { value: 0.78 },
    uSkyCloudHeight: { value: 1500 },
    uSkyCloudDrift: { value: new Vector2(0, 0) },
    uCloudLit: { value: new Color(1.16, 1.14, 1.28) },
    uCloudDark: { value: new Color(0.315, 0.315, 0.40) },
  };
}
