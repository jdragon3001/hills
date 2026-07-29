# Real-time procedural terrain in Three.js (WebGL2) — soft rolling green hills

Research report for the `hills` music visualizer. Target: camera flies forward at constant
speed over noise-defined soft, rounded, moss-green hills; clean studio lighting; no textures,
smooth shaded surfaces only.

**Everything version-specific in this document was verified against the actual three.js
source installed in this project (`node_modules/three@0.185.1`) and against npm/GitHub —
not from memory.** Lines quoted from `src/` are literal.

---

## 0. TL;DR — the decisions

| Question | Answer |
|---|---|
| Mesh strategy | **One `PlaneGeometry` centred on the camera, snapped to grid cells.** Not chunks, not clipmaps. |
| Displacement | **Vertex shader.** CPU displacement of 65k verts/frame is a non-starter. |
| Noise | **fBm of 2D simplex** (Gustavson `snoise(vec2)`), 4–5 octaves, lacunarity 2.0, gain ~0.5, amplitude-modulated by a separate low-frequency field. |
| Normals | **Finite differences in the vertex shader** (2 extra fBm evals). Not `dFdx` (faceted), not `computeVertexNormals` (CPU). |
| Material | **`MeshStandardMaterial` patched via `onBeforeCompile`** — keeps three.js lighting, shadows, fog for free. |
| Lights | `HemisphereLight` (sky/ground fill) + one `DirectionalLight` key. `roughness ≈ 0.95`, `metalness = 0`. |
| Shadows | **Skip them.** Use cheap curvature/height AO instead. Terrain self-shadowing needs a `customDepthMaterial` and looks worse than the fake. |
| Fog | `FogExp2`, colour === background colour === renderer clear colour. |
| Camera | Exponential damping `1 - exp(-k·dt)`, height locked to a CPU copy of the height function. |
| three.js | **r185.1** (published 2026-07-01) — already what this project pins. |

---

## 1. Infinite scrolling terrain

*(filled in below from research)*

## 2. Noise

*(filled in below from research)*

## 3. Normals

*(filled in below from research)*

## 4. Lighting for the soft look

## 5. Atmosphere / depth

## 6. Camera motion

## 7. Performance

## 8. Version specifics (r185.1)
