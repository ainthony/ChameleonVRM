import * as THREE from 'three';
import { BLEND_GLSL } from './blend';

/**
 * GPU passes used by the painter. Everything is drawn into render targets in
 * texel space: texel (x, y) = (u * W, v * H), so a stamp at a UV lands on the
 * texel the material samples at that UV, whatever the texture's flipY.
 *
 * Colour convention: layers and the display target hold premultiplied LINEAR
 * colour, so they can be sampled directly by a lit material.
 */

const VERT_FULLSCREEN = /* glsl */ `
in vec2 position;
out vec2 vUv;
void main() {
  vUv = position * 0.5 + 0.5;
  gl_Position = vec4(position, 0.0, 1.0);
}`;

const FRAG_COPY = /* glsl */ `
precision highp float;
uniform sampler2D uSrc;
uniform vec3 uTint;
in vec2 vUv;
out vec4 fragColor;
void main() {
  vec4 c = texture(uSrc, vUv);
  fragColor = vec4(c.rgb * uTint * c.a, c.a);
}`;

const FRAG_PASS = /* glsl */ `
precision highp float;
uniform sampler2D uSrc;
uniform float uStraight; // 1: the source has straight alpha (an image): premultiply it for the layer
in vec2 vUv;
out vec4 fragColor;
void main() {
  vec4 c = texture(uSrc, vUv);
  if (uStraight > 0.5) c.rgb *= c.a;
  fragColor = c;
}`;

/** Premultiplied layer over the destination. */
const FRAG_OVER = /* glsl */ `
precision highp float;
uniform sampler2D uSrc;
uniform float uOpacity;
in vec2 vUv;
out vec4 fragColor;
void main() {
  fragColor = texture(uSrc, vUv) * uOpacity;
}`;

/**
 * A layer blended with what is below it ("the backdrop", premultiplied linear). Writes the layer with its colour
 * replaced by the blend result and its alpha scaled by the opacity, ready to be laid over the backdrop normally:
 * where the backdrop is empty the layer stays as it is, where it is solid it becomes the blend.
 */
const FRAG_BLEND = /* glsl */ `
precision highp float;
uniform sampler2D uSrc;
uniform sampler2D uBack;
uniform float uOpacity;
uniform int uMode;
in vec2 vUv;
out vec4 fragColor;
${BLEND_GLSL}
void main() {
  vec4 s = texture(uSrc, vUv);
  float a = s.a * uOpacity;
  if (a <= 0.0) { fragColor = vec4(0.0); return; }
  vec3 cs = s.rgb / s.a;
  vec4 b = texture(uBack, vUv);
  vec3 cb = b.a > 0.0 ? b.rgb / b.a : vec3(0.0);
  vec3 mixed = mix(cs, blendColor(uMode, cb, cs), b.a);
  fragColor = vec4(mixed * a, a);
}`;

/** The stroke's alpha (red channel) painted with a colour, or erased from the destination. */
const FRAG_STROKE = /* glsl */ `
precision highp float;
uniform sampler2D uStroke;
uniform vec3 uColor;
uniform float uOpacity;
uniform float uErase;
in vec2 vUv;
out vec4 fragColor;
void main() {
  float a = texture(uStroke, vUv).r * uOpacity;
  fragColor = uErase > 0.5 ? vec4(0.0, 0.0, 0.0, a) : vec4(uColor * a, a);
}`;

/** A layer restricted to the shape of another: its pixels times the other's alpha. */
const FRAG_CLIP = /* glsl */ `
precision highp float;
uniform sampler2D uSrc;
uniform sampler2D uShape;
in vec2 vUv;
out vec4 fragColor;
void main() { fragColor = texture(uSrc, vUv) * texture(uShape, vUv).a; }`;

const VERT_STAMP = /* glsl */ `
precision highp float;
in vec2 corner;        // quad corner, -0.5..0.5
in vec4 instA;         // x, y (texels), diameter (texels), angle (radians)
in vec2 instB;         // alpha, height/width ratio
uniform vec2 uSize;    // render target size in texels
out vec2 vLocal;
out float vAlpha;
void main() {
  float c = cos(instA.w);
  float s = sin(instA.w);
  vec2 p = corner * vec2(instA.z, instA.z * instB.y);
  vec2 texel = instA.xy + vec2(c * p.x - s * p.y, s * p.x + c * p.y);
  gl_Position = vec4(texel / uSize * 2.0 - 1.0, 0.0, 1.0);
  vLocal = vec2(corner.x + 0.5, 0.5 - corner.y);
  vAlpha = instB.x;
}`;

const FRAG_STAMP = /* glsl */ `
precision highp float;
uniform sampler2D uTip;
uniform sampler2D uMask;   // UV island ids (nearest); only used when uMaskOn > 0.5
uniform vec2 uSize;
uniform float uMaskOn;
uniform float uIsland;
in vec2 vLocal;
in float vAlpha;
out vec4 fragColor;
void main() {
  float a = texture(uTip, vLocal).r * vAlpha;
  if (a <= 0.0) discard;
  if (uMaskOn > 0.5) {
    float id = texture(uMask, gl_FragCoord.xy / uSize).r * 255.0;
    if (id < 0.5 || abs(id - uIsland) > 0.5) discard; // outside every island, or on another one
  }
  fragColor = vec4(a);
}`;

type Pass = {
  scene: THREE.Scene;
  mesh: THREE.Mesh;
  material: THREE.RawShaderMaterial;
};

const ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

function blendOver(m: THREE.Material) {
  m.blending = THREE.CustomBlending;
  m.blendEquation = THREE.AddEquation;
  m.blendSrc = THREE.OneFactor;
  m.blendDst = THREE.OneMinusSrcAlphaFactor;
  m.transparent = false;
}

function makeFullscreenPass(fragmentShader: string, configure: (m: THREE.RawShaderMaterial) => void): Pass {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
  const material = new THREE.RawShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: VERT_FULLSCREEN,
    fragmentShader,
    depthTest: false,
    depthWrite: false,
  });
  configure(material);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;
  const scene = new THREE.Scene();
  scene.add(mesh);
  return { scene, mesh, material };
}

/** Owns the shader passes and the instanced stamp buffer. One instance per renderer. */
export class GpuPainter {
  readonly renderer: THREE.WebGLRenderer;
  /** Float render targets when the GPU allows them, otherwise 8-bit. */
  readonly floatType: THREE.TextureDataType;
  private readonly passPass: Pass;
  private readonly overPass: Pass;
  private readonly blendPass: Pass;
  private readonly clipPass: Pass;
  private readonly strokePass: Pass;
  private readonly baseOpaquePass: Pass;
  private readonly stampMaterial: THREE.RawShaderMaterial;
  private readonly stampOverMaterial: THREE.RawShaderMaterial;
  private readonly fillMaterial: THREE.RawShaderMaterial;
  private readonly stampScene = new THREE.Scene();
  private readonly stampGeometry = new THREE.InstancedBufferGeometry();
  private stampBuffer: THREE.InstancedInterleavedBuffer;
  private stampCapacity = 0;
  private readonly tipTextures = new Map<string, THREE.DataTexture>();
  private readBack: { target: THREE.WebGLRenderTarget; material: THREE.RawShaderMaterial; geometry: THREE.BufferGeometry; scene: THREE.Scene } | null = null;
  private scratchRT: THREE.WebGLRenderTarget | null = null;
  private readonly pool: THREE.WebGLRenderTarget[] = [];
  readonly stats = { stampsDrawn: 0, drawCalls: 0 };

  constructor(renderer: THREE.WebGLRenderer) {
    this.renderer = renderer;
    // render() would otherwise clear every target to the scene's background colour before
    // drawing, and the passes below blend onto their target. Clears are explicit: see clear().
    renderer.autoClear = false;
    this.floatType = renderer.extensions.has('EXT_color_buffer_float') ? THREE.HalfFloatType : THREE.UnsignedByteType;

    this.passPass = makeFullscreenPass(FRAG_PASS, (m) => {
      m.blending = THREE.NoBlending;
      m.uniforms = { uSrc: { value: null }, uStraight: { value: 0 } };
    });
    this.overPass = makeFullscreenPass(FRAG_OVER, (m) => {
      blendOver(m);
      m.uniforms = { uSrc: { value: null }, uOpacity: { value: 1 } };
    });
    this.blendPass = makeFullscreenPass(FRAG_BLEND, (m) => {
      m.blending = THREE.NoBlending;
      m.uniforms = { uSrc: { value: null }, uBack: { value: null }, uOpacity: { value: 1 }, uMode: { value: 0 } };
    });
    this.clipPass = makeFullscreenPass(FRAG_CLIP, (m) => {
      m.blending = THREE.NoBlending;
      m.uniforms = { uSrc: { value: null }, uShape: { value: null } };
    });
    this.strokePass = makeFullscreenPass(FRAG_STROKE, (m) => {
      blendOver(m);
      m.uniforms = {
        uStroke: { value: null },
        uColor: { value: new THREE.Vector3(1, 1, 1) },
        uOpacity: { value: 1 },
        uErase: { value: 0 },
      };
    });
    this.baseOpaquePass = makeFullscreenPass(FRAG_COPY, (m) => {
      m.blending = THREE.NoBlending;
      m.uniforms = { uSrc: { value: null }, uTint: { value: new THREE.Vector3(1, 1, 1) } };
    });

    // Stamps: max-blended into the stroke buffer, so overlapping dabs never build up
    // past the brush's own alpha. The opacity cap is applied once, when the stroke is shown.
    this.fillMaterial = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: /* glsl */ `
        precision highp float;
        in vec2 position;
        uniform vec2 uSize;
        void main() { gl_Position = vec4(position / uSize * 2.0 - 1.0, 0.0, 1.0); }`,
      fragmentShader: /* glsl */ `
        precision highp float;
        uniform vec3 uColor;
        uniform float uOpacity;
        out vec4 fragColor;
        void main() { fragColor = vec4(uColor * uOpacity, uOpacity); }`,
      uniforms: { uSize: { value: new THREE.Vector2(1, 1) }, uColor: { value: new THREE.Vector3(1, 1, 1) }, uOpacity: { value: 1 } },
      depthTest: false,
      depthWrite: false,
    });
    blendOver(this.fillMaterial);

    this.stampMaterial = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: VERT_STAMP,
      fragmentShader: FRAG_STAMP,
      uniforms: { uTip: { value: null }, uSize: { value: new THREE.Vector2(1, 1) }, uMask: { value: null }, uMaskOn: { value: 0 }, uIsland: { value: 0 } },
      depthTest: false,
      depthWrite: false,
    });
    this.stampMaterial.blending = THREE.CustomBlending;
    this.stampMaterial.blendEquation = THREE.MaxEquation;
    this.stampMaterial.blendSrc = THREE.OneFactor;
    this.stampMaterial.blendDst = THREE.OneFactor;

    // over: src + dst * (1 - srcAlpha), so overlapping stamps build up and keep the tip's texture
    this.stampOverMaterial = this.stampMaterial.clone();
    this.stampOverMaterial.blending = THREE.CustomBlending;
    this.stampOverMaterial.blendEquation = THREE.AddEquation;
    this.stampOverMaterial.blendSrc = THREE.OneFactor;
    this.stampOverMaterial.blendDst = THREE.OneMinusSrcAlphaFactor;

    const corners = [-0.5, -0.5, 0.5, -0.5, 0.5, 0.5, -0.5, -0.5, 0.5, 0.5, -0.5, 0.5];
    this.stampGeometry.setAttribute('corner', new THREE.Float32BufferAttribute(corners, 2));
    // three.js expects a position attribute for bounding volumes; give it the same quad (z = 0)
    const positions: number[] = [];
    for (let i = 0; i < corners.length; i += 2) positions.push(corners[i], corners[i + 1], 0);
    this.stampGeometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    this.stampBuffer = new THREE.InstancedInterleavedBuffer(new Float32Array(0), 6, 1);
    this.stampBuffer.setUsage(THREE.DynamicDrawUsage);
    this.stampGeometry.setAttribute('instA', new THREE.InterleavedBufferAttribute(this.stampBuffer, 4, 0));
    this.stampGeometry.setAttribute('instB', new THREE.InterleavedBufferAttribute(this.stampBuffer, 2, 4));
    const stampMesh = new THREE.Mesh(this.stampGeometry, this.stampMaterial);
    stampMesh.frustumCulled = false;
    this.stampScene.add(stampMesh);
  }

  /** `samples` > 0 gives a multisampled target (antialiased edges), resolved automatically. */
  createTarget(width: number, height: number, mipmaps: boolean, samples = 0): THREE.WebGLRenderTarget {
    const rt = new THREE.WebGLRenderTarget(width, height, {
      type: this.floatType,
      format: THREE.RGBAFormat,
      colorSpace: THREE.NoColorSpace,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: mipmaps,
      minFilter: mipmaps ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      samples,
    });
    rt.texture.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
    return rt;
  }

  /**
   * The stroke buffer. Only one stroke can be in progress, so every target shares one.
   * Reallocated if the size changes.
   */
  scratch(width: number, height: number): THREE.WebGLRenderTarget {
    if (!this.scratchRT || this.scratchRT.width !== width || this.scratchRT.height !== height) {
      this.scratchRT?.dispose();
      this.scratchRT = this.createTarget(width, height, false);
    }
    return this.scratchRT;
  }

  /** A pooled target for undo snapshots, so strokes do not allocate GPU memory. */
  acquire(width: number, height: number): THREE.WebGLRenderTarget {
    const i = this.pool.findIndex((t) => t.width === width && t.height === height);
    if (i >= 0) return this.pool.splice(i, 1)[0];
    return this.createTarget(width, height, false);
  }

  release(rt: THREE.WebGLRenderTarget) {
    if (this.pool.length < 8) this.pool.push(rt);
    else rt.dispose();
  }

  /** Tip texture for a mask, cached by key. */
  tipTexture(key: string, width: number, height: number, mask: Uint8Array): THREE.DataTexture {
    let t = this.tipTextures.get(key);
    if (!t) {
      t = new THREE.DataTexture(mask, width, height, THREE.RedFormat, THREE.UnsignedByteType);
      t.minFilter = THREE.LinearFilter;
      t.magFilter = THREE.LinearFilter;
      t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
      t.generateMipmaps = false;
      t.needsUpdate = true;
      this.tipTextures.set(key, t);
    }
    return t;
  }

  private run(rt: THREE.WebGLRenderTarget | null, pass: Pass) {
    const r = this.renderer;
    r.setRenderTarget(rt);
    // autoClear is off (see constructor), so each pass blends onto exactly what the target held
    r.render(pass.scene, ortho);
    // leave the canvas as the target, so a later plain render() cannot draw into a texture it samples
    r.setRenderTarget(null);
  }

  /** Fill a target with one premultiplied colour (a new layer mask is all white). */
  clearTo(rt: THREE.WebGLRenderTarget, r: number, g: number, b: number, a: number) {
    const rd = this.renderer;
    const prev = rd.getClearColor(new THREE.Color());
    const prevA = rd.getClearAlpha();
    const prevRT = rd.getRenderTarget();
    rd.setRenderTarget(rt);
    rd.setClearColor(new THREE.Color(r, g, b), a);
    rd.clear(true, false, false);
    rd.setClearColor(prev, prevA);
    rd.setRenderTarget(prevRT);
  }

  clear(rt: THREE.WebGLRenderTarget) {
    const r = this.renderer;
    const prev = r.getClearColor(new THREE.Color());
    const prevA = r.getClearAlpha();
    const prevRT = r.getRenderTarget();
    r.setRenderTarget(rt);
    r.setClearColor(0x000000, 0);
    r.clear(true, false, false);
    r.setClearColor(prev, prevA);
    r.setRenderTarget(prevRT); // the app shares this renderer: never leave a paint layer bound
  }

  /** Draw a base texture (sRGB-decoded by the GPU) times a tint into a target. */
  drawBase(dst: THREE.WebGLRenderTarget, src: THREE.Texture, tint: THREE.Vector3) {
    const m = this.baseOpaquePass.material;
    m.uniforms.uSrc.value = src;
    m.uniforms.uTint.value = tint;
    this.run(dst, this.baseOpaquePass);
  }

  copy(src: THREE.Texture, dst: THREE.WebGLRenderTarget) {
    this.passPass.material.uniforms.uSrc.value = src;
    this.passPass.material.uniforms.uStraight.value = 0;
    this.run(dst, this.passPass);
  }

  /** Copy an image (straight alpha, sRGB) into a layer, which holds premultiplied linear colour. */
  copyImage(src: THREE.Texture, dst: THREE.WebGLRenderTarget) {
    this.passPass.material.uniforms.uSrc.value = src;
    this.passPass.material.uniforms.uStraight.value = 1;
    this.run(dst, this.passPass);
    this.passPass.material.uniforms.uStraight.value = 0;
  }

  /** `dst` = `src` blended with `back` (both premultiplied linear) in blend mode `mode` (see blend.ts). */
  blend(dst: THREE.WebGLRenderTarget, src: THREE.Texture, back: THREE.Texture, opacity: number, mode: number) {
    const u = this.blendPass.material.uniforms;
    u.uSrc.value = src;
    u.uBack.value = back;
    u.uOpacity.value = opacity;
    u.uMode.value = mode;
    this.run(dst, this.blendPass);
  }

  /** `dst` = `src` limited to where `shape` has alpha. */
  clipTo(dst: THREE.WebGLRenderTarget, src: THREE.Texture, shape: THREE.Texture) {
    const u = this.clipPass.material.uniforms;
    u.uSrc.value = src;
    u.uShape.value = shape;
    this.run(dst, this.clipPass);
  }

  over(dst: THREE.WebGLRenderTarget, src: THREE.Texture, opacity: number) {
    const m = this.overPass.material;
    m.uniforms.uSrc.value = src;
    m.uniforms.uOpacity.value = opacity;
    this.run(dst, this.overPass);
  }

  /**
   * `lock` (alpha lock): the stroke only recolours pixels that already have paint and leaves every pixel's alpha
   * alone, so erasing does nothing and the layer's silhouette stays as it is.
   */
  strokeOver(dst: THREE.WebGLRenderTarget, stroke: THREE.Texture, color: THREE.Vector3, opacity: number, erase: boolean, lock = false) {
    if (lock && erase) return;
    const m = this.strokePass.material;
    m.blendSrc = lock ? THREE.DstAlphaFactor : erase ? THREE.ZeroFactor : THREE.OneFactor;
    m.blendSrcAlpha = lock ? THREE.ZeroFactor : erase ? THREE.ZeroFactor : THREE.OneFactor;
    m.blendDstAlpha = lock ? THREE.OneFactor : THREE.OneMinusSrcAlphaFactor;
    const u = this.strokePass.material.uniforms;
    u.uStroke.value = stroke;
    u.uColor.value = color;
    u.uOpacity.value = opacity;
    u.uErase.value = erase ? 1 : 0;
    // erase: dst * (1 - a); paint: src + dst * (1 - a) (premultiplied over); lock: src * dst.a + dst * (1 - a), alpha kept
    this.run(dst, this.strokePass);
  }

  /**
   * Fill triangles (texel-space x, y pairs, 6 floats per triangle) with a premultiplied
   * colour over the destination. Used for vector fills.
   */
  fillTriangles(dst: THREE.WebGLRenderTarget, xy: Float32Array, color: THREE.Vector3, opacity: number) {
    if (xy.length < 6) return;
    // three.js reads xyz from the position attribute, so pad the 2D points with z = 0
    const xyz = new Float32Array((xy.length / 2) * 3);
    for (let i = 0, j = 0; i < xy.length; i += 2, j += 3) {
      xyz[j] = xy[i];
      xyz[j + 1] = xy[i + 1];
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(xyz, 3));
    const mat = this.fillMaterial;
    mat.uniforms.uSize.value.set(dst.width, dst.height);
    mat.uniforms.uColor.value.copy(color);
    mat.uniforms.uOpacity.value = opacity;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.frustumCulled = false;
    const scene = new THREE.Scene();
    scene.add(mesh);
    this.run(dst, { scene, mesh, material: mat });
    geo.dispose();
  }

  /**
   * Stamp `count` instances from `data` (6 floats each: x, y, diameter, angle, alpha, ratio)
   * into a stroke buffer.
   */
  /**
   * Stamp tips into a mask. Raster strokes take the maximum of the stamps (a stroke never gets darker
   * where it overlaps itself). Vector strokes accumulate them ("over"), so the tip's texture survives.
   */
  stamp(dst: THREE.WebGLRenderTarget, tip: THREE.Texture, data: Float32Array, count: number, over = false, clip: { mask: THREE.Texture; island: number } | null = null) {
    if (count <= 0) return;
    if (count > this.stampCapacity) {
      this.stampCapacity = Math.max(1024, count * 2);
      this.stampBuffer = new THREE.InstancedInterleavedBuffer(new Float32Array(this.stampCapacity * 6), 6, 1);
      this.stampBuffer.setUsage(THREE.DynamicDrawUsage);
      this.stampGeometry.setAttribute('instA', new THREE.InterleavedBufferAttribute(this.stampBuffer, 4, 0));
      this.stampGeometry.setAttribute('instB', new THREE.InterleavedBufferAttribute(this.stampBuffer, 2, 4));
    }
    this.stampBuffer.array.set(data.subarray(0, count * 6));
    this.stampBuffer.clearUpdateRanges();
    this.stampBuffer.addUpdateRange(0, count * 6);
    this.stampBuffer.needsUpdate = true;
    this.stampGeometry.instanceCount = count;
    this.stampMaterial.uniforms.uTip.value = tip;
    this.stampMaterial.uniforms.uSize.value.set(dst.width, dst.height);
    const material = over ? this.stampOverMaterial : this.stampMaterial;
    material.uniforms.uTip.value = tip;
    material.uniforms.uSize.value.set(dst.width, dst.height);
    material.uniforms.uMask.value = clip ? clip.mask : null;
    material.uniforms.uMaskOn.value = clip ? 1 : 0;
    material.uniforms.uIsland.value = clip ? clip.island : 0;
    this.run(dst, { scene: this.stampScene, mesh: this.stampScene.children[0] as THREE.Mesh, material });
    this.stats.stampsDrawn += count;
    this.stats.drawCalls++;
  }

  /**
   * Read a target as 8-bit sRGB RGBA in image order (row 0 = v 0 = top), for export and for tests.
   * Premultiplied linear is un-premultiplied and encoded to sRGB on the way.
   */
  readSRGB(src: THREE.Texture, width: number, height: number): Uint8Array {
    const r = this.renderer;
    // one target, material and quad are kept for every readback: rebuilding them per call
    // compiled and released programs over and over, which destabilised later draws
    if (!this.readBack || this.readBack.target.width !== width || this.readBack.target.height !== height) {
      this.readBack?.target.dispose();
      this.readBack?.material.dispose();
      this.readBack?.geometry.dispose();
      const target = new THREE.WebGLRenderTarget(width, height, {
        type: THREE.UnsignedByteType,
        colorSpace: THREE.NoColorSpace,
        depthBuffer: false,
      });
      const material = new THREE.RawShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: VERT_FULLSCREEN,
        fragmentShader: /* glsl */ `
          precision highp float;
          uniform sampler2D uSrc;
          in vec2 vUv;
          out vec4 fragColor;
          vec3 enc(vec3 c) { return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }
          void main() {
            vec4 c = texture(uSrc, vUv);
            vec3 rgb = c.a > 0.0 ? c.rgb / c.a : vec3(0.0);
            fragColor = vec4(enc(clamp(rgb, 0.0, 1.0)), c.a);
          }`,
        blending: THREE.NoBlending,
        depthTest: false,
        depthWrite: false,
        uniforms: { uSrc: { value: src } },
      });
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
      const scene = new THREE.Scene();
      scene.add(new THREE.Mesh(geometry, material));
      this.readBack = { target, material, geometry, scene };
      // compile the readback program now: the first draw of a new program could otherwise be skipped,
      // leaving the new target's uninitialised memory to be read back as if it were the picture
      r.compile(scene, ortho);
    }
    const { target, material, scene } = this.readBack;
    material.uniforms.uSrc.value = src;
    r.setRenderTarget(target);
    const kept = { c: r.getClearColor(new THREE.Color()), a: r.getClearAlpha() };
    r.setClearColor(0x000000, 0);
    r.clear(true, false, false);
    r.setClearColor(kept.c, kept.a);
    r.render(scene, ortho);
    const out = new Uint8Array(width * height * 4);
    r.readRenderTargetPixels(target, 0, 0, width, height, out);
    r.setRenderTarget(null);
    // readPixels returns rows bottom-up, i.e. texel row y = v * H in order. The texture
    // convention is v = 0 at the top of the image (glTF), so row y is image row y: no flip.
    return out;
  }

  dispose() {
    for (const t of this.tipTextures.values()) t.dispose();
    this.readBack?.target.dispose();
    this.readBack?.material.dispose();
    this.readBack?.geometry.dispose();
    this.readBack = null;
    this.tipTextures.clear();
    this.scratchRT?.dispose();
    for (const t of this.pool) t.dispose();
    this.pool.length = 0;
    for (const p of [this.passPass, this.overPass, this.strokePass, this.baseOpaquePass]) {
      p.mesh.geometry.dispose();
      p.material.dispose();
    }
    this.stampMaterial.dispose();
    this.fillMaterial.dispose();
    this.stampGeometry.dispose();
  }
}
