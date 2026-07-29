/**
 * CPU port of the GLSL `snoise2` in noise.glsl.js.
 *
 * This exists for exactly one reason: the camera has to stay above the ground,
 * and the ground only exists on the GPU. So we evaluate the same height
 * function on the CPU at the camera's XZ.
 *
 * It is a literal transcription — same constants, same order of operations —
 * so the two agree to float precision. test/parity.html renders the GPU
 * version into a float target and diffs it against this, so the claim is
 * checked rather than assumed.
 *
 * Original: Ian McEwan / Stefan Gustavson, webgl-noise, MIT.
 */

const C0 = 0.211324865405187; // (3 - sqrt(3)) / 6
const C1 = 0.366025403784439; // 0.5 * (sqrt(3) - 1)
const C2 = -0.577350269189626; // -1 + 2 * C0
const C3 = 0.024390243902439; // 1 / 41

const mod289 = (x) => x - Math.floor(x * (1 / 289)) * 289;
const permute = (x) => mod289((x * 34 + 1) * x);
const fract = (x) => x - Math.floor(x);

export function snoise2(vx, vy) {
  // vec2 i = floor(v + dot(v, C.yy));
  const s = (vx + vy) * C1;
  const ix = Math.floor(vx + s);
  const iy = Math.floor(vy + s);

  // vec2 x0 = v - i + dot(i, C.xx);
  const t = (ix + iy) * C0;
  const x0x = vx - ix + t;
  const x0y = vy - iy + t;

  // vec2 i1 = (x0.x > x0.y) ? vec2(1,0) : vec2(0,1);
  const i1x = x0x > x0y ? 1 : 0;
  const i1y = x0x > x0y ? 0 : 1;

  // vec4 x12 = x0.xyxy + C.xxzz;  x12.xy -= i1;
  const x12x = x0x + C0 - i1x;
  const x12y = x0y + C0 - i1y;
  const x12z = x0x + C2;
  const x12w = x0y + C2;

  const mi = mod289(ix);
  const mj = mod289(iy);

  // vec3 p = permute(permute(i.y + vec3(0, i1.y, 1)) + i.x + vec3(0, i1.x, 1));
  const p0 = permute(permute(mj + 0) + mi + 0);
  const p1 = permute(permute(mj + i1y) + mi + i1x);
  const p2 = permute(permute(mj + 1) + mi + 1);

  // vec3 m = max(0.5 - vec3(dot(x0,x0), dot(x12.xy,x12.xy), dot(x12.zw,x12.zw)), 0.0);
  let m0 = 0.5 - (x0x * x0x + x0y * x0y);
  let m1 = 0.5 - (x12x * x12x + x12y * x12y);
  let m2 = 0.5 - (x12z * x12z + x12w * x12w);
  if (m0 < 0) m0 = 0;
  if (m1 < 0) m1 = 0;
  if (m2 < 0) m2 = 0;
  m0 *= m0;
  m0 *= m0;
  m1 *= m1;
  m1 *= m1;
  m2 *= m2;
  m2 *= m2;

  // vec3 x = 2 * fract(p * C.www) - 1;
  const gx0 = 2 * fract(p0 * C3) - 1;
  const gx1 = 2 * fract(p1 * C3) - 1;
  const gx2 = 2 * fract(p2 * C3) - 1;

  const h0 = Math.abs(gx0) - 0.5;
  const h1 = Math.abs(gx1) - 0.5;
  const h2 = Math.abs(gx2) - 0.5;

  const a0 = gx0 - Math.floor(gx0 + 0.5);
  const a1 = gx1 - Math.floor(gx1 + 0.5);
  const a2 = gx2 - Math.floor(gx2 + 0.5);

  m0 *= 1.79284291400159 - 0.85373472095314 * (a0 * a0 + h0 * h0);
  m1 *= 1.79284291400159 - 0.85373472095314 * (a1 * a1 + h1 * h1);
  m2 *= 1.79284291400159 - 0.85373472095314 * (a2 * a2 + h2 * h2);

  const g0 = a0 * x0x + h0 * x0y;
  const g1 = a1 * x12x + h1 * x12y;
  const g2 = a2 * x12z + h2 * x12w;

  return 130 * (m0 * g0 + m1 * g1 + m2 * g2);
}
