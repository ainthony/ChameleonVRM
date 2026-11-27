import * as THREE from 'three';
import { loadMedia } from './media.js';
import { loadFile, saveFile, removeFile } from './storage.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { makePropMaterial } from './flatMaterial.js';

export const PROP_ACCEPT = 'image/*,video/mp4,video/webm,.gif,.apng,.webp,.mp4,.webm,.glb,.gltf,model/gltf-binary,model/gltf+json';

/** Is this a 3D model (.glb, or a self-contained .gltf)? Checked by header, since extensions lie. */
async function isModel(file) {
  const head = new Uint8Array(await file.slice(0, 64).arrayBuffer());
  const text = new TextDecoder().decode(head);
  return text.startsWith('glTF') || (/\.gltf$/i.test(file.name) && text.trimStart().startsWith('{'));
}

/** Load a 3D model as a prop: centred, scaled so its longest side is 1, and drawn unlit like the avatar. */
async function loadModel(file, hsl) {
  const buf = await file.arrayBuffer();
  const gltf = await new GLTFLoader().parseAsync(/\.gltf$/i.test(file.name) ? new TextDecoder().decode(buf) : buf, '');
  const root = gltf.scene;
  const materials = [];
  const swapped = new Map();
  root.traverse((o) => {
    if (!o.isMesh) {
      if (o.isPoints || o.isLine) o.visible = false; // points / lines aren't supported
      return;
    }
    o.frustumCulled = false;
    const list = Array.isArray(o.material) ? o.material : [o.material];
    const out = list.map((src) => {
      if (!swapped.has(src)) {
        const m = makePropMaterial(src.map ?? null, {
          hsl,
          color: src.map ? 0xffffff : (src.color ?? 0xffffff),
          side: src.side,
          transparent: !!src.transparent,
          alphaTest: src.alphaTest || 0,
          vertexColors: !!o.geometry.attributes.color,
        });
        m.userData.base = { opacity: src.opacity ?? 1, transparent: m.transparent, side: src.side };
        m.userData.srcMap = src.map ?? null;
        swapped.set(src, m);
        materials.push(m);
        src.dispose();
      }
      return swapped.get(src);
    });
    o.material = Array.isArray(o.material) ? out : out[0];
  });
  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  if (box.isEmpty()) throw new Error("That model has no meshes to show.");
  const size = box.getSize(new THREE.Vector3());
  const k = 1 / Math.max(size.x, size.y, size.z, 1e-6);
  const centre = box.getCenter(new THREE.Vector3());
  const norm = new THREE.Group();
  norm.add(root);
  norm.scale.setScalar(k);
  norm.position.copy(centre).multiplyScalar(-k);
  const holder = new THREE.Group();
  holder.add(norm);

  let mixer = null;
  if (gltf.animations?.length) {
    mixer = new THREE.AnimationMixer(root);
    mixer.clipAction(gltf.animations[0]).play();
  }
  let last = 0;
  return {
    kind: 'model',
    name: file.name,
    root: holder,
    materials,
    animated: !!mixer,
    update(now) {
      if (!mixer) return;
      mixer.update(last ? Math.min(0.1, (now - last) / 1000) : 0);
      last = now;
    },
    dispose() {
      mixer?.stopAllAction();
      holder.traverse((o) => o.geometry?.dispose());
      for (const m of materials) {
        m.userData.srcMap?.dispose();
        m.dispose();
      }
    },
  };
}

/**
 * Props: images (or animated GIF / video) drawn on a flat plane that follows one of the avatar's bones.
 * They use the same lighting grade as the model, so Lighting in Settings recolours them too.
 *
 * Each prop sits in a "holder" attached to the bone. The holder turns VRM 0.x models around so that, for every
 * model, x is toward the viewer's right, y is up and z is toward the viewer when the avatar faces front.
 * Positions are stored in metres, rotations in degrees.
 */
export const MAX_PROPS = 100;

export const PROP_BONES = [
  ['head', 'Head'],
  ['neck', 'Neck'],
  ['chest', 'Chest'],
  ['upperChest', 'Upper chest'],
  ['spine', 'Spine'],
  ['hips', 'Hips'],
  ['leftShoulder', 'Left shoulder'],
  ['rightShoulder', 'Right shoulder'],
  ['leftUpperArm', 'Left upper arm'],
  ['rightUpperArm', 'Right upper arm'],
  ['leftLowerArm', 'Left lower arm'],
  ['rightLowerArm', 'Right lower arm'],
  ['leftHand', 'Left hand'],
  ['rightHand', 'Right hand'],
  ['leftUpperLeg', 'Left upper leg'],
  ['rightUpperLeg', 'Right upper leg'],
  ['leftFoot', 'Left foot'],
  ['rightFoot', 'Right foot'],
];

const DEFAULTS = { bone: 'head', x: 0, y: 0.25, z: 0.1, rx: 0, ry: 0, rz: 0, size: 0.3, opacity: 1, double: true, visible: true };
const KEYS = ['id', 'name', 'bone', 'x', 'y', 'z', 'rx', 'ry', 'rz', 'size', 'opacity', 'double', 'visible', 'hsl', 'credit'];
const cleanHsl = (v) => ({ h: clamp(v?.h, -180, 180, 0), s: clamp(v?.s, 0, 2, 1), l: clamp(v?.l, -1, 1, 0) });
const clamp = (v, lo, hi, d) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);

export class PropManager {
  constructor() {
    this.props = [];
    this.vrm = null;
    this.sig = '';
    this.nextId = 1;
    this.token = 0;
    this.listeners = new Set();
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit() {
    this.listeners.forEach((fn) => fn(this.props));
  }

  // --------------------------------------------------------------- lifecycle ----
  stateKey() {
    return `chameleon-props:${this.sig}`;
  }
  fileKey(id) {
    return `prop:${this.sig}:${id}`;
  }
  hasSavedState() {
    try {
      return localStorage.getItem(this.stateKey()) !== null;
    } catch {
      return false;
    }
  }

  /** Call after the avatar is on screen. Brings back this avatar's saved props. */
  async attach(vrm, sig) {
    this.release();
    this.vrm = vrm;
    this.sig = sig;
    const token = ++this.token;
    this.indexBones();
    let saved = [];
    try {
      saved = JSON.parse(localStorage.getItem(this.stateKey()) || '[]');
    } catch {
      /* ignore */
    }
    for (const s of saved.slice(0, MAX_PROPS)) {
      let file = null;
      try {
        file = await loadFile(this.fileKey(s.id));
      } catch {
        /* ignore */
      }
      if (token !== this.token) return; // a newer avatar took over
      if (!file) continue;
      try {
        this.nextId = Math.max(this.nextId, (s.id | 0) + 1);
        this.build(s, await this.load(file, s));
      } catch (err) {
        console.warn(`[props] couldn't restore ${s.name}:`, err);
      }
    }
    if (token === this.token) this.emit();
  }

  /** Remove everything from the scene (the saved list stays). Call before the avatar is disposed. */
  /** Every bone in the skeleton (not just the standard humanoid ones), with the rest pose a prop needs to sit upright on it. */
  indexBones() {
    this.bones = new Map(); // id -> { label, node }
    this.rest = new Map(); // node -> { q, s }
    const vrm = this.vrm;
    vrm.scene.updateWorldMatrix(true, true);
    const seen = new Map();
    const q = new THREE.Quaternion();
    const s = new THREE.Vector3();
    // Skin joints, plus every plain node hanging off the humanoid's hips (hair / tail / accessory pivots are often not joints).
    const skeleton = new Set();
    vrm.humanoid?.getRawBoneNode('hips')?.traverse((n) => !n.isMesh && !n.isLight && !n.isCamera && skeleton.add(n));
    vrm.scene.traverse((node) => {
      if (!node.isBone && !skeleton.has(node)) return;
      const name = node.userData.name || node.name || 'bone';
      const n = (seen.get(name) ?? 0) + 1;
      seen.set(name, n);
      this.bones.set(`n:${n > 1 ? `${name}#${n}` : name}`, { label: n > 1 ? `${name} (${n})` : name, node });
      node.getWorldQuaternion(q);
      node.getWorldScale(s);
      this.rest.set(node, { q: q.clone(), s: (s.x + s.y + s.z) / 3 || 1 });
    });
  }

  /** The skeleton's own (raw) node a prop is attached to: where an exported file has to parent it. */
  rawNode(p) {
    return p.bone.startsWith('n:') ? this.bones.get(p.bone)?.node : this.vrm?.humanoid?.getRawBoneNode(p.bone);
  }

  release() {
    for (const p of this.props) this.dispose(p);
    this.props = [];
    this.vrm = null;
    this.token++;
  }

  dispose(p) {
    p.holder.removeFromParent();
    if (!p.model) {
      p.mesh.geometry.dispose();
      p.mesh.material.dispose();
    }
    p.media.dispose();
  }

  /** Read a file as an image / animation / video, or as a 3D model. Carries the prop's recolour uniform. */
  async load(file, settings = {}) {
    const c = cleanHsl(settings.hsl);
    const hsl = { value: new THREE.Vector3((c.h * Math.PI) / 180, c.s, c.l) };
    const media = (await isModel(file)) ? await loadModel(file, hsl) : await loadMedia(file);
    media.hsl = hsl;
    media.file = file; // remembered so undo can bring a deleted prop back
    return media;
  }

  save() {
    try {
      localStorage.setItem(this.stateKey(), JSON.stringify(this.props.map((p) => Object.fromEntries(KEYS.map((k) => [k, p[k]])))));
    } catch {
      /* private mode: ignore */
    }
    this.onCommit?.();
  }

  // ------------------------------------------------------------------- props ----
  build(settings, media) {
    const p = {
      ...DEFAULTS,
      id: settings.id,
      name: settings.name ?? media.name ?? 'Prop',
      bone: PROP_BONES.some(([b]) => b === settings.bone) || this.bones?.has(settings.bone) ? settings.bone : DEFAULTS.bone,
      x: clamp(settings.x, -2, 2, DEFAULTS.x),
      y: clamp(settings.y, -2, 3, DEFAULTS.y),
      z: clamp(settings.z, -2, 2, DEFAULTS.z),
      rx: clamp(settings.rx, -180, 180, 0),
      ry: clamp(settings.ry, -180, 180, 0),
      rz: clamp(settings.rz, -180, 180, 0),
      size: clamp(settings.size, 0.02, 3, DEFAULTS.size),
      opacity: clamp(settings.opacity, 0, 1, 1),
      double: settings.double ?? media.kind !== 'model',
      hsl: cleanHsl(settings.hsl),
      credit: typeof settings.credit === 'string' ? settings.credit.slice(0, 500) : '',
      model: media.kind === 'model',
      visible: settings.visible !== false,
      media,
    };
    if (p.model) {
      p.aspect = 1;
      p.mesh = media.root;
      p.materials = media.materials;
    } else {
      const im = media.texture.image;
      const w = im?.videoWidth || im?.naturalWidth || im?.width || 1;
      const hgt = im?.videoHeight || im?.naturalHeight || im?.height || 1;
      p.aspect = hgt / w;
      p.mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), makePropMaterial(media.texture, { hsl: media.hsl }));
      p.mesh.frustumCulled = false;
      p.materials = [p.mesh.material];
    }
    p.mesh.rotation.order = 'YXZ';
    p.holder = new THREE.Group();
    p.holder.add(p.mesh);
    this.props.push(p);
    this.mount(p);
    this.pose(p);
    return p;
  }

  /** Attach to the chosen bone (or the model root when the avatar lacks that bone). */
  mount(p) {
    const vrm = this.vrm;
    if (!vrm) return;
    p.holder.scale.setScalar(1);
    p.holder.quaternion.identity();
    const custom = p.bone.startsWith('n:') ? this.bones.get(p.bone)?.node : null;
    if (custom) {
      // A raw skeleton bone has its own rest orientation and scale: undo them so left/right/up/down mean the same as on the standard bones.
      const r = this.rest.get(custom);
      p.holder.quaternion.copy(r.q).invert();
      p.holder.scale.setScalar(1 / r.s);
      custom.add(p.holder);
      return;
    }
    const node = vrm.humanoid?.getNormalizedBoneNode(p.bone) ?? vrm.scene;
    // VRM 0.x bone frames face the other way: turn the holder so the prop's axes read the same on every model.
    p.holder.rotation.set(0, vrm.meta?.metaVersion === '1' ? 0 : Math.PI, 0);
    node.add(p.holder);
  }

  pose(p) {
    p.mesh.position.set(p.x, p.y, p.z);
    p.mesh.rotation.set(THREE.MathUtils.degToRad(p.rx), THREE.MathUtils.degToRad(p.ry), THREE.MathUtils.degToRad(p.rz));
    if (p.model) p.mesh.scale.setScalar(p.size);
    else p.mesh.scale.set(p.size, p.size * p.aspect, 1);
    for (const m of p.materials) {
      const base = m.userData.base;
      const transparent = base ? base.transparent || p.opacity < 1 : true;
      const side = p.double ? THREE.DoubleSide : base ? base.side : THREE.FrontSide;
      if (m.transparent !== transparent || m.side !== side) m.needsUpdate = true;
      m.opacity = p.opacity * (base?.opacity ?? 1);
      m.transparent = transparent;
      m.side = side;
    }
    p.media.hsl.value.set((p.hsl.h * Math.PI) / 180, p.hsl.s, p.hsl.l);
    p.mesh.visible = p.visible && p.opacity > 0;
  }

  // ------------------------------------------------------------------ undo ----
  snapshot() {
    return this.props.map((p) => ({
      file: p.media.file ?? null,
      settings: { id: p.id, name: p.name, bone: p.bone, x: p.x, y: p.y, z: p.z, rx: p.rx, ry: p.ry, rz: p.rz, size: p.size, opacity: p.opacity, double: p.double, visible: p.visible, hsl: { ...p.hsl }, credit: p.credit },
    }));
  }

  async restoreSnapshot(snap) {
    const token = this.token;
    const keep = new Set(snap.map((s) => s.settings.id));
    for (const p of [...this.props]) {
      if (keep.has(p.id)) continue;
      this.dispose(p);
      this.props = this.props.filter((x) => x !== p);
      removeFile(this.fileKey(p.id)).catch(() => {});
    }
    const ordered = [];
    for (const s of snap) {
      let p = this.get(s.settings.id);
      if (p) {
        const rebind = s.settings.bone !== p.bone;
        Object.assign(p, s.settings, { hsl: { ...s.settings.hsl } });
        if (rebind) this.mount(p);
        this.pose(p);
      } else if (s.file) {
        try {
          const media = await this.load(s.file, s.settings);
          if (token !== this.token) return;
          p = this.build(s.settings, media);
          saveFile(this.fileKey(p.id), s.file).catch(() => {});
        } catch (err) {
          console.warn('[props] undo could not bring back a prop:', err);
          continue;
        }
      }
      if (p) ordered.push(p);
    }
    this.props = ordered;
    this.save();
    this.emit();
  }

  get(id) {
    return this.props.find((p) => p.id === id);
  }

  /** Add an image / animation. Resolves to the prop; rejects when the file can't be read. */
  async add(file, overrides = {}) {
    if (!this.vrm) throw new Error('Load an avatar first.');
    if (this.props.length >= MAX_PROPS) throw new Error(`You can have up to ${MAX_PROPS} props.`);
    const media = await this.load(file, overrides);
    const id = this.nextId++;
    const p = this.build({ ...overrides, id, name: overrides.name ?? file.name.replace(/\.[^.]+$/, '') }, media);
    saveFile(this.fileKey(id), file).catch(() => {});
    this.save();
    this.emit();
    return p;
  }

  /** Change settings. While dragging pass commit=false (no save / re-render); commit when done. */
  update(id, patch, commit = true) {
    const p = this.get(id);
    if (!p) return;
    const rebind = patch.bone && patch.bone !== p.bone;
    Object.assign(p, patch);
    if (rebind) this.mount(p);
    this.pose(p);
    if (commit) {
      this.save();
      this.emit();
    }
  }

  remove(id) {
    const p = this.get(id);
    if (!p) return;
    this.dispose(p);
    this.props = this.props.filter((x) => x !== p);
    removeFile(this.fileKey(id)).catch(() => {});
    this.save();
    this.emit();
  }

  clear() {
    for (const p of [...this.props]) {
      this.dispose(p);
      removeFile(this.fileKey(p.id)).catch(() => {});
    }
    this.props = [];
    this.save();
    this.emit();
  }

  /** Call every render frame: advances animated props. */
  tick(now) {
    for (const p of this.props) if (p.visible && p.media.animated) p.media.update(now);
  }

  // ------------------------------------------------------------------ presets ----
  /** What an example's preset needs: settings plus the image files, named inside the zip. */
  async exportList() {
    const files = new Map();
    const list = [];
    for (const p of this.props) {
      const f = await loadFile(this.fileKey(p.id)).catch(() => null);
      if (!f) continue;
      const path = `prop-${p.id}-${f.name.replace(/[^\w.-]+/g, '_')}`;
      files.set(path, f);
      const r = (v) => Math.round(v * 1000) / 1000;
      list.push({ file: path, name: p.name, bone: p.bone, x: r(p.x), y: r(p.y), z: r(p.z), rx: p.rx, ry: p.ry, rz: p.rz, size: r(p.size), opacity: r(p.opacity), double: p.double, visible: p.visible, hsl: { ...p.hsl }, ...(p.credit && { credit: p.credit }) });
    }
    return { list, files };
  }

  /** Replace this avatar's props with a preset's. getFile(path) turns a path into a File. */
  async applyList(list, getFile) {
    const token = this.token;
    this.clear();
    for (const spec of (list ?? []).slice(0, MAX_PROPS)) {
      try {
        const file = await getFile(spec.file);
        if (token !== this.token) return;
        await this.add(file, spec);
      } catch (err) {
        console.warn('[props] preset prop failed:', err);
      }
    }
  }
}
