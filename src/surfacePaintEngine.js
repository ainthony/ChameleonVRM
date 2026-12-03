import { evaluateBrushPreset } from './kritaBrushes.js';

/**
 * GPU-first 3D surface painting for ChameleonVRM.
 *
 * Brush dabs are instanced and rasterized into a persistent WebGLRenderTarget.
 * Pointer samples are raycast against the selected texture's meshes and mapped
 * to UV coordinates. CPU canvas work happens only once, when a stroke is
 * committed to the editable document.
 */
export class SurfacePaintEngine {
  constructor({ THREE, renderer, camera, canvas, meshes, width = 2048, height = 2048, onLiveTexture, onCommit, onStatus = () => {} }) {
    this.THREE = THREE;
    this.renderer = renderer;
    this.camera = camera;
    this.canvas = canvas;
    this.meshes = meshes || [];
    this.width = Math.max(256, Math.min(width | 0, renderer.capabilities.maxTextureSize || 4096));
    this.height = Math.max(256, Math.min(height | 0, renderer.capabilities.maxTextureSize || 4096));
    this.onLiveTexture = onLiveTexture || (() => {});
    this.onCommit = onCommit || (() => {});
    this.onStatus = onStatus;
    this.raycaster = new THREE.Raycaster();
    this.pointer = new THREE.Vector2();
    this.target = new THREE.WebGLRenderTarget(this.width, this.height, {
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
      samples: 0,
    });
    this.target.texture.name = 'ChameleonVRM live 3D paint';
    // Keep render-target samples in linear working space; the material shader owns compositing.
    this.target.texture.colorSpace = THREE.NoColorSpace;
    this.target.texture.generateMipmaps = false;
    this.target.texture.premultiplyAlpha = false;
    this.scene = new THREE.Scene();
    this.ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 2);
    this.ortho.position.z = 1;
    this.defaultTip = this.whiteTipTexture();
    this.tipTexture = null;
    this.geometry = this.makeInstancedGeometry();
    this.material = this.makeMaterial();
    this.stamps = new THREE.Mesh(this.geometry, this.material);
    this.stamps.frustumCulled = false;
    this.scene.add(this.stamps);
    this.rayHits = [];
    this.pending = [];
    this.raf = 0;
    this.active = false;
    this.stroke = null;
    this.lastSample = null;
    this.liveEnabled = false;
    this.disposed = false;
    this.isDirty = false;
  }

  makeInstancedGeometry() {
    const T = this.THREE;
    const g = new T.InstancedBufferGeometry();
    g.setAttribute('position', new T.Float32BufferAttribute([-1,-1, 1,-1, 1,1, -1,1], 2));
    g.setAttribute('uv', new T.Float32BufferAttribute([0,0, 1,0, 1,1, 0,1], 2));
    g.setIndex([0,1,2, 0,2,3]);
    const max = 256;
    g.setAttribute('iCenter', new T.InstancedBufferAttribute(new Float32Array(max * 2), 2).setUsage(T.DynamicDrawUsage));
    g.setAttribute('iRadius', new T.InstancedBufferAttribute(new Float32Array(max * 2), 2).setUsage(T.DynamicDrawUsage));
    g.setAttribute('iOpacity', new T.InstancedBufferAttribute(new Float32Array(max), 1).setUsage(T.DynamicDrawUsage));
    g.setAttribute('iHardness', new T.InstancedBufferAttribute(new Float32Array(max), 1).setUsage(T.DynamicDrawUsage));
    g.instanceCount = 0;
    return g;
  }

  makeMaterial() {
    return new this.THREE.ShaderMaterial({
      transparent: true,
      depthTest: false,
      depthWrite: false,
      uniforms: { uColor: { value: new this.THREE.Color('#ff4d9d') }, uErase: { value: 0 }, uBrushTip: { value: this.defaultTip }, uHasBrushTip: { value: 0 }, uBrushTipMode: { value: 0 } },
      vertexShader: `
        attribute vec2 iCenter;
        attribute vec2 iRadius;
        attribute float iOpacity;
        attribute float iHardness;
        varying vec2 vStamp;
        varying float vOpacity;
        varying float vHardness;
        void main() {
          vStamp = position;
          vOpacity = iOpacity;
          vHardness = iHardness;
          vec2 p = iCenter * 2.0 - 1.0 + position * iRadius * 2.0;
          gl_Position = vec4(p, 0.0, 1.0);
        }
      `,
      fragmentShader: `
        uniform vec3 uColor;
        uniform float uErase;
        uniform sampler2D uBrushTip;
        uniform float uHasBrushTip;
        uniform float uBrushTipMode;
        varying vec2 vStamp;
        varying float vOpacity;
        varying float vHardness;
        void main() {
          float d = length(vStamp);
          float edge = max(0.001, 1.0 - clamp(vHardness, 0.0, 1.0));
          float coverage = 1.0 - smoothstep(max(0.0, vHardness), 1.0, d);
          vec4 tip = texture2D(uBrushTip, vStamp * 0.5 + 0.5);
          float tipLuma = dot(tip.rgb, vec3(0.2126, 0.7152, 0.0722));
          float tipMask = uBrushTipMode < 0.5 ? tip.a : (uBrushTipMode < 1.5 ? 1.0 - tipLuma : (1.0 - tipLuma) * tip.a);
          coverage *= vOpacity * mix(1.0, tipMask, uHasBrushTip);
          if (coverage <= 0.001) discard;
          gl_FragColor = vec4(uErase > 0.5 ? vec3(1.0) : uColor, coverage);
        }
      `,
      blending: this.THREE.NormalBlending,
      toneMapped: false,
    });
  }

  whiteTipTexture() {
    const texture = new this.THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, this.THREE.RGBAFormat);
    texture.needsUpdate = true;
    return texture;
  }

  async setBrushTip(dataUrl, mode = 0) {
    if (this.disposed) return;
    if (!dataUrl) {
      const previous = this.tipTexture;
      this.tipTexture = null;
      this.material.uniforms.uBrushTip.value = this.defaultTip;
      this.material.uniforms.uHasBrushTip.value = 0;
      this.material.uniforms.uBrushTipMode.value = 0;
      if (previous && previous !== this.defaultTip) previous.dispose();
      return;
    }
    const texture = await new Promise((resolve, reject) => {
      new this.THREE.TextureLoader().load(dataUrl, resolve, undefined, reject);
    });
    // The editor can close while a large tip image is still decoding.
    // Never attach a late texture to a disposed engine.
    if (this.disposed) { texture.dispose?.(); return; }
    texture.colorSpace = this.THREE.NoColorSpace;
    texture.generateMipmaps = true;
    texture.minFilter = this.THREE.LinearMipmapLinearFilter;
    texture.magFilter = this.THREE.LinearFilter;
    texture.needsUpdate = true;
    const previous = this.tipTexture;
    this.tipTexture = texture;
    this.material.uniforms.uBrushTip.value = texture;
    this.material.uniforms.uHasBrushTip.value = 1;
    this.material.uniforms.uBrushTipMode.value = mode;
    if (previous && previous !== this.defaultTip) previous.dispose();
  }

  setMeshes(meshes) { this.meshes = meshes || []; }

  hit(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    this.pointer.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hits = this.raycaster.intersectObjects(this.meshes, true);
    for (const hit of hits) {
      if (!hit.uv || !hit.face || !hit.object?.geometry?.attributes?.position) continue;
      return hit;
    }
    return null;
  }

  begin(event, style) {
    if (this.disposed) return false;
    const hit = this.hit(event.clientX, event.clientY);
    if (!hit) return false;
    this.active = true;
    this.isDirty = false;
    this.pending.length = 0;
    this.material.uniforms.uColor.value.set(style.color || '#ff4d9d');
    this.material.uniforms.uErase.value = style.erase ? 1 : 0;
    this.stroke = {
      id: Date.now() + Math.random(),
      color: style.color || '#ff4d9d',
      width: Math.max(0.5, Number(style.size || 12)),
      opacity: clamp(Number(style.opacity ?? 1), 0, 1),
      hardness: clamp(Number(style.hardness ?? 0.82), 0, 1),
      spacing: clamp(Number(style.spacing ?? 0.16), 0.025, 2),
      brushId: style.brushId || 'round-basic',
      sourceEngine: style.sourceEngine || null,
      rawSettings: style.rawSettings || null,
      points: [],
    };
    this.clearTarget();
    this.onLiveTexture(this.target.texture, true, !!style.erase);
    this.liveEnabled = true;
    this.sampleHit(hit, event, true);
    return true;
  }

  sample(event) {
    if (!this.active || this.disposed) return;
    const hit = this.hit(event.clientX, event.clientY);
    if (!hit) return; // do not paint through empty space / other UV islands
    this.sampleHit(hit, event, false);
  }

  sampleHit(hit, event, first) {
    const uv = hit.uv;
    const pressure = event.pointerType === 'mouse' ? 1 : clamp(Number(event.pressure || 0.5), 0.05, 1);
    const time = performance.now();
    const p = { u: clamp(uv.x, 0, 1), v: clamp(uv.y, 0, 1), pressure, time, tilt: clamp(Math.hypot(Number(event.tiltX || 0), Number(event.tiltY || 0)) / 90, 0, 1), anchor: createSurfaceAnchor(this.THREE, hit, this.meshes) };
    if (this.lastSample) {
      const dt = Math.max(1, time - this.lastSample.time);
      const distance = Math.hypot((p.u - this.lastSample.u) * this.width, (p.v - this.lastSample.v) * this.height);
      p.speed1 = clamp(distance / dt, 0, 1);
      p.speed2 = clamp(distance / (dt * 4), 0, 1);
    } else { p.speed1 = 0; p.speed2 = 0; }
    if (!this.stroke.points.length || first) {
      this.stroke.points.push(p);
      this.queueDab(p, pressure);
    } else {
      const prev = this.lastSample || this.stroke.points[this.stroke.points.length - 1];
      let du = p.u - prev.u, dv = p.v - prev.v;
      // Crossing an atlas seam should not draw a long diagonal through unrelated islands.
      if (Math.abs(du) > 0.5 || Math.abs(dv) > 0.5) {
        this.stroke.points.push(p);
        this.queueDab(p, pressure);
      } else {
        const distancePx = Math.hypot(du * this.width, dv * this.height);
        const dynamics = evaluateBrushPreset(this.stroke, p);
        const stepPx = Math.max(1, dynamics.size * dynamics.spacing * Math.max(0.2, pressure));
        const count = Math.max(1, Math.ceil(distancePx / stepPx));
        for (let i = 1; i <= count; i++) {
          const t = i / count;
          const q = { u: prev.u + du * t, v: prev.v + dv * t, pressure: prev.pressure + (pressure - prev.pressure) * t, speed1: (prev.speed1 || 0) + ((p.speed1 || 0) - (prev.speed1 || 0)) * t, speed2: (prev.speed2 || 0) + ((p.speed2 || 0) - (prev.speed2 || 0)) * t, tilt: (prev.tilt || 0) + ((p.tilt || 0) - (prev.tilt || 0)) * t, time: p.time, anchor: i === count ? p.anchor : null };
          this.queueDab(q, q.pressure);
          if (i === count) this.stroke.points.push(q);
        }
      }
    }
    this.lastSample = p;
  }

  queueDab(point, pressure) {
    const dynamics = evaluateBrushPreset(this.stroke, point);
    const hasMyPaintSettings = !!this.stroke.rawSettings;
    const radius = Math.max(0.5, dynamics.size * 0.5 * (hasMyPaintSettings ? 1 : (0.25 + 0.75 * pressure)));
    this.pending.push({
      center: [point.u, point.v],
      radius: [radius / this.width, radius / this.height],
      opacity: dynamics.opacity * (hasMyPaintSettings ? 1 : pressure),
      hardness: dynamics.hardness,
    });
    if (this.pending.length >= 192) this.flush();
    else if (!this.raf) this.raf = requestAnimationFrame(() => { this.raf = 0; this.flush(); });
  }

  flush() {
    if (!this.pending.length || this.disposed) return;
    const batch = this.pending.splice(0, 256);
    const center = this.geometry.attributes.iCenter.array;
    const radius = this.geometry.attributes.iRadius.array;
    const opacity = this.geometry.attributes.iOpacity.array;
    const hardness = this.geometry.attributes.iHardness.array;
    for (let i = 0; i < batch.length; i++) {
      const d = batch[i];
      center[i * 2] = d.center[0]; center[i * 2 + 1] = d.center[1];
      radius[i * 2] = d.radius[0]; radius[i * 2 + 1] = d.radius[1];
      opacity[i] = d.opacity; hardness[i] = d.hardness;
    }
    this.geometry.attributes.iCenter.needsUpdate = true;
    this.geometry.attributes.iRadius.needsUpdate = true;
    this.geometry.attributes.iOpacity.needsUpdate = true;
    this.geometry.attributes.iHardness.needsUpdate = true;
    this.geometry.instanceCount = batch.length;
    const r = this.renderer;
    const previousTarget = r.getRenderTarget();
    const viewport = r.getViewport(new this.THREE.Vector4()).clone();
    const scissor = r.getScissor(new this.THREE.Vector4()).clone();
    const scissorTest = r.getScissorTest();
    const clearColor = r.getClearColor(new this.THREE.Color()).clone();
    const clearAlpha = r.getClearAlpha();
    const autoClear = r.autoClear;
    try {
      r.autoClear = false;
      r.setClearColor(0x000000, 0);
      r.setRenderTarget(this.target);
      r.setViewport(0, 0, this.width, this.height);
      r.setScissorTest(false);
      if (!this.isDirty) r.clear(true, false, false);
      r.render(this.scene, this.ortho);
      this.isDirty = true;
    } finally {
      r.setRenderTarget(previousTarget);
      r.setViewport(viewport);
      r.setScissor(scissor);
      r.setScissorTest(scissorTest);
      r.setClearColor(clearColor, clearAlpha);
      r.autoClear = autoClear;
    }
    if (this.pending.length) this.flush();
  }

  clearTarget() {
    const r = this.renderer;
    const previous = r.getRenderTarget();
    const viewport = r.getViewport(new this.THREE.Vector4()).clone();
    const scissor = r.getScissor(new this.THREE.Vector4()).clone();
    const scissorTest = r.getScissorTest();
    const clearColor = r.getClearColor(new this.THREE.Color()).clone();
    const clearAlpha = r.getClearAlpha();
    const autoClear = r.autoClear;
    try {
      r.autoClear = false;
      r.setClearColor(0x000000, 0);
      r.setRenderTarget(this.target);
      r.setViewport(0, 0, this.width, this.height);
      r.setScissorTest(false);
      r.clear(true, false, false);
    } finally {
      r.setRenderTarget(previous);
      r.setViewport(viewport); r.setScissor(scissor); r.setScissorTest(scissorTest);
      r.setClearColor(clearColor, clearAlpha); r.autoClear = autoClear;
    }
    this.isDirty = false;
  }

  end() {
    if (!this.active) return;
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
    this.flush();
    this.active = false;
    this.lastSample = null;
    const stroke = this.stroke;
    this.stroke = null;
    if (stroke?.points?.length) this.onCommit(stroke);
    this.onLiveTexture(null, false, false);
    this.liveEnabled = false;
    this.clearTarget();
  }

  cancel() {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0; this.pending.length = 0; this.active = false; this.lastSample = null; this.stroke = null;
    this.onLiveTexture(null, false, false); this.liveEnabled = false; this.clearTarget();
  }

  dispose() {
    if (this.disposed) return;
    this.cancel();
    this.disposed = true;
    this.geometry.dispose(); this.material.dispose(); this.target.dispose();
    this.tipTexture?.dispose?.(); this.defaultTip?.dispose?.();
    this.scene.clear();
  }
}

export function createSurfaceAnchor(THREE, hit, meshes = []) {
  const mesh = hit?.object;
  const face = hit?.face;
  if (!mesh?.geometry?.attributes?.position || !face) return null;
  const position = mesh.worldToLocal(hit.point.clone());
  const attr = mesh.geometry.attributes.position;
  const getVertex = (index) => mesh.getVertexPosition ? mesh.getVertexPosition(index, new THREE.Vector3()) : new THREE.Vector3().fromBufferAttribute(attr, index);
  const a = getVertex(face.a), b = getVertex(face.b), c = getVertex(face.c);
  const bary = new THREE.Triangle().set(a, b, c).getBarycoord(position, new THREE.Vector3());
  if (!bary) return null;
  return { meshUuid: mesh.uuid, meshIndex: (meshes || []).indexOf(mesh), meshName: mesh.name || '', faceIndex: hit.faceIndex, vertices: [face.a, face.b, face.c], barycentric: [bary.x, bary.y, bary.z], uv: [hit.uv.x, hit.uv.y] };
}

export function resolveSurfaceAnchor(THREE, meshes, anchor, camera) {
  if (!anchor) return null;
  const list = meshes || [];
  const mesh = list.find((m) => m.uuid === anchor.meshUuid)
    || (Number.isInteger(anchor.meshIndex) && anchor.meshIndex >= 0 ? list[anchor.meshIndex] : null)
    || list.find((m) => anchor.meshName && m.name === anchor.meshName);
  if (!mesh?.geometry?.attributes?.position) return null;
  const getVertex = (index) => mesh.getVertexPosition ? mesh.getVertexPosition(index, new THREE.Vector3()) : new THREE.Vector3().fromBufferAttribute(mesh.geometry.attributes.position, index);
  const a = getVertex(anchor.vertices[0]), b = getVertex(anchor.vertices[1]), c = getVertex(anchor.vertices[2]);
  const bary = anchor.barycentric;
  const local = a.multiplyScalar(bary[0]).add(b.multiplyScalar(bary[1])).add(c.multiplyScalar(bary[2]));
  const world = mesh.localToWorld(local);
  return camera ? world.project(camera) : world;
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
