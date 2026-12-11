import * as THREE from 'three';
import { BLEND_MODES, blendIndex } from './studio/paint/blend.ts';
import { loadMedia } from './media.js';
import { loadFile, saveFile, removeFile } from './storage.js';
import { whiteTexture, MAX_LAYERS, followCam } from './flatMaterial.js';

/**
 * Everything the texture panel can do to a model.
 *
 * A "group" is one texture as the user sees it: every material sharing the same colour map
 * (or, for colour-only materials, that single material), plus the meshes drawn with it.
 *
 *   hide      hides those meshes - the 3D parts that use the texture
 *   replace   swaps the colour map for another image / animation / video
 *   layers    up to MAX_LAYERS effect layers stacked over the texture, bottom to top. Each is "screen"
 *             (spray) or "uv" (sticks to the model), with its own mask, opacity and on/off switch.
 *             g.effect is the first layer (kept for older callers).
 *
 * Choices are remembered per model (file name + size): flags in localStorage, picked files in IndexedDB.
 */

const unit = (v) => (typeof v === 'number' ? Math.min(1, Math.max(0, v)) : 1);

export const newHsl = () => ({ h: 0, s: 1, l: 0 }); // hue shift (degrees), saturation (x), lightness (-1..1)
const hslActive = (c) => c.h !== 0 || c.s !== 1 || c.l !== 0;
const num = (v, lo, hi, d) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
const cleanHsl = (v) => ({ h: num(v?.h, -180, 180, 0), s: num(v?.s, 0, 2, 1), l: num(v?.l, -1, 1, 0) });
const hsl = {};
/** Same recolour as the shader, for colour-only materials (which have no texture to recolour). */
export function recolorColor(c, v) {
  c.getHSL(hsl, THREE.SRGBColorSpace);
  const l = hsl.l;
  c.setHSL(((hsl.h + v.h / 360) % 1 + 1) % 1, Math.min(1, hsl.s * v.s), v.l > 0 ? l + (1 - l) * v.l : l * (1 + v.l), THREE.SRGBColorSpace);
}

/** "Colorize": take hue and saturation from a colour, keep the texture's own lightness and detail. */
export const newTint = () => ({ on: false, color: '#ff5a9e', amount: 1 });
export const tintActive = (t) => !!t?.on && t.amount > 0;
const cleanTint = (v) => ({ on: !!v?.on, color: /^#[0-9a-f]{6}$/i.test(v?.color) ? v.color : '#ff5a9e', amount: num(v?.amount, 0, 1, 1) });
const tintTmp = new THREE.Color();
const tintHsl = {};
/** [hue 0..1, saturation 0..1] of the tint colour, judged in sRGB like the shader does. */
export function tintHs(t) {
  tintTmp.set(t.color);
  tintTmp.getHSL(tintHsl, THREE.SRGBColorSpace);
  return [tintHsl.h, tintHsl.s];
}
/** The same colorize as the shader, for colour-only materials (which have no texture). */
export function colorizeColor(c, t) {
  const [h, s] = tintHs(t);
  const src = c.clone();
  c.getHSL(hsl, THREE.SRGBColorSpace);
  c.setHSL(h, s, hsl.l, THREE.SRGBColorSpace);
  c.lerpColors(src, c, t.amount);
}

const F = { axis: new THREE.Vector3(), fwd: new THREE.Vector3(), right: new THREE.Vector3(), up: new THREE.Vector3(), r: new THREE.Vector3(), u: new THREE.Vector3(), p: new THREE.Vector3(), q: new THREE.Quaternion(), q2: new THREE.Quaternion(), q3: new THREE.Quaternion() };
const validBlend = (id) => (BLEND_MODES.some((m) => m[0] === id) ? id : 'normal');
/** A Chowder layer that follows a bone: off by default. size is a share of the window height; x / y shift it by a share of its size. */
export const newFollow = () => ({ on: false, bone: 'head', size: 0.4, x: 0, y: 0, rx: 0, ry: 0, rz: 0 });
export const cleanFollow = (f) => {
  const d = newFollow();
  if (!f || typeof f !== 'object') return d;
  return {
    on: f.on === true,
    bone: typeof f.bone === 'string' && f.bone && f.bone.length < 200 ? f.bone : d.bone, // a humanoid bone name, or n:<name> for any other bone of the skeleton
    size: num(f.size, 0.05, 1.5, d.size),
    x: num(f.x, -1, 1, 0),
    y: num(f.y, -1, 1, 0),
    rx: num(f.rx, -180, 180, 0),
    ry: num(f.ry, -180, 180, 0),
    rz: num(f.rz, -180, 180, 0),
  };
};
export const newLayer = (id) => ({ id, on: false, mode: 'screen', blend: 'normal', opacity: 1, speed: 1, follow: newFollow(), layer: null, mask: null });
/** Storage name of a file slot. Layer 0 keeps the original names ('layer', 'mask') so older saves still load. */
const slotName = (layer, kind) => (kind === 'replace' ? 'replace' : layer.id === 0 ? kind : `${kind}${layer.id}`);
const disposeLayer = (l) => {
  l.layer?.dispose();
  l.mask?.dispose();
};

/** A fresh group with every edit at its default. `materials` and `meshes` are filled in by the caller. */
function newGroup(map) {
  const g = {
    materials: [],
    meshes: [],
    map,
    hidden: false,
    opacity: 1,
    replaceOpacity: 1,
    hsl: newHsl(),
    tint: newTint(),
    replaceSpeed: 1,
    replace: null,
    layers: [newLayer(0)],
    nextId: 1,
    open: false,
    paintVisible: true, // texture-paint overlay from the Texture Studio
    paintCanvas: null,
    paintTexture: null,
    paintLive: null, // the painter's own texture while it is open (drawn instead of paintTexture)
    prop: null, // the prop this texture belongs to (props are textures too)
  };
  Object.defineProperty(g, 'effect', { get: () => g.layers[0] });
  return g;
}
const disposeGroup = (g) => {
  g.replace?.dispose();
  g.layers.forEach(disposeLayer);
  g.paintTexture?.dispose();
};

export class TextureManager {
  constructor() {
    this.groups = [];
    this.sig = '';
    this.vrm = null;
    this.listeners = new Set();
    this.token = 0; // guards async restores against a newer model
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit() {
    this.listeners.forEach((fn) => fn(this.groups));
  }

  // ----------------------------------------------------------------- setup ----
  /** Call after applyFlatShading(vrm). Resolves once saved choices have been re-applied. */
  async attach(vrm, sig) {
    this.release();
    this.vrm = vrm;
    this.sig = sig;
    const token = ++this.token;

    const byKey = new Map();
    vrm.scene.traverse((mesh) => {
      if (!mesh.isMesh) return;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const mat of mats) {
        if (!mat.userData.fx) continue; // hidden MToon outline passes
        const id = mat.map ? `map:${mat.map.uuid}` : `mat:${mat.uuid}`;
        let g = byKey.get(id);
        if (!g) {
          g = newGroup(mat.map ?? null);
          g.materials = new Set();
          g.meshes = new Set();
          byKey.set(id, g);
        }
        g.materials.add(mat);
        g.meshes.add(mesh);
      }
    });

    // Names: the texture's own name when it has one, otherwise the material's.
    const used = new Map();
    this.groups = [...byKey.values()].map((g) => {
      g.materials = [...g.materials];
      g.meshes = [...g.meshes];
      g.original = new Map(g.materials.map((m) => [m, { alphaTest: m.alphaTest, transparent: m.transparent, opacity: m.opacity, color: m.color.clone() }]));
      const matNames = g.materials.map((m) => m.name).filter(Boolean);
      g.matNames = [...new Set(matNames)];
      let label = g.map?.name || g.matNames[0] || 'Unnamed texture';
      const n = (used.get(label) ?? 0) + 1;
      used.set(label, n);
      if (n > 1) label = `${label} (${n})`;
      g.label = label;
      g.key = `${g.matNames.slice().sort().join('+')}|${g.map?.name ?? ''}|${n}`;
      return g;
    });
    this.emit();

    await this.restore(token);
  }

  /**
   * Props are textures too: one group per prop material, so every edit and effect works on them. Call after the
   * props change (added, removed, restored); existing groups keep their edits, new ones get their saved state.
   */
  syncProps(pm) {
    this.propMgr = pm;
    if (!this.vrm || pm.sig !== this.sig) return;
    const want = [];
    for (const p of pm.props) (p.materials ?? []).forEach((mat, i) => want.push({ p, mat, i, key: `prop:${p.id}:${i}` }));
    const wanted = new Map(want.map((w) => [w.key, w]));
    const keep = [];
    for (const g of this.groups) {
      const w = g.prop ? wanted.get(g.key) : null;
      if (!g.prop || (w && g.materials[0] === w.mat && g.prop === w.p)) keep.push(g);
      else disposeGroup(g); // the prop is gone (or was rebuilt)
    }
    const have = new Set(keep.map((g) => g.key));
    const fresh = [];
    for (const w of want) {
      if (have.has(w.key)) continue;
      const g = newGroup(w.mat.map ?? null);
      g.prop = w.p;
      g.key = w.key;
      g.materials = [w.mat];
      g.meshes = [];
      w.p.mesh.traverse((o) => {
        if (!o.isMesh) return;
        if ((Array.isArray(o.material) ? o.material : [o.material]).includes(w.mat)) g.meshes.push(o);
      });
      g.matNames = [];
      g.original = new Map([[w.mat, { alphaTest: w.mat.alphaTest, transparent: w.mat.transparent, opacity: w.mat.opacity, color: w.mat.color.clone() }]]);
      fresh.push(g);
    }
    // names: the prop's name, numbered when it has several textures
    for (const g of [...keep, ...fresh]) {
      if (!g.prop) continue;
      const n = g.prop.materials.length;
      g.label = `Prop · ${g.prop.name}${n > 1 ? ` (${Number(g.key.split(':')[2]) + 1}/${n})` : ''}`;
    }
    this.groups = [...keep.filter((g) => !g.prop), ...[...keep.filter((g) => g.prop), ...fresh].sort((a, b) => a.prop.id - b.prop.id || Number(a.key.split(':')[2]) - Number(b.key.split(':')[2]))];
    this.emit();
    if (fresh.length) this.restore(this.token, fresh);
  }

  /** A prop was moved, resized or made more or less opaque: re-derive its textures' edits from its materials. */
  refreshProp(p) {
    for (const g of this.groups) {
      if (g.prop !== p) continue;
      const m = g.materials[0];
      g.original.set(m, { alphaTest: g.original.get(m)?.alphaTest ?? m.alphaTest, transparent: m.transparent, opacity: m.opacity, color: g.original.get(m)?.color ?? m.color.clone() });
      this.apply(g);
    }
  }

  release() {
    for (const g of this.groups) disposeGroup(g);
    this.groups = [];
    this.vrm = null;
  }

  // ------------------------------------------------------------ persistence ----
  fileKey(g, slot) {
    return `tx:${this.sig}:${g.key}:${slot}`;
  }
  stateKey() {
    return `chameleon-tex:${this.sig}`;
  }
  save() {
    try {
      const state = {};
      for (const g of this.groups) {
        const custom = g.layers.length > 1 || g.layers[0].id !== 0 || g.layers.some((l) => l.on || l.mode !== 'screen' || (l.blend ?? 'normal') !== 'normal' || l.opacity !== 1 || l.speed !== 1 || l.follow?.on);
        if (g.hidden || g.paintVisible === false || g.opacity !== 1 || g.replaceOpacity !== 1 || g.replaceSpeed !== 1 || hslActive(g.hsl) || tintActive(g.tint) || custom) {
          state[g.key] = {
            hidden: g.hidden,
            paintVisible: g.paintVisible !== false,
            opacity: g.opacity,
            replaceOpacity: g.replaceOpacity,
            hsl: { ...g.hsl },
            tint: { ...g.tint },
            replaceSpeed: g.replaceSpeed,
            nextId: g.nextId,
            layers: g.layers.map((l) => ({ id: l.id, on: l.on, mode: l.mode, blend: l.blend, opacity: l.opacity, speed: l.speed, follow: { ...l.follow } })),
          };
        }
      }
      localStorage.setItem(this.stateKey(), JSON.stringify(state));
    } catch {
      /* private mode: ignore */
    }
    if (this.groups.some((g) => g.prop)) this.propMgr?.save(); // a prop keeps its recolour with its other settings
    this.onCommit?.();
  }

  // ------------------------------------------------------------------ undo ----
  /** Everything undo needs: plain settings, and the picked files themselves. */
  snapshot() {
    return this.groups.map((g) => ({
      key: g.key,
      hidden: g.hidden,
      opacity: g.opacity,
      replaceOpacity: g.replaceOpacity,
      hsl: { ...g.hsl },
      tint: { ...g.tint },
      replaceSpeed: g.replaceSpeed,
      nextId: g.nextId,
      replace: g.replace?.file ?? null,
      layers: g.layers.map((l) => ({ id: l.id, on: l.on, mode: l.mode, blend: l.blend, opacity: l.opacity, speed: l.speed, follow: { ...l.follow }, layer: l.layer?.file ?? null, mask: l.mask?.file ?? null })),
    }));
  }

  /** Make `layer`'s slot (or the replacement) hold `file`, loading or clearing only when it differs. */
  async syncSlot(g, kind, layer, file) {
    const cur = kind === 'replace' ? g.replace : layer[kind];
    if ((cur?.file ?? null) === file) return;
    const name = slotName(layer, kind);
    if (file) {
      const media = await loadMedia(file);
      media.file = file;
      this.assign(g, kind, media, false, layer);
      saveFile(this.fileKey(g, name), file).catch(() => {});
    } else {
      this.assign(g, kind, null, false, layer);
      removeFile(this.fileKey(g, name)).catch(() => {});
    }
  }

  async restoreSnapshot(snap) {
    const token = this.token;
    for (const s of snap) {
      const g = this.groups.find((x) => x.key === s.key);
      if (!g) continue;
      g.hidden = s.hidden;
      g.opacity = s.opacity;
      g.replaceOpacity = s.replaceOpacity;
      g.hsl = { ...s.hsl };
      g.tint = { ...s.tint };
      g.replaceSpeed = s.replaceSpeed;
      g.nextId = s.nextId;
      const old = g.layers;
      const next = s.layers.map((ls) => {
        const l = old.find((x) => x.id === ls.id) ?? newLayer(ls.id);
        Object.assign(l, { on: ls.on, mode: ls.mode, blend: validBlend(ls.blend), opacity: ls.opacity, speed: ls.speed, follow: cleanFollow(ls.follow) });
        return l;
      });
      for (const l of old) {
        if (next.includes(l)) continue;
        disposeLayer(l);
        for (const kind of ['layer', 'mask']) removeFile(this.fileKey(g, slotName(l, kind))).catch(() => {});
      }
      g.layers = next;
      await this.syncSlot(g, 'replace', g.layers[0], s.replace);
      for (let i = 0; i < next.length; i++) {
        await this.syncSlot(g, 'layer', next[i], s.layers[i].layer);
        await this.syncSlot(g, 'mask', next[i], s.layers[i].mask);
        next[i].layer?.setSpeed?.(next[i].speed);
        next[i].mask?.setSpeed?.(next[i].speed);
      }
      g.replace?.setSpeed?.(g.replaceSpeed);
      if (token !== this.token) return;
      this.apply(g);
    }
    this.save();
    this.emit();
  }

  async restore(token, groups = this.groups) {
    let state = {};
    try {
      state = JSON.parse(localStorage.getItem(this.stateKey()) || '{}');
    } catch {
      /* ignore */
    }
    const read = async (name) => {
      try {
        return await loadFile(this.fileKey(g, name));
      } catch {
        return null;
      }
    };
    let g;
    for (g of groups) {
      const s = state[g.key];
      if (s) {
        g.hidden = !!s.hidden;
        g.paintVisible = s.paintVisible !== false;
        g.opacity = unit(s.opacity);
        g.replaceOpacity = unit(s.replaceOpacity);
        g.hsl = cleanHsl(s.hsl);
        g.tint = cleanTint(s.tint);
        g.replaceSpeed = num(s.replaceSpeed, 0, 4, 1);
        // Older saves had a single effect: on / mode / effectOpacity.
        const saved = Array.isArray(s.layers) && s.layers.length ? s.layers : [{ id: 0, on: s.on, mode: s.mode, opacity: s.effectOpacity }];
        g.layers = saved.slice(0, MAX_LAYERS).map((l) => ({
          ...newLayer(Number.isInteger(l.id) ? l.id : 0),
          on: !!l.on,
          mode: l.mode === 'uv' ? 'uv' : 'screen',
          blend: validBlend(l.blend),
          opacity: unit(l.opacity),
          speed: num(l.speed, 0, 4, 1),
          follow: cleanFollow(l.follow),
        }));
        g.nextId = Math.max(Number.isInteger(s.nextId) ? s.nextId : 0, ...g.layers.map((l) => l.id + 1));
      } else if (g.prop) {
        g.hsl = cleanHsl(g.prop.hsl); // a prop saved before props were textures kept its recolour itself
      }
      try {
        const png = await read('paintPng');
        if (token !== this.token) return;
        if (png) await this.loadPaintBlob(g, png);
      } catch (err) {
        console.warn(`[textures] couldn't restore painting for ${g.label}:`, err);
      }
      const jobs = [['replace', null, 'replace'], ...g.layers.flatMap((l) => [[slotName(l, 'layer'), l, 'layer'], [slotName(l, 'mask'), l, 'mask']])];
      for (const [name, layer, kind] of jobs) {
        const file = await read(name);
        if (token !== this.token) return; // a newer model took over
        if (!file) continue;
        try {
          const m = await loadMedia(file);
          m.file = file; // remembered so undo can put the same file back
          this.assign(g, kind, m, false, layer);
        } catch (err) {
          console.warn(`[textures] couldn't restore ${name} for ${g.label}:`, err);
        }
      }
      this.apply(g);
    }
    if (token === this.token) this.emit();
  }

  // ------------------------------------------------------------- applying ----
  /** Push a group's state onto its materials and meshes. */
  apply(g) {
    // Layers that will actually draw, bottom to top.
    const on = g.layers.filter((l) => l.on && l.layer).slice(0, MAX_LAYERS);
    // Colour-only materials have no texture to recolour, so their colour itself is shifted instead.
    const viaColor = !g.map && !g.replace;
    const wantMap = g.replace?.texture ?? g.map ?? (on.length || g.paintTexture || g.paintLive ? whiteTexture() : null);

    for (const m of g.materials) {
      if (m.map !== wantMap) {
        m.map = wantMap;
        m.needsUpdate = true; // map presence changes the compiled program
      }
      // A replacement image/animation with transparent pixels should cut through the model
      // (like a cutout) instead of drawing them black. Materials already blending keep doing so.
      const o = g.original.get(m);
      const cut = g.replace && !o.transparent ? Math.max(o.alphaTest, 0.5) : o.alphaTest;
      // The cutout test runs on alpha *after* opacity is applied, so below the cutoff everything would
      // vanish. Scale the cutoff by the same opacity so it keeps testing the texture's own alpha.
      const fade = o.opacity * g.opacity * (g.replace ? g.replaceOpacity : 1);
      const testAt = cut * fade;
      if (m.alphaTest !== testAt) {
        if (m.alphaTest > 0 !== testAt > 0) m.needsUpdate = true; // the shader only changes when the test turns on/off
        m.alphaTest = testAt;
      }

      // Transparency slider: blend the material over whatever is behind it.
      const wantOpacity = o.opacity * g.opacity;
      const wantBlend = o.transparent || g.opacity < 1 || (!!g.replace && g.replaceOpacity < 1);
      if (m.opacity !== wantOpacity) m.opacity = wantOpacity;
      if (m.transparent !== wantBlend) {
        m.transparent = wantBlend;
        m.needsUpdate = true;
      }

      if (viaColor) {
        m.color.copy(o.color);
        if (hslActive(g.hsl)) recolorColor(m.color, g.hsl);
        if (tintActive(g.tint)) colorizeColor(m.color, g.tint);
      }

      const fx = m.userData.fx;
      if (!viaColor && tintActive(g.tint)) fx.uTint.value.set(...tintHs(g.tint), g.tint.amount);
      else fx.uTint.value.set(0, 0, 0);
      if (viaColor) fx.uHsl.value.set(0, 1, 0);
      else fx.uHsl.value.set((g.hsl.h * Math.PI) / 180, g.hsl.s, g.hsl.l);
      fx.uBaseAlpha.value = g.replace ? g.replaceOpacity : 1;
      const live = g.paintLive ?? null;
      fx.uPaint.value = live ?? g.paintTexture ?? whiteTexture();
      fx.uPaintPremul.value = live ? 1 : 0;
      fx.uPaintOn.value = g.paintVisible !== false && (live || g.paintTexture) ? 1 : 0;
      for (let i = 0; i < MAX_LAYERS; i++) {
        const l = on[i];
        fx[`uOn${i}`].value = l ? 1 : 0;
        fx[`uMode${i}`].value = l?.mode === 'screen' ? 1 : 0;
        fx[`uFolB${i}`].value.w = l && l.mode === 'screen' && l.follow?.on ? 1 : 0; // the place is set every frame by followBones
        fx[`uLayer${i}`].value = l?.layer.texture ?? whiteTexture();
        fx[`uMask${i}`].value = l?.maskLive ?? l?.mask?.texture ?? whiteTexture();
        fx[`uHasMask${i}`].value = l?.maskLive || l?.mask ? 1 : 0;
        fx[`uAlpha${i}`].value = l ? l.opacity : 1;
        fx[`uBlend${i}`].value = l ? blendIndex(l.blend) : 0;
      }
    }

    // Hide: the mesh itself when this material is all it draws, otherwise just that material.
    for (const mesh of g.meshes) {
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      if (g.prop || mats.length > 1) {
        // a prop's own visibility switch uses its mesh, so hiding goes by material
        for (const m of mats) if (g.materials.includes(m)) m.visible = !g.hidden;
      } else mesh.visible = !g.hidden;
    }
    if (g.prop) g.prop.hsl = { ...g.hsl }; // props are saved, exported and shared with their recolour in hand
  }

  /** kind: 'replace' | 'layer' | 'mask' (the last two belong to `layer`, default the first one). */
  assign(g, kind, media, persistChoice = true, layer = g.layers[0]) {
    if (kind === 'replace') {
      g.replace?.dispose();
      g.replace = media;
      media?.setSpeed?.(g.replaceSpeed);
    } else {
      layer[kind]?.dispose();
      layer[kind] = media;
      media?.setSpeed?.(layer.speed); // a layer's mask follows the layer's speed
      if (kind === 'layer' && media && persistChoice) layer.on = true;
    }
  }

  // ---------------------------------------------------- user-facing actions ----
  setHidden(g, hidden) {
    g.hidden = hidden;
    this.apply(g);
    this.save();
    this.emit();
  }

  /** 0 (invisible) .. 1 (solid). While dragging pass commit=false; commit on release to save. */
  setOpacity(g, value, commit = true, which = 'texture', layer = g.layers[0]) {
    if (which === 'replace') g.replaceOpacity = unit(value);
    else if (which === 'effect') layer.opacity = unit(value);
    else g.opacity = unit(value);
    this.apply(g);
    if (commit) {
      this.save();
      this.emit();
    }
  }

  /** Colorize a texture: patch is any of { on, color: '#rrggbb', amount: 0..1 }. */
  setTint(g, patch, commit = true) {
    g.tint = cleanTint({ ...g.tint, ...patch });
    this.apply(g);
    if (commit) {
      this.save();
      this.emit();
    }
  }

  /** Recolour a texture: patch is any of { h: -180..180 degrees, s: 0..2, l: -1..1 }. */
  setHsl(g, patch, commit = true) {
    g.hsl = cleanHsl({ ...g.hsl, ...patch });
    this.apply(g);
    if (commit) {
      this.save();
      this.emit();
    }
  }

  /** Animation speed, 0 (paused) .. 4x. which: 'replace' (replacement texture) | 'layer' (layer + its mask). */
  setSpeed(g, value, commit = true, which = 'layer', layer = g.layers[0]) {
    const v = num(value, 0, 4, 1);
    if (which === 'replace') {
      g.replaceSpeed = v;
      g.replace?.setSpeed?.(v);
    } else {
      layer.speed = v;
      layer.layer?.setSpeed?.(v);
      layer.mask?.setSpeed?.(v);
    }
    if (commit) {
      this.save();
      this.emit();
    }
  }

  setMode(g, mode, layer = g.layers[0]) {
    layer.mode = mode;
    this.apply(g);
    this.save();
    this.emit();
  }

  /** Chowder layer follows a bone: patch is any of { on, bone, size, x, y }. */
  setFollow(g, patch, commit = true, layer = g.layers[0]) {
    layer.follow = cleanFollow({ ...layer.follow, ...patch });
    this.apply(g);
    if (commit) {
      this.save();
      this.emit();
    }
  }

  /**
   * Call once per frame after the pose is final, before drawing. `boneWorld(bone, out, axis)` fills `out` with the bone's world
   * position and `axis` with where its up points, and returns true, or returns false when the avatar has no such bone. Each following layer is a flat picture
   * facing the camera at the bone (Size is a share of the window height there); Tilt, Turn and Roll turn it from there.
   */
  followBones(camera, boneWorld) {
    let any = false;
    for (const g of this.groups) {
      if (g.layers.some((l) => l.on && l.layer && l.mode === 'screen' && l.follow?.on)) { any = true; break; }
    }
    if (!any) return;
    camera.updateMatrixWorld();
    followCam.invVP.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).invert();
    camera.getWorldPosition(followCam.pos.value);
    camera.getWorldDirection(F.fwd);
    F.right.setFromMatrixColumn(camera.matrixWorld, 0).normalize();
    F.up.setFromMatrixColumn(camera.matrixWorld, 1).normalize();
    const halfTan = Math.tan((camera.fov * Math.PI) / 360) / (camera.zoom || 1);
    for (const g of this.groups) {
      const on = g.layers.filter((l) => l.on && l.layer).slice(0, MAX_LAYERS);
      for (const m of g.materials) {
        const fx = m.userData.fx;
        if (!fx) continue;
        on.forEach((l, i) => {
          if (l.mode !== 'screen' || !l.follow?.on) return;
          const f = l.follow;
          const A = fx[`uFolA${i}`].value;
          const B = fx[`uFolB${i}`].value;
          const C = fx[`uFolC${i}`].value;
          if (!boneWorld(f.bone, F.p, F.axis)) { B.w = 0; return; }
          const depth = F.p.clone().sub(followCam.pos.value).dot(F.fwd);
          if (depth <= 0.01) { B.w = 0; return; }
          const size = Math.max(0.001, f.size * 2 * depth * halfTan);
          const rad = Math.PI / 180;
          // the bone's roll as seen from the camera (how far its up has leaned on screen); its tilt and turn are ignored
          const ax = F.axis.dot(F.right);
          const ay = F.axis.dot(F.up);
          const follow = ax * ax + ay * ay > 1e-4 ? Math.atan2(ax, ay) : 0;
          // tilt about the camera's right axis, turn about its up axis, roll about the line of sight
          F.q.setFromAxisAngle(F.fwd, follow - f.rz * rad)
            .multiply(F.q2.setFromAxisAngle(F.up, f.ry * rad))
            .multiply(F.q3.setFromAxisAngle(F.right, f.rx * rad));
          F.r.copy(F.right).applyQuaternion(F.q);
          F.u.copy(F.up).applyQuaternion(F.q);
          F.p.addScaledVector(F.right, f.x * size).addScaledVector(F.up, f.y * size);
          A.set(F.p.x, F.p.y, F.p.z, size);
          B.set(F.r.x, F.r.y, F.r.z, 1);
          C.copy(F.u);
        });
      }
    }
  }

  setBlend(g, blend, layer = g.layers[0]) {
    layer.blend = validBlend(blend);
    this.apply(g);
    this.save();
    this.emit();
  }

  setEffectOn(g, on, layer = g.layers[0]) {
    layer.on = on;
    this.apply(g);
    this.save();
    this.emit();
  }

  /** kind: 'replace' | 'layer' | 'mask'. Resolves to the media (check .note for warnings). */
  async setFile(g, kind, file, layer = g.layers[0]) {
    const media = await loadMedia(file);
    media.file = file;
    this.assign(g, kind, media, true, layer);
    this.apply(g);
    this.save();
    saveFile(this.fileKey(g, slotName(layer, kind)), file).catch(() => {});
    this.emit();
    return media;
  }

  clearFile(g, kind, layer = g.layers[0]) {
    this.assign(g, kind, null, true, layer);
    this.apply(g);
    this.save();
    removeFile(this.fileKey(g, slotName(layer, kind))).catch(() => {});
    this.emit();
  }

  // ---- stacking ----
  /** New empty layer on top of the stack (null when the stack is full). */
  addLayer(g) {
    if (g.layers.length >= MAX_LAYERS) return null;
    const l = newLayer(g.nextId++);
    g.layers.push(l);
    this.apply(g);
    this.save();
    this.emit();
    return l;
  }

  removeLayer(g, layer) {
    for (const kind of ['layer', 'mask']) removeFile(this.fileKey(g, slotName(layer, kind))).catch(() => {});
    disposeLayer(layer);
    g.layers = g.layers.filter((l) => l !== layer);
    if (!g.layers.length) g.layers.push(newLayer(g.nextId++));
    this.apply(g);
    this.save();
    this.emit();
  }

  /** delta +1 moves the layer up (drawn later, on top of the others); -1 moves it down. */
  moveLayer(g, layer, delta) {
    const i = g.layers.indexOf(layer);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= g.layers.length) return;
    [g.layers[i], g.layers[j]] = [g.layers[j], g.layers[i]];
    this.apply(g);
    this.save();
    this.emit();
  }

  resetGroup(g) {
    if (g.replace) this.clearFile(g, 'replace');
    for (const l of g.layers) {
      for (const kind of ['layer', 'mask']) removeFile(this.fileKey(g, slotName(l, kind))).catch(() => {});
      disposeLayer(l);
    }
    g.layers = [newLayer(0)];
    g.nextId = 1;
    g.hidden = false;
    g.opacity = 1;
    g.replaceOpacity = 1;
    g.hsl = newHsl();
    g.tint = newTint();
    g.replaceSpeed = 1;
    this.apply(g);
    this.save();
    this.emit();
  }

  showAll() {
    for (const g of this.groups) {
      g.hidden = false;
      this.apply(g);
    }
    this.save();
    this.emit();
  }

  // ----------------------------------------------------------- texture paint ----
  /** Show `canvas` (RGBA, straight alpha, image-order rows) over the texture, or remove the overlay with null. */
  setPaintCanvas(g, canvas, { persist = true } = {}) {
    if (!canvas) {
      g.paintTexture?.dispose();
      g.paintTexture = null;
      g.paintCanvas = null;
      if (persist) removeFile(this.fileKey(g, 'paintPng')).catch(() => {});
    } else {
      g.paintCanvas = canvas;
      if (!g.paintTexture) {
        g.paintTexture = new THREE.CanvasTexture(canvas);
        g.paintTexture.colorSpace = THREE.SRGBColorSpace;
        g.paintTexture.flipY = false; // glTF UVs have their origin at the image's top-left
        g.paintTexture.premultiplyAlpha = false;
      } else if (g.paintTexture.image !== canvas) {
        g.paintTexture.dispose(); // size changed: a texture can't be resized in place
        g.paintTexture.image = canvas;
      }
      g.paintTexture.needsUpdate = true;
      if (persist) canvas.toBlob((b) => b && saveFile(this.fileKey(g, 'paintPng'), b).catch(() => {}), 'image/png');
    }
    this.apply(g);
    this.emit();
  }

  async loadPaintBlob(g, blob) {
    const bmp = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    const c = document.createElement('canvas');
    c.width = bmp.width;
    c.height = bmp.height;
    c.getContext('2d').drawImage(bmp, 0, 0);
    bmp.close?.();
    this.setPaintCanvas(g, c, { persist: false });
  }

  /** The painter's own texture for this group (shown live while painting), or null to go back to the saved picture. */
  setPaintLive(g, texture) {
    g.paintLive = texture;
    this.apply(g);
  }

  /** A mask being drawn for one of this group's effect layers, shown live (null when finished). */
  setMaskLive(g, layer, texture) {
    layer.maskLive = texture;
    this.apply(g);
  }

  setPaintVisible(g, on) {
    g.paintVisible = !!on;
    this.apply(g);
    this.save();
    this.emit();
  }

  /** True once the user (or a preset) has changed anything for this model. */
  hasSavedState() {
    try {
      return localStorage.getItem(this.stateKey()) !== null;
    } catch {
      return false;
    }
  }

  /**
   * Apply an example's preset:
   *   { textures: [{ texture, hidden, opacity, hsl: { h, s, l }, replace, replaceOpacity,
   *                  layers: [{ layer, mask, mode, on, opacity }, ...] }] }   (layers bottom to top)
   * `texture` is a texture's key or its name as shown in the panel; file fields are paths that
   * `getFile(path)` turns into a File. Older single-effect presets (layer, mask, mode, on,
   * effectOpacity directly on the texture) still work. The result is saved like any other choice.
   */
  async applyPreset(preset, getFile) {
    const token = this.token;
    const load = async (g, kind, path, layer) => {
      try {
        const file = await getFile(path);
        if (token !== this.token) return false;
        await this.setFile(g, kind, file, layer);
      } catch (err) {
        console.warn(`[textures] preset ${kind} for ${g.label}:`, err);
      }
      return token === this.token;
    };
    for (const t of preset?.textures ?? []) {
      const g = this.groups.find((x) => x.key === t.texture || x.label === t.texture);
      if (!g) continue;
      if (typeof t.hidden === 'boolean') g.hidden = t.hidden;
      if (typeof t.opacity === 'number') g.opacity = unit(t.opacity);
      if (typeof t.replaceOpacity === 'number') g.replaceOpacity = unit(t.replaceOpacity);
      if (t.hsl) g.hsl = cleanHsl(t.hsl);
      if (t.tint) g.tint = cleanTint(t.tint);
      if (typeof t.replaceSpeed === 'number') g.replaceSpeed = num(t.replaceSpeed, 0, 4, 1);
      if (t.replace && !(await load(g, 'replace', t.replace))) return;

      const specs = Array.isArray(t.layers)
        ? t.layers.slice(0, MAX_LAYERS)
        : t.layer || t.mask || t.mode || typeof t.on === 'boolean' || typeof t.effectOpacity === 'number'
          ? [{ layer: t.layer, mask: t.mask, mode: t.mode, on: t.on, opacity: t.effectOpacity }]
          : [];
      if (Array.isArray(t.layers)) {
        for (const l of g.layers) {
          for (const kind of ['layer', 'mask']) removeFile(this.fileKey(g, slotName(l, kind))).catch(() => {});
          disposeLayer(l);
        }
        g.layers = [];
        g.nextId = 0;
      }
      specs.forEach((spec, i) => (g.layers[i] ??= newLayer(g.nextId++)));
      if (!g.layers.length) g.layers.push(newLayer(g.nextId++));
      for (const [i, spec] of specs.entries()) {
        const l = g.layers[i];
        if (spec.mode) l.mode = spec.mode === 'uv' ? 'uv' : 'screen';
        if (spec.blend) l.blend = validBlend(spec.blend);
        if (typeof spec.opacity === 'number') l.opacity = unit(spec.opacity);
        if (typeof spec.speed === 'number') l.speed = num(spec.speed, 0, 4, 1);
        if (spec.follow) l.follow = cleanFollow(spec.follow);
        if (spec.layer && !(await load(g, 'layer', spec.layer, l))) return;
        if (spec.mask && !(await load(g, 'mask', spec.mask, l))) return;
        if (typeof spec.on === 'boolean') l.on = spec.on && !!l.layer;
      }
      this.apply(g);
    }
    this.save();
    this.emit();
  }

  /** Put every texture back to the model's own look. */
  resetAll() {
    for (const g of this.groups) this.resetGroup(g);
  }

  /** What an example's preset.json would contain for the current look, plus the files it needs. */
  async exportPreset() {
    const textures = [];
    const files = new Map(); // path in zip -> File
    const r2 = (v) => Math.round(v * 100) / 100;
    const grab = async (g, name) => {
      const f = await loadFile(this.fileKey(g, name)).catch(() => null);
      if (!f) return null;
      const path = `${g.label.replace(/[^\w.-]+/g, '_')}-${name}-${f.name.replace(/[^\w.-]+/g, '_')}`;
      files.set(path, f);
      return path;
    };
    for (const g of this.groups) {
      const t = {};
      if (g.hidden) t.hidden = true;
      if (g.opacity !== 1) t.opacity = r2(g.opacity);
      if (g.replaceOpacity !== 1) t.replaceOpacity = r2(g.replaceOpacity);
      if (g.replaceSpeed !== 1) t.replaceSpeed = r2(g.replaceSpeed);
      if (hslActive(g.hsl)) t.hsl = { h: Math.round(g.hsl.h), s: r2(g.hsl.s), l: r2(g.hsl.l) };
      if (tintActive(g.tint)) t.tint = { on: true, color: g.tint.color, amount: r2(g.tint.amount) };
      if (g.replace) {
        const path = await grab(g, 'replace');
        if (path) t.replace = path;
      }
      const layers = [];
      for (const l of g.layers) {
        if (!l.layer) continue;
        const spec = { layer: await grab(g, slotName(l, 'layer')), mode: l.mode, on: l.on };
        if (l.blend && l.blend !== 'normal') spec.blend = l.blend;
        if (l.opacity !== 1) spec.opacity = r2(l.opacity);
        if (l.speed !== 1) spec.speed = r2(l.speed);
        if (l.follow?.on) spec.follow = { on: true, bone: l.follow.bone, size: r2(l.follow.size), x: r2(l.follow.x), y: r2(l.follow.y), rx: Math.round(l.follow.rx), ry: Math.round(l.follow.ry), rz: Math.round(l.follow.rz) };
        if (l.mask) spec.mask = await grab(g, slotName(l, 'mask'));
        if (spec.layer) layers.push(spec);
      }
      if (layers.length) t.layers = layers;
      if (Object.keys(t).length) textures.push({ texture: g.key, ...t });
    }
    return { textures, files };
  }

  /** Call every render frame: advances animated textures. */
  tick(now) {
    for (const g of this.groups) {
      g.replace?.update(now);
      for (const l of g.layers) {
        if (!l.on) continue;
        l.layer?.update(now);
        l.mask?.update(now);
      }
    }
  }
}
