import * as THREE from 'three';
import { loadMedia } from './media.js';
import { loadFile, saveFile, removeFile } from './storage.js';
import { whiteTexture, MAX_LAYERS } from './flatMaterial.js';
import { copyPaintData, emptyPaintData, hasPaint, imageSize, renderArtwork, renderMaskBase } from './vectorPaint.js';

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

export const newLayer = (id) => ({ id, on: false, mode: 'screen', opacity: 1, speed: 1, layer: null, mask: null, maskBase: null, maskPaintData: null, maskPaintTexture: null, maskInverted: false });
/** Storage name of a file slot. Layer 0 keeps the original names ('layer', 'mask') so older saves still load. */
const slotName = (layer, kind) => (kind === 'replace' ? 'replace' : layer.id === 0 ? kind : `${kind}${layer.id}`);
const disposeLayer = (l) => {
  l._maskEditRevision = (l._maskEditRevision ?? 0) + 1;
  l.layer?.dispose();
  const uniqueMedia = new Set([l.mask, l.maskBase]);
  for (const media of uniqueMedia) media?.dispose?.();
  l.maskPaintTexture?.dispose?.();
  l.maskPaintTexture = null;
};

function resizePaintDocument(input, width, height) {
  const data = copyPaintData(input);
  const oldW = Number(data.canvasWidth) || width;
  const oldH = Number(data.canvasHeight) || height;
  if (oldW !== width || oldH !== height) {
    const sx = width / oldW, sy = height / oldH, sw = Math.sqrt(sx * sy);
    if (data.symmetry) { if (Number.isFinite(data.symmetry.x)) data.symmetry.x *= sx; if (Number.isFinite(data.symmetry.y)) data.symmetry.y *= sy; }
    for (const layer of data.layers) {
      for (const obj of layer.objects ?? []) {
        if (obj.type === 'path') {
          for (const point of obj.points ?? []) {
            point.x *= sx; point.y *= sy;
            for (const key of ['in', 'out']) if (point[key]) { point[key].x *= sx; point[key].y *= sy; }
          }
        } else {
          obj.x *= sx; obj.y *= sy;
          if (Number.isFinite(obj.w)) obj.w *= sx;
          if (Number.isFinite(obj.h)) obj.h *= sy;
          if (obj.fontSize) obj.fontSize *= sw;
        }
      }
      for (const stroke of layer.strokes ?? []) {
        for (const point of stroke.points ?? []) { point.x *= sx; point.y *= sy; }
        stroke.width *= sw;
      }
    }
  }
  data.canvasWidth = width; data.canvasHeight = height;
  return data;
}

function copyTextureSettings(target, source) {
  if (!source) return;
  target.colorSpace = source.colorSpace || THREE.SRGBColorSpace;
  target.flipY = source.flipY;
  target.wrapS = source.wrapS; target.wrapT = source.wrapT;
  target.magFilter = source.magFilter; target.minFilter = source.minFilter;
  target.anisotropy = source.anisotropy;
  target.mapping = source.mapping;
  target.offset.copy(source.offset); target.repeat.copy(source.repeat);
  target.center.copy(source.center); target.rotation = source.rotation;
  target.matrixAutoUpdate = source.matrixAutoUpdate;
  if (!source.matrixAutoUpdate) target.matrix.copy(source.matrix);
}

export class TextureManager {
  constructor() {
    this.groups = [];
    this.sig = '';
    this.vrm = null;
    this.listeners = new Set();
    this.token = 0; // guards async restores against a newer model
    // Embedded image layers may finish decoding after the first canvas bake (for example
    // after reopening a saved avatar). Re-bake once the image is ready so they reach the
    // live material and any subsequent VRM export.
    if (typeof window !== 'undefined') window.addEventListener('vector-paint-image-ready', () => {
      for (const group of this.groups) {
        if (group.paintData?.layers?.some((layer) => layer.objects?.some((object) => object.type === 'image'))) {
          this.updatePaintTexture(group);
          this.apply(group);
        }
        for (const target of ['base', 'replace']) {
          const doc = target === 'base' ? group.basePaintData : group.replacePaintData;
          if (doc?.layers?.some((layer) => layer.objects?.some((object) => object.type === 'image'))) this.updateSourcePaintTexture(group, target);
        }
        for (const layer of group.layers ?? []) {
          if (!layer.maskPaintData?.layers?.some((paintLayer) => paintLayer.objects?.some((object) => object.type === 'image'))) continue;
          this.rebuildPaintMaskPreview(group, layer).catch((err) => console.warn('[textures] mask image layer preview update failed:', err));
        }
      }
    });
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
          g = {
            materials: new Set(),
            meshes: new Set(),
            map: mat.map ?? null,
            hidden: false,
            paintVisible: true,
            opacity: 1,
            replaceOpacity: 1,
            hsl: newHsl(),
            tint: newTint(),
            replaceSpeed: 1,
            replace: null,
            layers: [newLayer(0)],
            nextId: 1,
            paintData: emptyPaintData(),
            paintCanvas: null,
            paintTexture: null,
            livePaintTexture: null,
            livePaintErase: false,
            basePaintData: emptyPaintData(),
            replacePaintData: emptyPaintData(),
            basePaintCanvas: null,
            replacePaintCanvas: null,
            basePaintTexture: null,
            replacePaintTexture: null,
            replacePaintBaseMedia: null,
            basePaintLocked: true,
            replacePaintLocked: true,
            paintPreviewTarget: 'auto',
            open: false,
          };
          Object.defineProperty(g, 'effect', { get: () => g.layers[0] });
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

  release() {
    for (const g of this.groups) {
      g.replace?.dispose();
      g.layers.forEach(disposeLayer);
      g.paintTexture?.dispose();
      g.basePaintTexture?.dispose();
      g.replacePaintTexture?.dispose();
      g.replacePaintBaseMedia?.dispose?.();
    }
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
        const custom = g.layers.length > 1 || g.layers[0].id !== 0 || g.layers.some((l) => l.on || l.mode !== 'screen' || l.opacity !== 1 || l.speed !== 1 || l.maskInverted || hasPaint(l.maskPaintData) || !!l.maskBase?.file);
        if (g.hidden || g.paintVisible === false || g.basePaintLocked === false || g.replacePaintLocked === false || g.opacity !== 1 || g.replaceOpacity !== 1 || g.replaceSpeed !== 1 || hslActive(g.hsl) || tintActive(g.tint) || custom) {
          state[g.key] = {
            hidden: g.hidden,
            paintVisible: g.paintVisible !== false,
            basePaintLocked: g.basePaintLocked !== false,
            replacePaintLocked: g.replacePaintLocked !== false,
            opacity: g.opacity,
            replaceOpacity: g.replaceOpacity,
            hsl: { ...g.hsl },
            tint: { ...g.tint },
            replaceSpeed: g.replaceSpeed,
            nextId: g.nextId,
            layers: g.layers.map((l) => ({ id: l.id, on: l.on, mode: l.mode, opacity: l.opacity, speed: l.speed, maskInverted: !!l.maskInverted })),
          };
        }
      }
      localStorage.setItem(this.stateKey(), JSON.stringify(state));
    } catch {
      /* private mode: ignore */
    }
    this.onCommit?.();
  }

  // ------------------------------------------------------------------ undo ----
  /** Everything undo needs: plain settings, and the picked files themselves. */
  snapshot() {
    return this.groups.map((g) => ({
      key: g.key,
      hidden: g.hidden,
      paintVisible: g.paintVisible !== false,
      opacity: g.opacity,
      replaceOpacity: g.replaceOpacity,
      hsl: { ...g.hsl },
      tint: { ...g.tint },
      paintData: copyPaintData(g.paintData),
      basePaintData: copyPaintData(g.basePaintData),
      replacePaintData: copyPaintData(g.replacePaintData),
      replacePaintBase: g.replacePaintBaseMedia?.file ?? null,
      basePaintLocked: g.basePaintLocked !== false,
      replacePaintLocked: g.replacePaintLocked !== false,
      replaceSpeed: g.replaceSpeed,
      nextId: g.nextId,
      replace: g.replace?.file ?? null,
      layers: g.layers.map((l) => ({ id: l.id, on: l.on, mode: l.mode, opacity: l.opacity, speed: l.speed, maskInverted: !!l.maskInverted, layer: l.layer?.file ?? null, mask: l.mask?.file ?? null, maskBase: l.maskBase?.file ?? null, maskPaintData: l.maskPaintData ? copyPaintData(l.maskPaintData) : null })),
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

  /** Persist and restore the captured still frame used when painting an animated replacement. */
  async syncFrozenReplacementBase(g, file) {
    if ((g.replacePaintBaseMedia?.file ?? null) === file) return;
    g.replacePaintBaseMedia?.dispose?.();
    g.replacePaintBaseMedia = null;
    if (file) {
      const media = await loadMedia(file);
      media.file = file;
      g.replacePaintBaseMedia = media;
      await saveFile(this.fileKey(g, 'paintReplaceBase'), file);
    } else {
      await removeFile(this.fileKey(g, 'paintReplaceBase'));
    }
  }

  async restoreSnapshot(snap) {
    const token = this.token;
    for (const s of snap) {
      const g = this.groups.find((x) => x.key === s.key);
      if (!g) continue;
      g.hidden = s.hidden;
      g.paintVisible = s.paintVisible !== false;
      g.opacity = s.opacity;
      g.replaceOpacity = s.replaceOpacity;
      g.hsl = { ...s.hsl };
      g.tint = { ...s.tint };
      g.paintData = copyPaintData(s.paintData ?? g.paintData);
      g.basePaintData = copyPaintData(s.basePaintData ?? g.basePaintData ?? emptyPaintData());
      g.replacePaintData = copyPaintData(s.replacePaintData ?? g.replacePaintData ?? emptyPaintData());
      g.basePaintLocked = s.basePaintLocked !== false;
      g.replacePaintLocked = s.replacePaintLocked !== false;
      saveFile(this.paintKey(g), copyPaintData(g.paintData)).catch(() => {});
      saveFile(this.texturePaintKey(g, 'base'), copyPaintData(g.basePaintData)).catch(() => {});
      saveFile(this.texturePaintKey(g, 'replace'), copyPaintData(g.replacePaintData)).catch(() => {});
      g.replaceSpeed = s.replaceSpeed;
      g.nextId = s.nextId;
      const old = g.layers;
      const next = s.layers.map((ls) => {
        const l = old.find((x) => x.id === ls.id) ?? newLayer(ls.id);
        Object.assign(l, { on: ls.on, mode: ls.mode, opacity: ls.opacity, speed: ls.speed, maskInverted: !!ls.maskInverted, maskPaintData: ls.maskPaintData ? copyPaintData(ls.maskPaintData) : null });
        return l;
      });
      for (const l of old) {
        if (next.includes(l)) continue;
        this.queueMaskPaintCleanup(g, l).catch((err) => console.warn('[textures] removed layer mask cleanup failed:', err));
        disposeLayer(l);
        for (const kind of ['layer', 'mask']) removeFile(this.fileKey(g, slotName(l, kind))).catch(() => {});
      }
      g.layers = next;
      await this.syncSlot(g, 'replace', g.layers[0], s.replace);
      await this.syncFrozenReplacementBase(g, s.replacePaintBase ?? null);
      for (let i = 0; i < next.length; i++) {
        next[i]._maskEditRevision = (next[i]._maskEditRevision ?? 0) + 1;
        this.clearPaintMaskPreview(g, next[i], false);
        await this.queueMaskPaintCleanup(g, next[i]).catch(() => {});
        next[i].maskBase?.dispose?.();
        next[i].maskBase = null;
        await this.syncSlot(g, 'layer', next[i], s.layers[i].layer);
        await this.syncSlot(g, 'mask', next[i], s.layers[i].mask);
        await this.syncSlot(g, 'maskBase', next[i], s.layers[i].maskBase ?? null);
        if (next[i].maskPaintData) saveFile(this.fileKey(g, slotName(next[i], 'maskPaint')), copyPaintData(next[i].maskPaintData)).catch(() => {});
        else removeFile(this.fileKey(g, slotName(next[i], 'maskPaint'))).catch(() => {});
        next[i].layer?.setSpeed?.(next[i].speed);
        next[i].mask?.setSpeed?.(next[i].speed);
        await this.restoreLegacyMaskSource(next[i]);
        await this.rebuildPaintMaskPreview(g, next[i]);
      }
      g.replace?.setSpeed?.(g.replaceSpeed);
      this.updatePaintTexture(g);
      this.updateSourcePaintTexture(g, 'base');
      this.updateSourcePaintTexture(g, 'replace');
      if (token !== this.token) return;
      this.apply(g);
    }
    this.save();
    this.emit();
  }

  async restore(token) {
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
    for (g of this.groups) {
      const s = state[g.key];
      if (s) {
        g.hidden = !!s.hidden;
        g.paintVisible = s.paintVisible !== false;
        g.basePaintLocked = s.basePaintLocked !== false;
        g.replacePaintLocked = s.replacePaintLocked !== false;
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
          opacity: unit(l.opacity),
          speed: num(l.speed, 0, 4, 1),
          maskInverted: !!l.maskInverted,
        }));
        g.nextId = Math.max(Number.isInteger(s.nextId) ? s.nextId : 0, ...g.layers.map((l) => l.id + 1));
      }
      try {
        const savedPaint = await loadFile(this.fileKey(g, 'paint'));
        if (savedPaint) g.paintData = copyPaintData(savedPaint);
        const savedBasePaint = await loadFile(this.fileKey(g, 'paintBase'));
        if (savedBasePaint) g.basePaintData = copyPaintData(savedBasePaint);
        const savedReplacePaint = await loadFile(this.fileKey(g, 'paintReplace'));
        if (savedReplacePaint) g.replacePaintData = copyPaintData(savedReplacePaint);
      } catch (err) { console.warn(`[textures] couldn't restore painting for ${g.label}:`, err); }
      for (const layer of g.layers) {
        try {
          const savedMaskPaint = await loadFile(this.fileKey(g, slotName(layer, 'maskPaint')));
          layer.maskPaintData = savedMaskPaint ? copyPaintData(savedMaskPaint) : null;
        } catch (err) { console.warn(`[textures] couldn't restore editable mask artwork for ${g.label}:`, err); }
      }
      const jobs = [['replace', null, 'replace'], ...g.layers.flatMap((l) => [[slotName(l, 'layer'), l, 'layer'], [slotName(l, 'mask'), l, 'mask'], [slotName(l, 'maskBase'), l, 'maskBase']])];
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
      const savedFrozenReplacementBase = await loadFile(this.fileKey(g, 'paintReplaceBase')).catch(() => null);
      if (savedFrozenReplacementBase) {
        try { await this.syncFrozenReplacementBase(g, savedFrozenReplacementBase); }
        catch (err) { console.warn(`[textures] couldn't restore frozen replacement frame for ${g.label}:`, err); }
      }
      for (const layer of g.layers) {
        await this.restoreLegacyMaskSource(layer);
        await this.rebuildPaintMaskPreview(g, layer);
      }
      this.updatePaintTexture(g);
      this.updateSourcePaintTexture(g, 'base');
      this.updateSourcePaintTexture(g, 'replace');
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
    const paintVisible = g.paintVisible !== false;
    const effectiveBaseMap = paintVisible && g.basePaintTexture ? g.basePaintTexture : g.map;
    const effectiveReplaceMap = paintVisible && g.replacePaintTexture ? g.replacePaintTexture : g.replace?.texture;
    const previewTarget = g.paintPreviewTarget ?? 'auto';
    const showReplacement = !!g.replace && previewTarget !== 'base';
    const activeMap = previewTarget === 'base' ? effectiveBaseMap : showReplacement ? effectiveReplaceMap : effectiveBaseMap;
    const wantMap = activeMap ?? (on.length || g.paintTexture || g.livePaintTexture ? whiteTexture() : null);

    for (const m of g.materials) {
      if (m.map !== wantMap) {
        m.map = wantMap;
        m.needsUpdate = true; // map presence changes the compiled program
      }
      // A replacement image/animation with transparent pixels should cut through the model
      // (like a cutout) instead of drawing them black. Materials already blending keep doing so.
      const o = g.original.get(m);
      const cut = showReplacement && !o.transparent ? Math.max(o.alphaTest, 0.5) : o.alphaTest;
      // The cutout test runs on alpha *after* opacity is applied, so below the cutoff everything would
      // vanish. Scale the cutoff by the same opacity so it keeps testing the texture's own alpha.
      const fade = o.opacity * g.opacity * (showReplacement ? g.replaceOpacity : 1);
      const testAt = cut * fade;
      if (m.alphaTest !== testAt) {
        if (m.alphaTest > 0 !== testAt > 0) m.needsUpdate = true; // the shader only changes when the test turns on/off
        m.alphaTest = testAt;
      }

      // Transparency slider: blend the material over whatever is behind it.
      const wantOpacity = o.opacity * g.opacity;
      const wantBlend = o.transparent || g.opacity < 1 || (showReplacement && g.replaceOpacity < 1);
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
      fx.uPaint.value = g.paintTexture ?? whiteTexture();
      fx.uPaintOn.value = paintVisible && g.paintTexture && hasPaint(g.paintData) ? 1 : 0;
      fx.uLivePaint.value = g.livePaintTexture ?? whiteTexture();
      fx.uLivePaintOn.value = g.livePaintTexture ? 1 : 0;
      fx.uLivePaintErase.value = g.livePaintErase ? 1 : 0;
      if (!viaColor && tintActive(g.tint)) fx.uTint.value.set(...tintHs(g.tint), g.tint.amount);
      else fx.uTint.value.set(0, 0, 0);
      if (viaColor) fx.uHsl.value.set(0, 1, 0);
      else fx.uHsl.value.set((g.hsl.h * Math.PI) / 180, g.hsl.s, g.hsl.l);
      fx.uBaseAlpha.value = showReplacement ? g.replaceOpacity : 1;
      for (let i = 0; i < MAX_LAYERS; i++) {
        const l = on[i];
        fx[`uOn${i}`].value = l ? 1 : 0;
        fx[`uMode${i}`].value = l?.mode === 'screen' ? 1 : 0;
        fx[`uLayer${i}`].value = l?.layer.texture ?? whiteTexture();
        fx[`uMask${i}`].value = l?.maskPaintTexture ?? l?.mask?.texture ?? whiteTexture();
        fx[`uHasMask${i}`].value = l && (l.mask || l.maskPaintTexture) ? 1 : 0;
        fx[`uInvertMask${i}`].value = l?.maskInverted && (l.mask || l.maskPaintTexture) ? 1 : 0;
        fx[`uAlpha${i}`].value = l ? l.opacity : 1;
      }
    }

    // Hide: the mesh itself when this material is all it draws, otherwise just that material.
    for (const mesh of g.meshes) {
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      if (mats.length === 1) mesh.visible = !g.hidden;
      else for (const m of mats) if (g.materials.includes(m)) m.visible = !g.hidden;
    }
  }

  /** kind: 'replace' | 'layer' | 'mask' (the last two belong to `layer`, default the first one). */
  assign(g, kind, media, persistChoice = true, layer = g.layers[0]) {
    if (kind === 'replace') {
      const previousFile = g.replace?.file ?? null;
      if (persistChoice && previousFile !== (media?.file ?? null)) {
        g.replacePaintBaseMedia?.dispose?.();
        g.replacePaintBaseMedia = null;
        removeFile(this.fileKey(g, 'paintReplaceBase')).catch(() => {});
        g.replacePaintData = emptyPaintData();
        g.replacePaintLocked = true;
        removeFile(this.texturePaintKey(g, 'replace')).catch(() => {});
      }
      g.replace?.dispose();
      g.replace = media;
      media?.setSpeed?.(g.replaceSpeed);
      this.updateSourcePaintTexture(g, 'replace');
      this.updatePaintTexture(g);
    } else {
      layer[kind]?.dispose();
      layer[kind] = media;
      media?.setSpeed?.(layer.speed); // a layer's mask follows the layer's speed
      if (kind === 'layer' && media && persistChoice) layer.on = true;
      // Choosing/replacing a source mask starts a fresh editable mask document.
      // Restores pass persistChoice=false and retain their saved base/document.
      if (kind === 'mask' && persistChoice) {
        layer._maskEditRevision = (layer._maskEditRevision ?? 0) + 1;
        layer.maskBase?.dispose?.();
        layer.maskBase = null;
        layer.maskPaintTexture?.dispose?.();
        layer.maskPaintTexture = null;
        layer.maskPaintData = null;
        this.queueMaskPaintCleanup(g, layer).catch((err) => console.warn('[textures] mask cleanup failed:', err));
      }
    }
  }

  // -------------------------------------------------------------- texture paint ----
  paintKey(g) { return this.fileKey(g, 'paint'); }
  texturePaintKey(g, target) { return this.fileKey(g, target === 'base' ? 'paintBase' : 'paintReplace'); }

  /** Composite one editable vector document over the selected underlying image without mutating that source. */
  updateSourcePaintTexture(g, target, { preview = false } = {}) {
    const isBase = target === 'base';
    const dataKey = isBase ? 'basePaintData' : 'replacePaintData';
    const canvasKey = isBase ? 'basePaintCanvas' : 'replacePaintCanvas';
    const textureKey = isBase ? 'basePaintTexture' : 'replacePaintTexture';
    const sourceTexture = isBase ? g.map : g.replace?.texture;
    // If an animated replacement was unlocked, paint over the persisted still
    // frame captured at that moment instead of the media canvas as it advances.
    const sourceImage = isBase ? (sourceTexture?.image ?? null)
      : (g.replacePaintBaseMedia?.texture?.image ?? sourceTexture?.image ?? null);
    const hasFrozenReplacement = !isBase && !!g.replacePaintBaseMedia;
    const doc = g[dataKey] ?? emptyPaintData();
    if (!sourceImage || (!hasPaint(doc) && !hasFrozenReplacement)) {
      g[textureKey]?.dispose?.();
      g[textureKey] = null;
      g[canvasKey] = null;
      return;
    }
    const [width, height] = imageSize(sourceImage, 4096);
    const sizedDoc = resizePaintDocument(doc, width, height);
    g[dataKey] = sizedDoc;
    const previewScale = preview ? Math.min(1, 512 / Math.max(width, height)) : 1;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * previewScale));
    canvas.height = Math.max(1, Math.round(height * previewScale));
    const ctx = canvas.getContext('2d');
    try {
      ctx.drawImage(sourceImage, 0, 0, canvas.width, canvas.height);
      if (hasPaint(sizedDoc)) ctx.drawImage(renderArtwork(sizedDoc, width, height, { previewMaxSide: preview ? 512 : 0, cacheId: `paint:${g.key}:${target}` }), 0, 0, canvas.width, canvas.height);
    } catch (err) {
      console.warn(`[textures] couldn't composite ${target} texture paint for ${g.label}:`, err);
      return;
    }
    let texture = g[textureKey];
    if (!texture) texture = g[textureKey] = new THREE.CanvasTexture(canvas);
    else texture.image = canvas;
    copyTextureSettings(texture, sourceTexture);
    texture.needsUpdate = true;
    g[canvasKey] = canvas;
  }

  setTexturePaintData(g, target, data, commit = true) {
    if (!g || !['base', 'replace'].includes(target)) return;
    const dataKey = target === 'base' ? 'basePaintData' : 'replacePaintData';
    g[dataKey] = copyPaintData(data);
    this.updateSourcePaintTexture(g, target);
    saveFile(this.texturePaintKey(g, target), copyPaintData(g[dataKey])).catch((err) => console.warn(`[textures] ${target} texture paint save failed:`, err));
    this.apply(g);
    if (commit) this.save();
    this.emit();
  }

  persistTexturePaintDocument(g, target, data) {
    if (!g || !['base', 'replace'].includes(target) || !data) return;
    const dataKey = target === 'base' ? 'basePaintData' : 'replacePaintData';
    g[dataKey] = copyPaintData(data);
    saveFile(this.texturePaintKey(g, target), copyPaintData(g[dataKey])).catch((err) => console.warn(`[textures] ${target} texture paint document save failed:`, err));
    this.save();
  }

  setPaintPreviewTarget(g, target = 'auto') {
    if (!g) return;
    g.paintPreviewTarget = ['base', 'replace'].includes(target) ? target : 'auto';
    this.apply(g);
  }
  /** Attach a transient GPU-painted UV overlay without touching the saved document. */
  setLivePaintTexture(g, texture, { erase = false } = {}) {
    if (!g) return;
    const wasActive = !!g.livePaintTexture;
    g.livePaintTexture = texture ?? null;
    g.livePaintErase = !!erase;
    if (g.livePaintTexture) {
      g.livePaintTexture.colorSpace = THREE.SRGBColorSpace;
      g.livePaintTexture.flipY = false;
    }
    this.apply(g);
    // Force the live-paint shader variant to be installed the first time this
    // transient texture is attached. This covers materials whose map was added
    // after their first compilation (for example, colour-only VRM materials).
    if (g.livePaintTexture && !wasActive) {
      for (const material of g.materials) {
        if (material?.userData?.fx) material.needsUpdate = true;
      }
    }
  }
  clearLivePaintTexture(g) {
    if (!g) return;
    g.livePaintTexture = null;
    g.livePaintErase = false;
    this.apply(g);
  }

  async setSourcePaintLocked(g, target, locked) {
    if (!g || !['base', 'replace'].includes(target)) return;
    // Unlocking an animated replacement explicitly captures and persists one
    // frame. The subsequent paint result is static; UV effect layers remain animated.
    if (!locked && target === 'replace' && g.replace?.animated && !g.replacePaintBaseMedia) {
      const sourceImage = g.replace.texture?.image;
      if (!sourceImage) throw new Error('The animated replacement has no current frame to capture.');
      const [width, height] = imageSize(sourceImage, 4096);
      const canvas = document.createElement('canvas');
      canvas.width = width; canvas.height = height;
      const ctx = canvas.getContext('2d');
      try { ctx.drawImage(sourceImage, 0, 0, width, height); }
      catch { throw new Error('Could not capture this animated texture. Use a UV Effect layer to preserve its animation.'); }
      const blob = await new Promise((resolve, reject) => canvas.toBlob((value) => value ? resolve(value) : reject(new Error('Could not save the captured animation frame.')), 'image/png'));
      const file = new File([blob], `frozen-replacement-${g.label.replace(/[^\w.-]+/g, '_')}.png`, { type: 'image/png' });
      const frozen = await loadMedia(file);
      frozen.file = file;
      g.replacePaintBaseMedia = frozen;
      await saveFile(this.fileKey(g, 'paintReplaceBase'), file);
      this.updateSourcePaintTexture(g, 'replace');
      this.apply(g);
    }
    g[target === 'base' ? 'basePaintLocked' : 'replacePaintLocked'] = !!locked;
    this.save();
    this.emit();
  }

  /** Rebuild the transparent UV artwork texture. The original/replacement image remains the material base. */
  updatePaintTexture(g, { preview = false } = {}) {
    if (!hasPaint(g.paintData)) {
      g.paintTexture?.dispose();
      g.paintTexture = null;
      g.paintCanvas = null;
      return;
    }
    const image = g.replace?.texture?.image ?? g.map?.image;
    const [w, h] = imageSize(image, 2048);
    const data = g.paintData ?? emptyPaintData();
    const oldW = Number(data.canvasWidth) || w, oldH = Number(data.canvasHeight) || h;
    if (hasPaint(data) && (oldW !== w || oldH !== h)) {
      const sx = w / oldW, sy = h / oldH, sw = Math.sqrt(sx * sy);
      if (data.symmetry) { if (Number.isFinite(data.symmetry.x)) data.symmetry.x *= sx; if (Number.isFinite(data.symmetry.y)) data.symmetry.y *= sy; }
      for (const layer of data.layers) {
        for (const obj of layer.objects) {
          if (obj.type === 'path') for (const point of obj.points ?? []) {
            point.x *= sx; point.y *= sy;
            for (const key of ['in', 'out']) if (point[key]) { point[key].x *= sx; point[key].y *= sy; }
          } else { obj.x *= sx; obj.y *= sy; if (Number.isFinite(obj.w)) obj.w *= sx; if (Number.isFinite(obj.h)) obj.h *= sy; if (obj.fontSize) obj.fontSize *= sw; }
        }
        for (const stroke of layer.strokes) { for (const point of stroke.points ?? []) { point.x *= sx; point.y *= sy; } stroke.width *= sw; }
      }
    }
    data.canvasWidth = w; data.canvasHeight = h;
    g.paintData = data;
    g.paintCanvas = renderArtwork(data, w, h, { previewMaxSide: preview ? 512 : 0, cacheId: `paint:${g.key}:overlay` });
    if (!g.paintTexture) {
      g.paintTexture = new THREE.CanvasTexture(g.paintCanvas);
      g.paintTexture.colorSpace = THREE.SRGBColorSpace;
      // GLTF UVs use the image's top-left origin; keep editor and exported PNG coordinates aligned.
      g.paintTexture.flipY = false;
    } else {
      g.paintTexture.image = g.paintCanvas;
    }
    g.paintTexture.needsUpdate = true;
  }

  /** Replace an artwork document atomically (one global undo step), persist it per model, and refresh the avatar. */
  setPaintData(g, data, commit = true) {
    g.paintData = copyPaintData(data);
    this.updatePaintTexture(g);
    this.apply(g);
    saveFile(this.paintKey(g), copyPaintData(g.paintData)).catch((err) => console.warn('[textures] painting save failed:', err));
    if (commit) this.save();
    this.emit();
  }

  /** Persist the editable vector document without re-rendering it to a texture.
   *  The runtime CanvasTexture is only a non-destructive material preview; the
   *  source of truth remains the structured SVG-like document in paintData.
   */
  persistPaintDocument(g, data) {
    if (!g) return;
    g.paintData = copyPaintData(data);
    saveFile(this.paintKey(g), copyPaintData(g.paintData)).catch((err) => console.warn('[textures] vector document save failed:', err));
    this.save();
  }

  /**
   * Serialize mask-source/document cleanup behind any in-flight IndexedDB writes.
   * This prevents a late save from resurrecting a mask after the user replaces,
   * clears, or removes that mask.
   */
  queueMaskPaintCleanup(g, layer) {
    if (!g || !layer) return Promise.resolve();
    const previousCleanup = layer._maskBaseCleanupPromise;
    const pendingBase = layer._maskBasePersistPromise;
    const pendingDocument = layer._maskDocumentPersistPromise;
    layer._maskBasePersistPromise = null;
    layer._maskBasePersistRevision = null;
    layer._maskDocumentPersistPromise = null;
    const baseKey = this.fileKey(g, slotName(layer, 'maskBase'));
    const documentKey = this.fileKey(g, slotName(layer, 'maskPaint'));
    const task = Promise.allSettled([previousCleanup, pendingBase, pendingDocument]).then(async () => {
      await Promise.all([removeFile(baseKey), removeFile(documentKey)]);
    });
    const cleanup = task.finally(() => {
      if (layer._maskBaseCleanupPromise === cleanup) layer._maskBaseCleanupPromise = null;
    });
    layer._maskBaseCleanupPromise = cleanup;
    return cleanup;
  }

  /** Persist the editable mask document. The generated preview is runtime-only and is never saved over the imported mask. */
  persistPaintMaskDocument(g, layer, data, expectedRevision = layer?._maskEditRevision ?? 0) {
    if (!g || !layer || !data || expectedRevision !== (layer._maskEditRevision ?? 0)) return Promise.resolve(false);
    const document = copyPaintData(data);
    if (layer._maskBaseCleanupPromise) {
      return layer._maskBaseCleanupPromise.catch(() => {}).then(() => this.persistPaintMaskDocument(g, layer, document, expectedRevision));
    }
    if (expectedRevision !== (layer._maskEditRevision ?? 0)) return Promise.resolve(false);
    layer.maskPaintData = document;
    const key = this.fileKey(g, slotName(layer, 'maskPaint'));
    const write = hasPaint(layer.maskPaintData)
      ? saveFile(key, copyPaintData(layer.maskPaintData))
      : removeFile(key);
    const pending = Promise.resolve(write).catch((err) => {
      console.warn('[textures] editable mask document save failed:', err);
      throw err;
    }).finally(() => {
      if (layer._maskDocumentPersistPromise === pending) layer._maskDocumentPersistPromise = null;
    });
    layer._maskDocumentPersistPromise = pending;
    this.save();
    return pending;
  }

  /** Store the immutable grayscale starting mask separately from editable vector/raster operations. */
  persistPaintMaskBase(g, layer, canvas, expectedRevision = layer?._maskEditRevision ?? 0) {
    if (!g || !layer || !canvas || expectedRevision !== (layer._maskEditRevision ?? 0)) return Promise.resolve(false);
    const revision = expectedRevision;
    if (layer._maskBaseCleanupPromise) {
      return layer._maskBaseCleanupPromise.catch(() => {}).then(() => this.persistPaintMaskBase(g, layer, canvas, expectedRevision));
    }
    if (layer._maskBasePersistPromise) {
      if (layer._maskBasePersistRevision === revision) return layer._maskBasePersistPromise;
      return layer._maskBasePersistPromise.catch(() => {}).then(() => this.persistPaintMaskBase(g, layer, canvas, expectedRevision));
    }
    if (layer.maskBase?.file) return Promise.resolve();
    const key = this.fileKey(g, slotName(layer, 'maskBase'));
    const pending = (async () => {
      const blob = await new Promise((resolve, reject) => canvas.toBlob((value) => value ? resolve(value) : reject(new Error('Could not save the original mask base.')), 'image/png'));
      const file = new File([blob], `mask-base-${layer.id}.png`, { type: 'image/png' });
      const media = await loadMedia(file);
      media.file = file;
      if (revision !== (layer._maskEditRevision ?? 0)) { media.dispose?.(); return; }
      layer.maskBase?.dispose?.();
      layer.maskBase = media;
      await saveFile(key, file);
      if (revision !== (layer._maskEditRevision ?? 0)) {
        if (layer.maskBase === media) {
          layer.maskBase = null;
          media.dispose?.();
          await removeFile(key).catch(() => {});
        } else media.dispose?.();
        return;
      }
      this.save();
    })().catch((err) => {
      console.warn('[textures] original mask base save failed:', err);
      throw err;
    }).finally(() => {
      if (layer._maskBasePersistPromise === pending) {
        layer._maskBasePersistPromise = null;
        layer._maskBasePersistRevision = null;
      }
    });
    layer._maskBasePersistRevision = revision;
    layer._maskBasePersistPromise = pending;
    return pending;
  }

  /** Install a runtime-only CanvasTexture for the edited mask. The user's imported mask remains untouched in layer.mask. */
  setPaintMaskCanvas(g, layer, canvas, { refresh = true } = {}) {
    if (!g || !layer || !canvas) return;
    const created = !layer.maskPaintTexture;
    if (!layer.maskPaintTexture) {
      layer.maskPaintTexture = new THREE.CanvasTexture(canvas);
      layer.maskPaintTexture.colorSpace = THREE.SRGBColorSpace;
      layer.maskPaintTexture.flipY = false;
    } else {
      layer.maskPaintTexture.image = canvas;
    }
    layer.maskPaintTexture.needsUpdate = true;
    // The existing shader uniform already references this texture object. Only
    // rebuild material state the first time the runtime mask texture is created.
    if (created || refresh) this.apply(g);
    if (refresh) this.emit();
  }

  clearPaintMaskPreview(g, layer, refresh = true) {
    if (!layer?.maskPaintTexture) return;
    layer.maskPaintTexture.dispose();
    layer.maskPaintTexture = null;
    if (refresh && g) { this.apply(g); this.emit(); }
  }

  /** Remove editable changes and restore the untouched imported mask (including its animation, if any). */
  clearPaintMaskEdits(g, layer) {
    if (!g || !layer) return;
    layer._maskEditRevision = (layer._maskEditRevision ?? 0) + 1;
    this.clearPaintMaskPreview(g, layer, false);
    layer.maskBase?.dispose?.();
    layer.maskBase = null;
    layer.maskPaintData = null;
    this.queueMaskPaintCleanup(g, layer).catch((err) => console.warn('[textures] mask cleanup failed:', err));
    this.apply(g);
    this.save();
    this.emit();
  }

  /** Migrate masks saved by older builds, which overwrote the imported source with a painted-mask PNG. */
  async restoreLegacyMaskSource(layer) {
    if (!layer?.mask?.file?.name?.startsWith('painted-mask-') || !layer.maskBase?.file) return;
    const media = await loadMedia(layer.maskBase.file);
    media.file = layer.maskBase.file;
    layer.mask?.dispose?.();
    layer.mask = media;
  }

  /** Rebuild the runtime mask preview from the original mask snapshot plus editable operations. */
  async rebuildPaintMaskPreview(g, layer) {
    if (!g || !layer || !hasPaint(layer.maskPaintData)) {
      if (g && layer) this.clearPaintMaskPreview(g, layer, false);
      return;
    }
    try { await layer._maskBasePersistPromise; } catch { /* rebuild from the most reliable source available */ }
    const source = layer.maskBase?.texture?.image ?? layer.mask?.texture?.image ?? null;
    const doc = copyPaintData(layer.maskPaintData);
    const [fallbackW, fallbackH] = imageSize(source, 4096);
    const w = Math.max(1, Number(doc.canvasWidth) || fallbackW);
    const h = Math.max(1, Number(doc.canvasHeight) || fallbackH);
    const canvas = renderMaskBase(source, w, h);
    canvas.getContext('2d').drawImage(renderArtwork(doc, w, h, { mask: true }), 0, 0);
    this.setPaintMaskCanvas(g, layer, canvas);
  }

  // ---------------------------------------------------- user-facing actions ----
  setHidden(g, hidden) {
    g.hidden = hidden;
    this.apply(g);
    this.save();
    this.emit();
  }

  /** Show or hide all Texture Paint artwork on this texture without changing its source documents. */
  setPaintVisible(g, visible) {
    g.paintVisible = !!visible;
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

  setEffectOn(g, on, layer = g.layers[0]) {
    layer.on = on;
    this.apply(g);
    this.save();
    this.emit();
  }

  /** Invert the effective grayscale mask without modifying its source or editable paint document. */
  setMaskInverted(g, inverted, layer = g.layers[0]) {
    if (!g || !layer) return;
    layer.maskInverted = !!inverted;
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
    this.queueMaskPaintCleanup(g, layer).catch((err) => console.warn('[textures] removed layer mask cleanup failed:', err));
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
    const cleanupById = new Map();
    for (const l of g.layers) {
      cleanupById.set(l.id, this.queueMaskPaintCleanup(g, l));
      for (const kind of ['layer', 'mask']) removeFile(this.fileKey(g, slotName(l, kind))).catch(() => {});
      disposeLayer(l);
    }
    const firstLayer = newLayer(0);
    if (cleanupById.has(0)) firstLayer._maskBaseCleanupPromise = cleanupById.get(0);
    g.layers = [firstLayer];
    g.nextId = 1;
    g.hidden = false;
    g.paintVisible = true;
    g.paintPreviewTarget = 'auto';
    g.opacity = 1;
    g.replaceOpacity = 1;
    g.hsl = newHsl();
    g.tint = newTint();
    g.replaceSpeed = 1;
    g.paintData = emptyPaintData();
    g.basePaintData = emptyPaintData();
    g.replacePaintData = emptyPaintData();
    g.basePaintLocked = true;
    g.replacePaintLocked = true;
    g.basePaintTexture?.dispose?.(); g.basePaintTexture = null; g.basePaintCanvas = null;
    g.replacePaintTexture?.dispose?.(); g.replacePaintTexture = null; g.replacePaintCanvas = null;
    g.replacePaintBaseMedia?.dispose?.(); g.replacePaintBaseMedia = null;
    removeFile(this.fileKey(g, 'paintReplaceBase')).catch(() => {});
    this.updatePaintTexture(g);
    removeFile(this.paintKey(g)).catch(() => {});
    removeFile(this.texturePaintKey(g, 'base')).catch(() => {});
    removeFile(this.texturePaintKey(g, 'replace')).catch(() => {});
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
      if (typeof t.paintVisible === 'boolean') g.paintVisible = t.paintVisible;
      if (typeof t.opacity === 'number') g.opacity = unit(t.opacity);
      if (typeof t.replaceOpacity === 'number') g.replaceOpacity = unit(t.replaceOpacity);
      if (t.hsl) g.hsl = cleanHsl(t.hsl);
      if (t.tint) g.tint = cleanTint(t.tint);
      if (typeof t.replaceSpeed === 'number') g.replaceSpeed = num(t.replaceSpeed, 0, 4, 1);
      // Load replacement media before its paint document: changing the source
      // intentionally clears old replacement artwork to avoid applying it to a new image.
      if (t.replace && !(await load(g, 'replace', t.replace))) return;
      if (t.replacePaintBase) {
        try { await this.syncFrozenReplacementBase(g, await getFile(t.replacePaintBase)); }
        catch (err) { console.warn(`[textures] couldn't restore frozen replacement frame for ${g.label}:`, err); }
      }
      if (t.paint) { g.paintData = copyPaintData(t.paint); this.updatePaintTexture(g); saveFile(this.paintKey(g), copyPaintData(g.paintData)).catch(() => {}); }
      if (t.basePaint) { g.basePaintData = copyPaintData(t.basePaint); saveFile(this.texturePaintKey(g, 'base'), copyPaintData(g.basePaintData)).catch(() => {}); }
      if (t.replacePaint) { g.replacePaintData = copyPaintData(t.replacePaint); saveFile(this.texturePaintKey(g, 'replace'), copyPaintData(g.replacePaintData)).catch(() => {}); }
      if (typeof t.basePaintLocked === 'boolean') g.basePaintLocked = t.basePaintLocked;
      if (typeof t.replacePaintLocked === 'boolean') g.replacePaintLocked = t.replacePaintLocked;

      const specs = Array.isArray(t.layers)
        ? t.layers.slice(0, MAX_LAYERS)
        : t.layer || t.mask || t.mode || typeof t.on === 'boolean' || typeof t.effectOpacity === 'number'
          ? [{ layer: t.layer, mask: t.mask, mode: t.mode, on: t.on, opacity: t.effectOpacity }]
          : [];
      let layerCleanupById = new Map();
      if (Array.isArray(t.layers)) {
        for (const l of g.layers) {
          layerCleanupById.set(l.id, this.queueMaskPaintCleanup(g, l));
          for (const kind of ['layer', 'mask']) removeFile(this.fileKey(g, slotName(l, kind))).catch(() => {});
          disposeLayer(l);
        }
        g.layers = [];
        g.nextId = 0;
      }
      specs.forEach((spec, i) => {
        if (!g.layers[i]) {
          const fresh = newLayer(g.nextId++);
          const cleanup = layerCleanupById.get(fresh.id);
          if (cleanup) fresh._maskBaseCleanupPromise = cleanup;
          g.layers[i] = fresh;
        }
      });
      if (!g.layers.length) g.layers.push(newLayer(g.nextId++));
      for (const [i, spec] of specs.entries()) {
        const l = g.layers[i];
        if (l._maskBaseCleanupPromise) {
          await l._maskBaseCleanupPromise.catch(() => {});
          l._maskBaseCleanupPromise = null;
        }
        if (spec.mode) l.mode = spec.mode === 'uv' ? 'uv' : 'screen';
        if (typeof spec.opacity === 'number') l.opacity = unit(spec.opacity);
        if (typeof spec.speed === 'number') l.speed = num(spec.speed, 0, 4, 1);
        if (spec.layer && !(await load(g, 'layer', spec.layer, l))) return;
        if (spec.mask && !(await load(g, 'mask', spec.mask, l))) return;
        if (spec.maskBase && !(await load(g, 'maskBase', spec.maskBase, l))) return;
        if (spec.maskPaint) {
          l.maskPaintData = copyPaintData(spec.maskPaint);
          saveFile(this.fileKey(g, slotName(l, 'maskPaint')), copyPaintData(l.maskPaintData)).catch(() => {});
          await this.restoreLegacyMaskSource(l);
          await this.rebuildPaintMaskPreview(g, l);
        }
        if (typeof spec.on === 'boolean') l.on = spec.on && !!l.layer;
      }
      this.updateSourcePaintTexture(g, 'base');
      this.updateSourcePaintTexture(g, 'replace');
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
      if (g.paintVisible === false) t.paintVisible = false;
      if (g.basePaintLocked === false) t.basePaintLocked = false;
      if (g.replacePaintLocked === false) t.replacePaintLocked = false;
      if (g.opacity !== 1) t.opacity = r2(g.opacity);
      if (g.replaceOpacity !== 1) t.replaceOpacity = r2(g.replaceOpacity);
      if (g.replaceSpeed !== 1) t.replaceSpeed = r2(g.replaceSpeed);
      if (hslActive(g.hsl)) t.hsl = { h: Math.round(g.hsl.h), s: r2(g.hsl.s), l: r2(g.hsl.l) };
      if (tintActive(g.tint)) t.tint = { on: true, color: g.tint.color, amount: r2(g.tint.amount) };
      if (g.replace) {
        const path = await grab(g, 'replace');
        if (path) t.replace = path;
      }
      if (g.replacePaintBaseMedia) {
        const path = await grab(g, 'paintReplaceBase');
        if (path) t.replacePaintBase = path;
      }
      const layers = [];
      for (const l of g.layers) {
        if (!l.layer) continue;
        const spec = { layer: await grab(g, slotName(l, 'layer')), mode: l.mode, on: l.on };
        if (l.opacity !== 1) spec.opacity = r2(l.opacity);
        if (l.speed !== 1) spec.speed = r2(l.speed);
        if (l.mask) spec.mask = await grab(g, slotName(l, 'mask'));
        if (l.maskBase?.file) spec.maskBase = await grab(g, slotName(l, 'maskBase'));
        if (hasPaint(l.maskPaintData)) spec.maskPaint = copyPaintData(l.maskPaintData);
        if (spec.layer) layers.push(spec);
      }
      if (layers.length) t.layers = layers;
      if (hasPaint(g.paintData)) t.paint = copyPaintData(g.paintData);
      if (hasPaint(g.basePaintData)) t.basePaint = copyPaintData(g.basePaintData);
      if (hasPaint(g.replacePaintData)) t.replacePaint = copyPaintData(g.replacePaintData);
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
