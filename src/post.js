import { Vector2, HalfFloatType, WebGLRenderTarget } from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { SMAAPass } from 'three/addons/postprocessing/SMAAPass.js';
import { GLSL_DITHER } from './atmosphere.js';

/**
 * Post-processing, in the only order that works.
 *
 *   render (linear HDR)  ->  bloom  ->  tone map + sRGB  ->  SMAA  ->  grade
 *
 * The ordering is the whole job, and it is where this normally goes wrong.
 *
 * BLOOM MUST SEE HDR. three applies tone mapping inside the material shaders,
 * so a naive setup blooms values that have already been compressed into
 * 0..1 — which forces a low threshold to find anything, which blooms the
 * midtones, which is the milky haze that makes bloom look cheap. Rendering
 * into a half-float target avoids it for free: three compiles tone mapping
 * OUT of the materials whenever the target is not the screen, so the pass
 * chain receives genuine HDR and OutputPass tone maps once, at the end. The
 * sun disc is drawn at 14x white for exactly this reason; with a threshold of
 * 1.0 it and the brightest cloud edges are the only things that bloom at all.
 *
 * DITHER MUST BE LAST. Quantisation to eight bits happens after the sRGB
 * encode, so that is the only place a dither does anything. Applied earlier —
 * inside the materials, as it was before this existed — it gets tone mapped
 * and re-quantised downstream and the banding comes straight back. A sky
 * gradient is the worst possible case for banding: large, smooth, and
 * low-contrast is precisely where eight bits shows its steps.
 */

const GradeShader = {
  uniforms: {
    tDiffuse: { value: null },
    uVignette: { value: 0.17 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    precision highp float;
    uniform sampler2D tDiffuse;
    uniform float uVignette;
    varying vec2 vUv;
    ${GLSL_DITHER}
    void main() {
      vec4 c = texture2D(tDiffuse, vUv);
      // A wide, shallow vignette, with the falloff pushed towards the very
      // corners. A quadratic one starts darkening immediately and took a
      // quarter of the brightness out of the sun-side sky, which is where the
      // best thing in the frame happens to live.
      vec2 d = vUv - 0.5;
      float r = dot(d, d) * 1.9;
      c.rgb *= 1.0 - uVignette * pow(clamp(r, 0.0, 1.0), 1.6);
      gl_FragColor = vec4(hillsDither(c.rgb, gl_FragCoord.xy), c.a);
    }
  `,
};

export function createPost(renderer, scene, camera) {
  // Drawing-buffer size, i.e. CSS pixels TIMES the device pixel ratio.
  //
  // Supplying an explicit render target makes EffectComposer stop deriving
  // its own size from the renderer, and its pixel ratio silently defaults to
  // 1 — so on a retina display everything rendered at half resolution into
  // the corner of the buffer. The two setters below are what put it back;
  // they are not optional just because a target was passed.
  const buffer = renderer.getDrawingBufferSize(new Vector2());
  const size = renderer.getSize(new Vector2());
  // ANTIALIASING IS SMAA, NOT MSAA, AND THAT IS A FORCED CHOICE.
  //
  // `antialias: true` on the renderer only ever applied to the default
  // framebuffer. The moment a composer exists every draw lands in a render
  // target instead, so post-processing silently threw the antialiasing away —
  // which on a scene whose entire subject is smooth ridgelines against a
  // bright sky is the most visible edge in the frame.
  //
  // The obvious fix, `samples: 4` on the composer's targets, does not work:
  // UnrealBloomPass then reads a multisampled texture and returns pure red
  // over most of the frame. (Verified by bisection — samples 0 renders
  // correctly, samples 4 does not, with nothing else changed.) So the targets
  // stay single-sampled and an SMAA pass runs on the tone-mapped LDR image
  // instead, which is where SMAA is meant to run anyway and which handles
  // near-horizontal edges — exactly what a ridgeline is — better than 4x MSAA.
  //
  // Half-float, because that is what lets the bloom pass see real HDR.
  const target = new WebGLRenderTarget(buffer.x, buffer.y, {
    type: HalfFloatType,
  });
  const composer = new EffectComposer(renderer, target);
  composer.setPixelRatio(renderer.getPixelRatio());
  composer.setSize(size.x, size.y);

  composer.addPass(new RenderPass(scene, camera));

  // The threshold is chosen against the sky, not by eye: the pale band near
  // the horizon sits around 0.9 in linear light, so anything lower blooms the
  // ordinary sky and produces the milky haze that makes bloom look cheap.
  // Just above it, only the sun's glare lobe and the brightest cloud edges
  // pass — which is the whole point of drawing the sun disc at 14x white.
  const bloom = new UnrealBloomPass(buffer, 0.40, 0.7, 1.0);
  composer.addPass(bloom);
  composer.addPass(new OutputPass());
  composer.addPass(new SMAAPass());
  const grade = new ShaderPass(GradeShader);
  composer.addPass(grade);

  function resize(w, h, pixelRatio) {
    composer.setPixelRatio(pixelRatio);
    composer.setSize(w, h);
  }

  return { composer, bloom, grade, resize, render: () => composer.render() };
}
